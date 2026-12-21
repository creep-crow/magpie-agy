import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import {
  getSessionsDir,
  isTosBlockedModel,
  normalizeBlockedProviders,
  resolveRuntimeConfig
} from "./config.mjs";
import {
  buildUserMessageContent,
  materializeContextForModel,
  preloadRawContextSpecs
} from "./context-loader.mjs";
import {
  enforcePersistedHistoryBudget
} from "./history-budget.mjs";
import {
  parseChatCompletionResponse,
  requestJson,
  streamChatCompletion
} from "./http-transport.mjs";
import {
  readJsonFileWithRecovery,
  removeJsonFileWithArtifacts,
  updateJsonFileLocked
} from "./json-store.mjs";
import { createMetadataIndex } from "./metadata-index.mjs";
import {
  invokeAnthropicMessagesEndpoint,
  invokeResponsesEndpoint,
  prepareChatMessages
} from "./native-protocols.mjs";
import {
  createUsageAccumulator,
  extractNormalizedUsage,
  resolveServiceTierPricing,
  summarizeFailedAttempts
} from "./usage-accounting.mjs";
import { canonicalizeExistingPath, resolveConfinedPath } from "./workspace-paths.mjs";

const EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max", "ultra"];
const MODEL_FRESH_TTL_MS = 60_000;   // 0ms hot hit without background fetch
const MODEL_STALE_MAX_MS = 600_000;  // 0ms SWR hit + background refresh
const MODEL_DISK_MAX_MS = 3_600_000; // 1h L2 disk cache for cold CLI/server startup
const MAX_MODEL_CACHE_ENTRIES = 64;
const PROTOCOL_FALLBACK_STATUSES = new Set([400, 404, 415, 501]);

const modelCache = new Map();
const inflightModelsPromises = new Map();

function normalizeCacheBaseUrl(rawUrl) {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    let pathname = parsed.pathname.replace(/\/+$/, "");
    if (pathname === "/v1" || pathname.endsWith("/v1")) {
      pathname = pathname.slice(0, -3).replace(/\/+$/, "");
    }
    return `${parsed.origin}${pathname}`;
  } catch {
    return trimmed.replace(/\/+$/, "");
  }
}

function computeApiKeyFingerprint(apiKey) {
  const normalized = apiKey === undefined || apiKey === null ? "" : String(apiKey);
  return crypto.createHash("sha256").update(normalized, "utf8").digest("hex");
}

function canonicalizeBlockedProviders(tosBlockedProviders) {
  return JSON.stringify(normalizeBlockedProviders(tosBlockedProviders));
}

function getModelCacheKeys(cfg) {
  const baseUrl = normalizeCacheBaseUrl(cfg?.baseUrl);
  const apiKeyHash = computeApiKeyFingerprint(cfg?.apiKey);
  const rawKey = `${baseUrl}\0${apiKeyHash}`;
  const blockedKey = canonicalizeBlockedProviders(cfg?.tosBlockedProviders);
  const partitionedKey = `${rawKey}\0${blockedKey}`;
  return { baseUrl, apiKeyHash, rawKey, blockedKey, partitionedKey };
}

function getModelCacheEntry(partitionedKey) {
  const entry = modelCache.get(partitionedKey);
  if (!entry) return null;
  // Refresh LRU recency
  modelCache.delete(partitionedKey);
  modelCache.set(partitionedKey, entry);
  return entry;
}

function setModelCacheEntry(partitionedKey, entry) {
  if (modelCache.has(partitionedKey)) {
    modelCache.delete(partitionedKey);
  }
  modelCache.set(partitionedKey, entry);
  while (modelCache.size > MAX_MODEL_CACHE_ENTRIES) {
    const oldestKey = modelCache.keys().next().value;
    if (oldestKey === undefined) break;
    modelCache.delete(oldestKey);
  }
}

export function clearModelCache() {
  modelCache.clear();
}

function partitionModels(rawList, tosBlockedProviders) {
  const allowedModels = [];
  const blockedModels = [];
  for (const m of rawList) {
    if (!m || typeof m.id !== "string") continue;
    if (isTosBlockedModel(m, tosBlockedProviders)) {
      blockedModels.push(m);
    } else {
      allowedModels.push(m);
    }
  }
  return { allowedModels, blockedModels };
}

function tryLoadDiskModelsSync(cfg, keys = getModelCacheKeys(cfg)) {
  if (!cfg?.modelsCachePath) return false;
  try {
    const raw = JSON.parse(fs.readFileSync(cfg.modelsCachePath, "utf8"));
    const savedAt = Number(raw?.savedAt || 0);
    if (
      raw &&
      typeof raw === "object" &&
      !Array.isArray(raw) &&
      normalizeCacheBaseUrl(raw.baseUrl) === keys.baseUrl &&
      typeof raw.apiKeyFingerprint === "string" &&
      raw.apiKeyFingerprint === keys.apiKeyHash &&
      Array.isArray(raw.data) &&
      Number.isFinite(savedAt) &&
      savedAt > 0 &&
      Date.now() - savedAt < MODEL_DISK_MAX_MS
    ) {
      const { allowedModels, blockedModels } = partitionModels(raw.data, cfg.tosBlockedProviders);
      if (allowedModels.length > 0) {
        setModelCacheEntry(keys.partitionedKey, {
          baseUrl: keys.baseUrl,
          apiKeyHash: keys.apiKeyHash,
          fetchedAt: savedAt,
          allowedModels,
          blockedModels
        });
        return true;
      }
    }
  } catch {
    // ignore cold/missing cache
  }
  return false;
}

async function refreshModelsNetwork(cfg, keys = getModelCacheKeys(cfg)) {
  const existing = inflightModelsPromises.get(keys.partitionedKey);
  if (existing) return existing;

  const requestBaseUrl = keys.baseUrl || cfg.baseUrl;
  const promise = (async () => {
    const payload = await requestJson(`${requestBaseUrl}/v1/models`, {
      method: "GET",
      headers: cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {},
      timeoutMs: Math.min(cfg.timeoutMs, 10_000)
    });
    const rawList = Array.isArray(payload?.data) ? payload.data : [];
    const { allowedModels, blockedModels } = partitionModels(rawList, cfg.tosBlockedProviders);
    const now = Date.now();

    setModelCacheEntry(keys.partitionedKey, {
      baseUrl: keys.baseUrl,
      apiKeyHash: keys.apiKeyHash,
      fetchedAt: now,
      allowedModels,
      blockedModels
    });

    if (cfg.modelsCachePath) {
      const diskPayload = JSON.stringify({
        baseUrl: keys.baseUrl,
        apiKeyFingerprint: keys.apiKeyHash,
        savedAt: now,
        data: rawList
      });
      const tmpPath = `${cfg.modelsCachePath}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`;
      fsp
        .mkdir(path.dirname(cfg.modelsCachePath), { recursive: true })
        .then(() => fsp.writeFile(tmpPath, diskPayload, "utf8"))
        .then(() => fsp.rename(tmpPath, cfg.modelsCachePath))
        .catch(() => fsp.rm(tmpPath, { force: true }).catch(() => {}));
    }

    return {
      allowedModels,
      blockedModels,
      cached: false,
      baseUrl: cfg.baseUrl
    };
  })();

  inflightModelsPromises.set(keys.partitionedKey, promise);
  try {
    return await promise;
  } finally {
    if (inflightModelsPromises.get(keys.partitionedKey) === promise) {
      inflightModelsPromises.delete(keys.partitionedKey);
    }
  }
}

export async function fetchMagpieModels(options = {}) {
  const cfg = options.config || resolveRuntimeConfig(options.overrides || {});
  const keys = getModelCacheKeys(cfg);
  const now = Date.now();

  if (!options.forceRefresh) {
    let entry = getModelCacheEntry(keys.partitionedKey);
    if (entry && now - entry.fetchedAt >= MODEL_STALE_MAX_MS) {
      modelCache.delete(keys.partitionedKey);
      entry = null;
    }

    if (!entry || entry.allowedModels.length === 0) {
      if (tryLoadDiskModelsSync(cfg, keys)) {
        entry = getModelCacheEntry(keys.partitionedKey);
      }
    }

    if (entry && entry.allowedModels.length > 0) {
      const age = now - entry.fetchedAt;
      if (age < MODEL_FRESH_TTL_MS) {
        return {
          allowedModels: entry.allowedModels,
          blockedModels: entry.blockedModels,
          cached: true,
          cacheMode: "memory-fresh",
          baseUrl: cfg.baseUrl
        };
      }
      if (age < MODEL_STALE_MAX_MS) {
        void refreshModelsNetwork(cfg, keys).catch(() => {});
        return {
          allowedModels: entry.allowedModels,
          blockedModels: entry.blockedModels,
          cached: true,
          cacheMode: "swr",
          baseUrl: cfg.baseUrl
        };
      }
      modelCache.delete(keys.partitionedKey);
    }
  }

  return refreshModelsNetwork(cfg, keys);
}

/**
 * Proactively warms TCP keep-alive socket + L1/L2 model cache on MCP server startup.
 */
export function warmupMagpieGateway(env = process.env) {
  const cfg = resolveRuntimeConfig({}, env);
  void refreshModelsNetwork(cfg).catch(() => {});
}

export function assertNotTosBlocked(requestedRaw, cfg) {
  const candidateRaw = String(requestedRaw || cfg.defaultModel || "").trim();
  if (!candidateRaw) return;

  if (isTosBlockedModel(candidateRaw, cfg.tosBlockedProviders)) {
    throw new Error(
      `Refused model "${candidateRaw}": routing Antigravity (AGY) account models through Magpie is blocked to protect Google Antigravity ToS compliance. Use Antigravity's built-in model selector for native AGY models, and use magpie-bridge only for external providers (e.g., codex/*, cpa/*, ai-studio/*, auto/*).`
    );
  }

  const lower = candidateRaw.toLowerCase();
  const aliased = cfg.aliases?.[lower];
  const target = aliased ? String(aliased).trim() : candidateRaw;
  if (isTosBlockedModel(target, cfg.tosBlockedProviders)) {
    throw new Error(`Refused aliased model "${target}" due to Antigravity ToS protection policy.`);
  }
}

export function resolveModelSelection(requestedRaw, allowedModels, cfg) {
  const candidateRaw = String(requestedRaw || cfg.defaultModel || "").trim();
  if (!candidateRaw) {
    if (allowedModels.length === 0) {
      throw new Error("No external models are currently available on the Magpie gateway.");
    }
    return { modelId: allowedModels[0].id, meta: allowedModels[0], matchKind: "first-available" };
  }

  assertNotTosBlocked(candidateRaw, cfg);

  const lower = candidateRaw.toLowerCase();
  const aliased = cfg.aliases?.[lower];
  const target = aliased ? String(aliased).trim() : candidateRaw;
  const targetLower = target.toLowerCase();

  const exact = allowedModels.find((m) => m.id.toLowerCase() === targetLower);
  if (exact) {
    return { modelId: exact.id, meta: exact, matchKind: aliased ? `alias(${candidateRaw})` : "exact" };
  }

  const suffixMatches = allowedModels.filter((m) => {
    const parts = m.id.toLowerCase().split("/");
    const suffix = parts.length > 1 ? parts.slice(1).join("/") : parts[0];
    return suffix === targetLower;
  });
  if (suffixMatches.length > 0) {
    const autoPreferred = suffixMatches.find((m) => m.id.toLowerCase().startsWith("auto/")) || suffixMatches[0];
    return { modelId: autoPreferred.id, meta: autoPreferred, matchKind: "suffix" };
  }

  const displayExact = allowedModels.find(
    (m) => typeof m.display_name === "string" && m.display_name.trim().toLowerCase() === targetLower
  );
  if (displayExact) {
    return { modelId: displayExact.id, meta: displayExact, matchKind: "display_name" };
  }

  const substringMatches = allowedModels.filter(
    (m) =>
      m.id.toLowerCase().includes(targetLower) ||
      (typeof m.display_name === "string" && m.display_name.toLowerCase().includes(targetLower))
  );
  if (substringMatches.length > 0) {
    const autoPreferred = substringMatches.find((m) => m.id.toLowerCase().startsWith("auto/")) || substringMatches[0];
    return { modelId: autoPreferred.id, meta: autoPreferred, matchKind: "fuzzy" };
  }

  if (target.includes("/")) {
    return { modelId: target, meta: null, matchKind: "passthrough" };
  }

  const sampleIds = allowedModels.slice(0, 10).map((m) => m.id).join(", ");
  throw new Error(`Model "${candidateRaw}" did not match any Magpie model. Available examples: ${sampleIds}`);
}

function findFallbackCandidate(failedModelId, allowedModels) {
  const parts = String(failedModelId || "").toLowerCase().split("/");
  const suffix = parts.length > 1 ? parts.slice(1).join("/") : parts[0];
  const siblings = allowedModels.filter((m) => {
    if (m.id.toLowerCase() === failedModelId.toLowerCase()) return false;
    const mParts = m.id.toLowerCase().split("/");
    const mSuffix = mParts.length > 1 ? mParts.slice(1).join("/") : mParts[0];
    return mSuffix === suffix;
  });
  if (siblings.length === 0) return null;
  return siblings.find((m) => m.id.toLowerCase().startsWith("auto/")) || siblings[0];
}

/**
 * Selects the wire protocol ("responses" | "messages" | "chat") for a Magpie model.
 * Defaults to "auto", choosing native `/v1/responses` for Responses-only models (e.g. `codex/*`)
 * and native `/v1/messages` for Claude models advertising `/v1/messages`.
 */
export function selectProtocolEndpoint(requestedEndpoint, modelId, modelMeta) {
  const rawEndpoint = String(requestedEndpoint || "auto").trim().toLowerCase();
  if (rawEndpoint === "chat" || rawEndpoint === "responses" || rawEndpoint === "messages") {
    return { protocol: rawEndpoint, isAuto: false };
  }

  const idLower = String(modelId || "").trim().toLowerCase();
  const metaIdLower = String(modelMeta?.id || "").trim().toLowerCase();
  const eps = Array.isArray(modelMeta?.native_endpoints) ? modelMeta.native_endpoints : null;

  if (eps && eps.includes("/v1/responses") && !eps.includes("/v1/chat/completions")) {
    return { protocol: "responses", isAuto: true };
  }
  if ((idLower.includes("claude") || metaIdLower.includes("claude")) && eps && eps.includes("/v1/messages")) {
    return { protocol: "messages", isAuto: true };
  }

  // Heuristic when modelMeta was not supplied at all
  if (!modelMeta) {
    if (idLower.startsWith("codex/")) {
      return { protocol: "responses", isAuto: true };
    }
    if (idLower.includes("claude")) {
      return { protocol: "messages", isAuto: true };
    }
  }

  return { protocol: "chat", isAuto: true };
}

/**
 * Resolves reasoningEffort ONLY when explicitly requested (or configured via defaultReasoningEffort).
 * When omitted/empty/'default', returns null so the model's native default reasoning effort is untouched.
 */
export function adaptReasoningEffort(rawEffort, modelMeta, defaultEffort = "") {
  const notes = [];
  const candidate =
    rawEffort !== undefined && rawEffort !== null && String(rawEffort).trim() !== ""
      ? rawEffort
      : defaultEffort;
  const requested = String(candidate || "").trim().toLowerCase();

  if (!requested || requested === "default" || requested === "auto" || requested === "none" || requested === "off") {
    return { effort: null, notes };
  }
  if (modelMeta && modelMeta.reasoning === false) {
    notes.push(`Model ${modelMeta.id} does not advertise reasoning; omitted reasoning_effort.`);
    return { effort: null, notes };
  }

  const supported = Array.isArray(modelMeta?.reasoning_levels)
    ? modelMeta.reasoning_levels.map((s) => String(s).toLowerCase())
    : null;

  if (!supported || supported.length === 0 || supported.includes(requested)) {
    return { effort: requested, notes };
  }

  const reqIdx = EFFORT_ORDER.indexOf(requested);
  if (reqIdx >= 0) {
    for (let i = reqIdx; i >= 0; i--) {
      if (supported.includes(EFFORT_ORDER[i])) {
        notes.push(`Clamped reasoningEffort "${requested}" -> "${EFFORT_ORDER[i]}" (${modelMeta.id}).`);
        return { effort: EFFORT_ORDER[i], notes };
      }
    }
  }
  const fallback = supported[supported.length - 1];
  notes.push(`Mapped reasoningEffort "${requested}" -> "${fallback}" (${modelMeta.id}).`);
  return { effort: fallback, notes };
}

/**
 * Resolves serviceTier ONLY when explicitly passed ('priority' / 'ultrafast').
 * Never auto-enables fast tiers because they consume 1.5x–2x usage quota.
 */
export function adaptServiceTier(rawTier, modelMeta) {
  const notes = [];
  const requested = String(rawTier || "").trim().toLowerCase();
  if (!requested || requested === "auto" || requested === "default" || requested === "standard") {
    return { serviceTier: null, notes };
  }

  const normalized = requested === "fast" ? "priority" : requested;
  const tiers = Array.isArray(modelMeta?.service_tiers) ? modelMeta.service_tiers : null;
  if (!tiers || tiers.length === 0) {
    if (modelMeta) {
      notes.push(`Ignored serviceTier "${rawTier}" (unsupported by ${modelMeta.id}).`);
      return { serviceTier: null, notes };
    }
    return { serviceTier: normalized, notes };
  }

  const found = tiers.find(
    (t) =>
      String(t.id || "").toLowerCase() === normalized ||
      String(t.name || "").toLowerCase() === requested
  );
  if (!found) {
    notes.push(
      `Ignored unsupported serviceTier "${rawTier}" for ${modelMeta.id} (supported: ${tiers.map((t) => t.id).join(", ")}).`
    );
    return { serviceTier: null, notes };
  }

  return { serviceTier: found.id, notes };
}

export function estimateUsageCostUsd(usage, pricing, options = {}) {
  if (!usage || !pricing) return null;
  const opts = typeof options === "string" ? { serviceTier: options } : options || {};
  const counts = extractNormalizedUsage(usage, { protocol: opts.protocol });
  if (!counts) return null;

  const { effectivePricing, multiplier: resolvedMultiplier } = resolveServiceTierPricing(
    opts.serviceTier ?? usage.service_tier ?? null,
    pricing,
    opts.modelMeta || null
  );
  const multiplier =
    typeof opts.serviceTierMultiplier === "number" &&
    Number.isFinite(opts.serviceTierMultiplier) &&
    opts.serviceTierMultiplier > 0
      ? opts.serviceTierMultiplier
      : resolvedMultiplier;

  const activePricing = effectivePricing || pricing;
  const promptRate = Number(activePricing.prompt || 0);
  const completionRate = Number(activePricing.completion || 0);
  const cacheReadRate = Number(activePricing.input_cache_read ?? activePricing.prompt ?? 0);
  const cacheWriteRate = Number(activePricing.input_cache_write ?? activePricing.prompt ?? 0);
  if (!Number.isFinite(promptRate) || !Number.isFinite(completionRate)) return null;

  const uncachedPrompt = Math.max(0, counts.promptTokens - counts.cachedTokens - counts.cacheWriteTokens);
  const baseCost =
    uncachedPrompt * promptRate +
    counts.cachedTokens * cacheReadRate +
    counts.cacheWriteTokens * cacheWriteRate +
    counts.completionTokens * completionRate;
  const cost = baseCost * multiplier;
  return cost > 0 ? Number(cost.toFixed(6)) : 0;
}

export function getModelInputModalities(modelMeta) {
  const inputs = Array.isArray(modelMeta?.modalities?.input)
    ? modelMeta.modalities.input.map((x) => String(x).toLowerCase())
    : ["text", "image"];
  return {
    supportsImage: inputs.includes("image"),
    supportsAudio: inputs.includes("audio")
  };
}

function sanitizeSessionId(rawId) {
  const cleaned = String(rawId || "")
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .slice(0, 80);
  if (!cleaned) {
    throw new Error("Invalid sessionId.");
  }
  return cleaned;
}

function isValidSessionData(val) {
  return val !== null && typeof val === "object" && !Array.isArray(val) && Array.isArray(val.messages);
}

export async function loadSessionHistory(sessionId, env = process.env) {
  const safeId = sanitizeSessionId(sessionId);
  const filePath = path.join(getSessionsDir(env), `${safeId}.json`);
  const loaded = await readJsonFileWithRecovery(filePath, {
    validate: isValidSessionData,
    fallback: () => ({ sessionId: safeId, messages: [] })
  });
  return loaded.data;
}

function stripHeavyMediaForStorage(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return String(content ?? "");
  return content
    .map((part) => {
      if (part?.type === "text") return part.text;
      if (part?.type === "image_url") return "[image attachment omitted in history]";
      if (part?.type === "input_audio") return "[audio attachment omitted in history]";
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function extractSessionSummary(raw, fileName) {
  if (!raw || typeof raw !== "object") return null;
  return {
    sessionId: raw.sessionId || fileName.slice(0, -5),
    lastModel: raw.lastModel || "unknown",
    turns: Array.isArray(raw.messages) ? Math.floor(raw.messages.length / 2) : 0,
    updatedAt: raw.updatedAt || null
  };
}

const sessionIndex = createMetadataIndex({ extractSummary: extractSessionSummary });

function buildSessionPayload(safeId, modelId, messages, env = process.env, options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const cfg = resolveRuntimeConfig(opts.configOverrides || {}, env);
  const maxBytes =
    Number.isFinite(Number(opts.maxBytes)) && Number(opts.maxBytes) > 0
      ? Math.max(1024, Math.round(Number(opts.maxBytes)))
      : cfg.maxSessionHistoryBytes;
  const maxMessages =
    Number.isFinite(Number(opts.maxMessages)) && Number(opts.maxMessages) > 0
      ? Math.max(1, Math.round(Number(opts.maxMessages)))
      : 40;
  const usageSummary =
    opts.usageSummary ?? (typeof opts.promptTokens === "number" ? opts : null);

  const normalizedMessages = (Array.isArray(messages) ? messages : [])
    .filter((m) => m && typeof m === "object")
    .map((m) => {
      const clean = {
        role: m.role,
        content: stripHeavyMediaForStorage(m.content)
      };
      if (m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
        clean.tool_calls = m.tool_calls;
      }
      if (m.role === "tool" && m.tool_call_id) {
        clean.tool_call_id = m.tool_call_id;
      }
      return clean;
    });

  const payload = {
    sessionId: safeId,
    lastModel: modelId,
    updatedAt: new Date().toISOString(),
    ...(usageSummary
      ? {
          usage: usageSummary,
          estimatedCostUsd: usageSummary.estimatedCostUsd ?? null
        }
      : {}),
    messages: normalizedMessages
  };
  enforcePersistedHistoryBudget(payload, maxBytes, { maxMessageCount: maxMessages });
  return payload;
}

export async function saveSessionHistory(sessionId, modelId, messages, env = process.env, options = {}) {
  const safeId = sanitizeSessionId(sessionId);
  const dir = getSessionsDir(env);
  const fileName = `${safeId}.json`;
  const filePath = path.join(dir, fileName);
  const payload = buildSessionPayload(safeId, modelId, messages, env, options);
  await updateJsonFileLocked(
    filePath,
    () => payload,
    {
      validate: isValidSessionData,
      fallback: () => ({ sessionId: safeId, messages: [] })
    }
  );
  await sessionIndex.upsert(dir, fileName, extractSessionSummary(payload, fileName));
}

export async function appendSessionTurn(
  sessionId,
  modelId,
  userContent,
  assistantContent,
  env = process.env,
  options = {}
) {
  const safeId = sanitizeSessionId(sessionId);
  const dir = getSessionsDir(env);
  const fileName = `${safeId}.json`;
  const filePath = path.join(dir, fileName);
  const opts = options && typeof options === "object" ? options : {};
  const turnResult =
    opts.turnResult ??
    ("usage" in opts || "failedAttemptUsage" in opts || "failedAttempts" in opts ? opts : null);
  const updated = await updateJsonFileLocked(
    filePath,
    (current) => {
      const existingMessages = Array.isArray(current?.messages) ? current.messages : [];
      let nextUsage = current?.usage || null;
      if (turnResult) {
        const sessionUsageAcc = createUsageAccumulator(current?.usage);
        sessionUsageAcc.recordCall(turnResult);
        nextUsage = sessionUsageAcc.getSummary();
      }
      return buildSessionPayload(
        safeId,
        modelId,
        [
          ...existingMessages,
          { role: "user", content: userContent },
          { role: "assistant", content: assistantContent }
        ],
        env,
        {
          ...opts,
          usageSummary: nextUsage
        }
      );
    },
    {
      validate: isValidSessionData,
      fallback: () => ({ sessionId: safeId, messages: [] })
    }
  );
  await sessionIndex.upsert(dir, fileName, extractSessionSummary(updated.data, fileName));
  Object.defineProperties(updated.data, {
    backupRefreshed: { value: updated.backupRefreshed, enumerable: false },
    backupError: { value: updated.backupError, enumerable: false }
  });
  return updated.data;
}

export async function listStoredSessions(env = process.env) {
  const dir = getSessionsDir(env);
  const indexed = await sessionIndex.list(dir);
  return indexed
    .map((entry) => ({ ...entry }))
    .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
}

export async function clearStoredSession(sessionId, env = process.env) {
  const dir = getSessionsDir(env);
  if (sessionId === "*" || sessionId === "all") {
    await fsp.rm(dir, { recursive: true, force: true });
    await sessionIndex.clear(dir);
    return { cleared: "all" };
  }
  const safeId = sanitizeSessionId(sessionId);
  const fileName = `${safeId}.json`;
  await removeJsonFileWithArtifacts(path.join(dir, fileName));
  await sessionIndex.remove(dir, fileName);
  return { cleared: safeId };
}

function buildProtocolAttemptResult(
  res,
  { modelId, provider, protocolUsed, modelMeta, effort, resolvedTier, baseNotes }
) {
  return {
    model: res.model || modelId,
    provider,
    protocolUsed,
    content: res.content,
    reasoning: res.reasoning,
    assistantMessage: res.assistantMessage,
    toolCalls: res.toolCalls,
    finishReason: res.finishReason,
    usage: res.usage,
    estimatedCostUsd: estimateUsageCostUsd(res.usage, modelMeta?.pricing, {
      protocol: protocolUsed,
      serviceTier: resolvedTier,
      modelMeta
    }),
    ttftMs: res.ttftMs,
    latencyMs: res.latencyMs,
    appliedEffort: effort,
    appliedServiceTier: resolvedTier,
    notes: [...baseNotes]
  };
}

function buildFailedAttemptRecord(err, { modelId, provider, protocol, modelMeta, resolvedTier }) {
  const partialUsage = err?.partialUsage ?? err?.usage ?? null;
  return {
    model: modelId,
    provider,
    protocol,
    serviceTier: resolvedTier || null,
    usage: partialUsage,
    estimatedCostUsd: partialUsage
      ? estimateUsageCostUsd(partialUsage, modelMeta?.pricing, {
          protocol,
          serviceTier: resolvedTier,
          modelMeta
        })
      : null,
    status: Number(err?.status || 0) || null,
    error: String(err?.message || "").slice(0, 200)
  };
}

function attachFailedAttemptsToResult(result, failedAttempts) {
  if (!Array.isArray(failedAttempts) || failedAttempts.length === 0) return result;
  const combined = [...failedAttempts, ...(Array.isArray(result.failedAttempts) ? result.failedAttempts : [])];
  result.failedAttempts = combined;
  result.failedAttemptUsage = summarizeFailedAttempts(combined);
  return result;
}

function attachFailedAttemptsToError(err, failedAttempts) {
  if (!err || typeof err !== "object" || !Array.isArray(failedAttempts) || failedAttempts.length === 0) {
    return err;
  }
  const combined = [...failedAttempts, ...(Array.isArray(err.failedAttempts) ? err.failedAttempts : [])];
  err.failedAttempts = combined;
  err.failedAttemptUsage = summarizeFailedAttempts(combined);
  return err;
}

async function executeProtocolAttempt({
  cfg,
  protocol,
  modelId,
  modelMeta,
  messages,
  tools,
  toolChoice,
  effort,
  resolvedTier,
  baseNotes,
  maxTokens,
  temperature,
  responseFormat,
  signal
}) {
  const startedAt = Date.now();
  const provider = modelMeta?.owned_by || String(modelId || "").split("/")[0] || "unknown";
  const resultContext = {
    modelId,
    provider,
    modelMeta,
    effort,
    resolvedTier,
    baseNotes
  };

  if (protocol === "responses") {
    const res = await invokeResponsesEndpoint({
      cfg,
      modelId,
      messages,
      tools,
      toolChoice,
      effort,
      serviceTier: resolvedTier,
      maxTokens,
      temperature,
      responseFormat,
      signal,
      startedAt
    });
    return buildProtocolAttemptResult(res, { ...resultContext, protocolUsed: "responses" });
  }

  if (protocol === "messages") {
    const res = await invokeAnthropicMessagesEndpoint({
      cfg,
      modelId,
      modelMeta,
      messages,
      tools,
      toolChoice,
      effort,
      maxTokens,
      temperature,
      responseFormat,
      signal,
      startedAt
    });
    return buildProtocolAttemptResult(res, { ...resultContext, protocolUsed: "messages" });
  }

  // Default / explicit "chat" (/v1/chat/completions)
  const chatMessages = prepareChatMessages(messages);
  const body = { model: modelId, messages: chatMessages };
  if (effort) body.reasoning_effort = effort;
  if (resolvedTier) body.service_tier = resolvedTier;
  if (Number.isFinite(maxTokens) && maxTokens > 0) body.max_tokens = Math.round(maxTokens);
  if (Number.isFinite(temperature)) body.temperature = temperature;
  if (responseFormat === "json") body.response_format = { type: "json_object" };
  if (Array.isArray(tools) && tools.length > 0) {
    body.tools = tools;
    if (toolChoice) body.tool_choice = toolChoice;
  }

  // Native default effort may be medium/high/xhigh depending on upstream model, so allow generous first-byte window
  const firstByteTimeoutMs = Math.min(cfg.timeoutMs, 120_000);

  const authHeaders = cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {};

  if (cfg.stream !== false) {
    const streamed = await streamChatCompletion(`${cfg.baseUrl}/v1/chat/completions`, {
      headers: authHeaders,
      body,
      startedAt,
      timeoutMs: cfg.timeoutMs,
      firstByteTimeoutMs,
      signal
    });

    return buildProtocolAttemptResult(streamed, { ...resultContext, protocolUsed: "chat" });
  }

  const data = await requestJson(`${cfg.baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: authHeaders,
    body,
    timeoutMs: cfg.timeoutMs,
    signal
  });
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error(
      `Invalid JSON chat completion payload from ${cfg.baseUrl}/v1/chat/completions: expected an object.`
    );
  }
  const latencyMs = Date.now() - startedAt;
  const parsed = parseChatCompletionResponse(data, modelId, {
    ttftMs: latencyMs,
    latencyMs
  });

  return buildProtocolAttemptResult(parsed, { ...resultContext, protocolUsed: "chat" });
}

async function executeSingleAttempt({
  cfg,
  modelId,
  modelMeta,
  allowedModels,
  messages,
  tools,
  toolChoice,
  reasoningEffort,
  serviceTier,
  maxTokens,
  temperature,
  responseFormat,
  endpoint,
  signal
}) {
  if (
    isTosBlockedModel(modelId, cfg.tosBlockedProviders) ||
    (modelMeta && isTosBlockedModel(modelMeta, cfg.tosBlockedProviders))
  ) {
    throw new Error(
      `Refused model "${modelId}": routing Antigravity (AGY) account models through Magpie is blocked to protect Google Antigravity ToS compliance.`
    );
  }

  let effectiveMeta = modelMeta || null;
  if (!effectiveMeta) {
    const idLower = String(modelId || "").toLowerCase();
    const cachedPool = modelCache.get(getModelCacheKeys(cfg).partitionedKey)?.allowedModels || [];
    const pool = Array.isArray(allowedModels) && allowedModels.length > 0 ? allowedModels : cachedPool;
    effectiveMeta = pool.find((m) => m?.id?.toLowerCase() === idLower) || null;
  }

  const { effort, notes: effortNotes } = adaptReasoningEffort(
    reasoningEffort,
    effectiveMeta,
    cfg.defaultReasoningEffort
  );
  const { serviceTier: resolvedTier, notes: tierNotes } = adaptServiceTier(serviceTier, effectiveMeta);
  const baseNotes = [...effortNotes, ...tierNotes];

  const { protocol, isAuto } = selectProtocolEndpoint(endpoint, modelId, effectiveMeta);
  const attemptArgs = {
    cfg,
    protocol,
    modelId,
    modelMeta: effectiveMeta,
    messages,
    tools,
    toolChoice,
    effort,
    resolvedTier,
    baseNotes,
    maxTokens,
    temperature,
    responseFormat,
    signal
  };

  const provider = effectiveMeta?.owned_by || String(modelId || "").split("/")[0] || "unknown";

  try {
    return await executeProtocolAttempt(attemptArgs);
  } catch (err) {
    const failedRecord = buildFailedAttemptRecord(err, {
      modelId,
      provider,
      protocol,
      modelMeta: effectiveMeta,
      resolvedTier
    });
    if (signal?.aborted || err?.name === "AbortError") {
      throw attachFailedAttemptsToError(err, [failedRecord]);
    }
    const status = Number(err?.status || 0);
    if (
      isAuto &&
      (protocol === "responses" || protocol === "messages") &&
      !err?.receivedAnyPayload &&
      PROTOCOL_FALLBACK_STATUSES.has(status)
    ) {
      try {
        const recoveredChat = await executeProtocolAttempt({
          ...attemptArgs,
          protocol: "chat"
        });
        recoveredChat.notes = [
          `Auto-protocol fallback from "${protocol}" -> "chat" after HTTP ${status} (${String(err.message || "").slice(0, 140)}).`,
          ...(recoveredChat.notes || [])
        ];
        return attachFailedAttemptsToResult(recoveredChat, [failedRecord]);
      } catch (chatErr) {
        const chatFailedRecord = buildFailedAttemptRecord(chatErr, {
          modelId,
          provider,
          protocol: "chat",
          modelMeta: effectiveMeta,
          resolvedTier
        });
        throw attachFailedAttemptsToError(chatErr, [failedRecord, chatFailedRecord]);
      }
    }
    throw attachFailedAttemptsToError(err, [failedRecord]);
  }
}

export async function invokeMagpieRaw(options) {
  const cfg = options.config || resolveRuntimeConfig();
  try {
    return await executeSingleAttempt({ ...options, cfg });
  } catch (err) {
    if (options?.signal?.aborted || err?.name === "AbortError") {
      throw err;
    }
    const primaryFailedAttempts = Array.isArray(err?.failedAttempts) ? err.failedAttempts : [];
    if (cfg.autoFallback !== false && err?.retryable && Array.isArray(options.allowedModels)) {
      const alt = findFallbackCandidate(options.modelId, options.allowedModels);
      if (alt) {
        try {
          const recovered = await executeSingleAttempt({
            ...options,
            cfg,
            modelId: alt.id,
            modelMeta: alt
          });
          recovered.notes = [
            `Auto-failover from ${options.modelId} -> ${alt.id} (${err.message.slice(0, 120)}).`,
            ...(recovered.notes || [])
          ];
          return attachFailedAttemptsToResult(recovered, primaryFailedAttempts);
        } catch (altErr) {
          throw attachFailedAttemptsToError(altErr, primaryFailedAttempts);
        }
      }
    }
    throw err;
  }
}

export async function askMagpieModel(params = {}, env = process.env) {
  const cfg = resolveRuntimeConfig(params.configOverrides || {}, env);
  assertNotTosBlocked(params.model, cfg);

  const baseCwd = params.cwd || process.cwd();
  let savedFilePath = null;
  if (params.saveToFile && String(params.saveToFile).trim()) {
    const canonicalRoot = canonicalizeExistingPath(baseCwd);
    savedFilePath = resolveConfinedPath(params.saveToFile, canonicalRoot, {
      forWrite: true,
      checkAllSegments: true,
      rejectEmpty: true
    });
  }

  const [modelsData, preloadedFiles, priorHistory] = await Promise.all([
    fetchMagpieModels({ config: cfg }),
    preloadRawContextSpecs(Array.isArray(params.files) ? params.files : [], baseCwd),
    params.sessionId ? loadSessionHistory(params.sessionId, env) : Promise.resolve(null)
  ]);

  const resolved = resolveModelSelection(params.model, modelsData.allowedModels, cfg);
  const modalities = getModelInputModalities(resolved.meta);
  const loadedContext = materializeContextForModel(preloadedFiles, modalities);
  const userContent = buildUserMessageContent(params.prompt, loadedContext);

  const messages = [];
  if (params.system && String(params.system).trim()) {
    messages.push({ role: "system", content: String(params.system).trim() });
  }
  if (priorHistory) {
    for (const m of priorHistory.messages) {
      if (m.role === "user" || m.role === "assistant") {
        messages.push({ role: m.role, content: m.content });
      }
    }
  }
  messages.push({ role: "user", content: userContent });

  const result = await invokeMagpieRaw({
    config: cfg,
    allowedModels: modelsData.allowedModels,
    modelId: resolved.modelId,
    modelMeta: resolved.meta,
    messages,
    reasoningEffort: params.reasoningEffort,
    serviceTier: params.serviceTier,
    maxTokens: params.maxTokens,
    temperature: params.temperature,
    responseFormat: params.responseFormat,
    endpoint: params.endpoint || "auto"
  });

  const postWrites = [];
  let sessionAppendResult = null;
  if (params.sessionId) {
    postWrites.push(
      appendSessionTurn(params.sessionId, resolved.modelId, userContent, result.content, env, {
        configOverrides: params.configOverrides,
        maxBytes: params.maxSessionHistoryBytes,
        turnResult: result
      }).then((saved) => {
        sessionAppendResult = saved;
      })
    );
  }

  if (savedFilePath) {
    postWrites.push(
      fsp
        .mkdir(path.dirname(savedFilePath), { recursive: true })
        .then(() => fsp.writeFile(savedFilePath, result.content, "utf8"))
    );
  }

  if (postWrites.length > 0) {
    await Promise.all(postWrites);
  }

  const finalNotes = Array.isArray(result.notes) ? [...result.notes] : [];
  if (sessionAppendResult?.backupRefreshed === false) {
    const reason =
      sessionAppendResult.backupError instanceof Error
        ? sessionAppendResult.backupError.message
        : String(sessionAppendResult.backupError || "unknown error");
    finalNotes.push(
      `Session "${params.sessionId}" saved, but backup refresh failed (${reason}).`
    );
  }

  return {
    ...result,
    notes: finalNotes,
    requestedModel: params.model || cfg.defaultModel,
    resolvedModel: resolved.modelId,
    matchKind: resolved.matchKind,
    contextWarnings: loadedContext.warnings,
    attachedTextBytes: loadedContext.totalTextBytes,
    attachedMediaCount: loadedContext.multimodalParts.length,
    sessionId: params.sessionId || null,
    savedFilePath
  };
}

export async function runMagpieCouncil(params = {}, env = process.env) {
  const cfg = resolveRuntimeConfig(params.configOverrides || {}, env);
  const requestedModels =
    Array.isArray(params.models) && params.models.length > 0
      ? params.models.slice(0, 6)
      : ["codex/gpt-6.2-sol", "cpa/claude-opus-5-5"];

  const startedAt = Date.now();
  const [{ allowedModels }, preloadedFiles] = await Promise.all([
    fetchMagpieModels({ config: cfg }),
    preloadRawContextSpecs(Array.isArray(params.files) ? params.files : [], params.cwd || process.cwd())
  ]);

  const tasks = requestedModels.map(async (rawModel) => {
    const resolved = resolveModelSelection(rawModel, allowedModels, cfg);
    const modalities = getModelInputModalities(resolved.meta);
    const loadedContext = materializeContextForModel(preloadedFiles, modalities);
    const userContent = buildUserMessageContent(params.prompt, loadedContext);

    const messages = [];
    if (params.system && String(params.system).trim()) {
      messages.push({ role: "system", content: String(params.system).trim() });
    }
    messages.push({ role: "user", content: userContent });

    const res = await invokeMagpieRaw({
      config: cfg,
      allowedModels,
      modelId: resolved.modelId,
      modelMeta: resolved.meta,
      messages,
      reasoningEffort: params.reasoningEffort,
      serviceTier: params.serviceTier,
      maxTokens: params.maxTokens,
      temperature: params.temperature,
      endpoint: params.endpoint || "auto"
    });
    return {
      requestedModel: rawModel,
      resolvedModel: resolved.modelId,
      ...res
    };
  });

  const settled = await Promise.allSettled(tasks);
  const results = settled.map((item, idx) => {
    if (item.status === "fulfilled") {
      return { ok: true, ...item.value };
    }
    return {
      ok: false,
      requestedModel: requestedModels[idx],
      error: item.reason instanceof Error ? item.reason.message : String(item.reason)
    };
  });

  return {
    wallTimeMs: Date.now() - startedAt,
    totalModels: requestedModels.length,
    succeeded: results.filter((r) => r.ok).length,
    results
  };
}

export async function runMagpieBatch(params = {}, env = process.env) {
  const items = Array.isArray(params.tasks) ? params.tasks.slice(0, 12) : [];
  if (items.length === 0) {
    throw new Error("'tasks' must be a non-empty array of batch items.");
  }
  const concurrency = Math.max(1, Math.min(8, Number(params.concurrency) || 4));
  const sharedCwd = params.cwd || process.cwd();
  const startedAt = Date.now();

  const results = new Array(items.length);
  let cursor = 0;

  async function worker() {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) return;
      const item = items[idx] || {};
      const label = item.name || `task_${idx + 1}`;
      try {
        const res = await askMagpieModel(
          {
            prompt: item.prompt,
            model: item.model || params.defaultModel,
            system: item.system || params.system,
            files: Array.isArray(item.files) ? item.files : [],
            cwd: item.cwd || sharedCwd,
            reasoningEffort: item.reasoningEffort ?? params.reasoningEffort,
            serviceTier: item.serviceTier ?? params.serviceTier,
            saveToFile: item.saveToFile,
            maxTokens: item.maxTokens || params.maxTokens,
            endpoint: item.endpoint || params.endpoint
          },
          env
        );
        results[idx] = { ok: true, name: label, ...res };
      } catch (err) {
        results[idx] = {
          ok: false,
          name: label,
          error: err instanceof Error ? err.message : String(err)
        };
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));

  return {
    wallTimeMs: Date.now() - startedAt,
    totalTasks: items.length,
    succeeded: results.filter((r) => r?.ok).length,
    results
  };
}

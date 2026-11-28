import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import {
  getSessionsDir,
  isTosBlockedModel,
  resolveRuntimeConfig
} from "./config.mjs";
import {
  buildUserMessageContent,
  materializeContextForModel,
  preloadRawContextSpecs
} from "./context-loader.mjs";
import { requestJson, streamChatCompletion } from "./http-transport.mjs";

const EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max", "ultra"];
const MODEL_FRESH_TTL_MS = 60_000;   // 0ms hot hit without background fetch
const MODEL_STALE_MAX_MS = 600_000;  // 0ms SWR hit + background refresh
const MODEL_DISK_MAX_MS = 3_600_000; // 1h L2 disk cache for cold CLI/server startup

let modelCache = {
  baseUrl: "",
  fetchedAt: 0,
  allowedModels: [],
  blockedModels: []
};
let inflightModelsPromise = null;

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

function tryLoadDiskModelsSync(cfg) {
  try {
    const raw = JSON.parse(fs.readFileSync(cfg.modelsCachePath, "utf8"));
    if (
      raw &&
      raw.baseUrl === cfg.baseUrl &&
      Array.isArray(raw.data) &&
      Date.now() - Number(raw.savedAt || 0) < MODEL_DISK_MAX_MS
    ) {
      const { allowedModels, blockedModels } = partitionModels(raw.data, cfg.tosBlockedProviders);
      if (allowedModels.length > 0) {
        modelCache = {
          baseUrl: cfg.baseUrl,
          fetchedAt: Number(raw.savedAt),
          allowedModels,
          blockedModels
        };
        return true;
      }
    }
  } catch {
    // ignore cold/missing cache
  }
  return false;
}

async function refreshModelsNetwork(cfg) {
  if (inflightModelsPromise) return inflightModelsPromise;

  inflightModelsPromise = (async () => {
    const payload = await requestJson(`${cfg.baseUrl}/v1/models`, {
      method: "GET",
      headers: { Authorization: `Bearer ${cfg.apiKey}` },
      timeoutMs: Math.min(cfg.timeoutMs, 10_000)
    });
    const rawList = Array.isArray(payload?.data) ? payload.data : [];
    const { allowedModels, blockedModels } = partitionModels(rawList, cfg.tosBlockedProviders);
    const now = Date.now();

    modelCache = {
      baseUrl: cfg.baseUrl,
      fetchedAt: now,
      allowedModels,
      blockedModels
    };

    fsp
      .mkdir(path.dirname(cfg.modelsCachePath), { recursive: true })
      .then(() =>
        fsp.writeFile(
          cfg.modelsCachePath,
          JSON.stringify({ baseUrl: cfg.baseUrl, savedAt: now, data: rawList }),
          "utf8"
        )
      )
      .catch(() => {});

    return {
      allowedModels,
      blockedModels,
      cached: false,
      baseUrl: cfg.baseUrl
    };
  })();

  try {
    return await inflightModelsPromise;
  } finally {
    inflightModelsPromise = null;
  }
}

export async function fetchMagpieModels(options = {}) {
  const cfg = options.config || resolveRuntimeConfig(options.overrides || {});
  const now = Date.now();

  if (!options.forceRefresh) {
    if (modelCache.baseUrl !== cfg.baseUrl || modelCache.allowedModels.length === 0) {
      tryLoadDiskModelsSync(cfg);
    }

    if (modelCache.baseUrl === cfg.baseUrl && modelCache.allowedModels.length > 0) {
      const age = now - modelCache.fetchedAt;
      if (age < MODEL_FRESH_TTL_MS) {
        return {
          allowedModels: modelCache.allowedModels,
          blockedModels: modelCache.blockedModels,
          cached: true,
          cacheMode: "memory-fresh",
          baseUrl: cfg.baseUrl
        };
      }
      if (age < MODEL_STALE_MAX_MS) {
        void refreshModelsNetwork(cfg).catch(() => {});
        return {
          allowedModels: modelCache.allowedModels,
          blockedModels: modelCache.blockedModels,
          cached: true,
          cacheMode: "swr",
          baseUrl: cfg.baseUrl
        };
      }
    }
  }

  return refreshModelsNetwork(cfg);
}

/**
 * Proactively warms TCP keep-alive socket + L1/L2 model cache on MCP server startup.
 */
export function warmupMagpieGateway(env = process.env) {
  const cfg = resolveRuntimeConfig({}, env);
  void refreshModelsNetwork(cfg).catch(() => {});
}

export function resolveModelSelection(requestedRaw, allowedModels, cfg) {
  const candidateRaw = String(requestedRaw || cfg.defaultModel || "").trim();
  if (!candidateRaw) {
    if (allowedModels.length === 0) {
      throw new Error("No external models are currently available on the Magpie gateway.");
    }
    return { modelId: allowedModels[0].id, meta: allowedModels[0], matchKind: "first-available" };
  }

  if (isTosBlockedModel(candidateRaw, cfg.tosBlockedProviders)) {
    throw new Error(
      `Refused model "${candidateRaw}": routing Antigravity (AGY) account models through Magpie is blocked to protect Google Antigravity ToS compliance. Use Antigravity's built-in model selector for native AGY models, and use magpie-bridge only for external providers (e.g., codex/*, cpa/*, ai-studio/*, auto/*).`
    );
  }

  const lower = candidateRaw.toLowerCase();
  const aliased = cfg.aliases?.[lower];
  const target = aliased ? String(aliased).trim() : candidateRaw;
  const targetLower = target.toLowerCase();

  if (isTosBlockedModel(target, cfg.tosBlockedProviders)) {
    throw new Error(`Refused aliased model "${target}" due to Antigravity ToS protection policy.`);
  }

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
 * Resolves reasoningEffort ONLY when explicitly requested (or configured via defaultReasoningEffort).
 * When omitted/empty/'default', returns null so the model's native default reasoning effort is untouched.
 */
export function adaptReasoningEffort(rawEffort, modelMeta, defaultEffort = "") {
  const notes = [];
  const candidate = rawEffort !== undefined && rawEffort !== null && String(rawEffort).trim() !== ""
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

export function estimateUsageCostUsd(usage, pricing) {
  if (!usage || !pricing) return null;
  const promptRate = Number(pricing.prompt || 0);
  const completionRate = Number(pricing.completion || 0);
  const cacheReadRate = Number(pricing.input_cache_read ?? pricing.prompt ?? 0);
  if (!Number.isFinite(promptRate) || !Number.isFinite(completionRate)) return null;

  const totalPrompt = Number(usage.prompt_tokens ?? usage.input_tokens ?? 0);
  const cached = Number(
    usage.prompt_tokens_details?.cached_tokens ??
      usage.input_tokens_details?.cached_tokens ??
      0
  );
  const uncachedPrompt = Math.max(0, totalPrompt - cached);
  const completion = Number(usage.completion_tokens ?? usage.output_tokens ?? 0);

  const cost = uncachedPrompt * promptRate + cached * cacheReadRate + completion * completionRate;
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

export async function loadSessionHistory(sessionId, env = process.env) {
  const safeId = sanitizeSessionId(sessionId);
  const filePath = path.join(getSessionsDir(env), `${safeId}.json`);
  try {
    const raw = await fsp.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed?.messages) ? parsed : { sessionId: safeId, messages: [] };
  } catch {
    return { sessionId: safeId, messages: [] };
  }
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

export async function saveSessionHistory(sessionId, modelId, messages, env = process.env) {
  const safeId = sanitizeSessionId(sessionId);
  const dir = getSessionsDir(env);
  await fsp.mkdir(dir, { recursive: true });
  const compactMessages = messages.slice(-40).map((m) => ({
    role: m.role,
    content: stripHeavyMediaForStorage(m.content)
  }));
  const payload = {
    sessionId: safeId,
    lastModel: modelId,
    updatedAt: new Date().toISOString(),
    messages: compactMessages
  };
  await fsp.writeFile(path.join(dir, `${safeId}.json`), `${JSON.stringify(payload, null, 2)}\n`, "utf8");
}

export async function listStoredSessions(env = process.env) {
  const dir = getSessionsDir(env);
  try {
    const entries = await fsp.readdir(dir);
    const out = [];
    for (const name of entries) {
      if (!name.endsWith(".json")) continue;
      try {
        const raw = JSON.parse(await fsp.readFile(path.join(dir, name), "utf8"));
        out.push({
          sessionId: raw.sessionId || name.slice(0, -5),
          lastModel: raw.lastModel || "unknown",
          turns: Array.isArray(raw.messages) ? Math.floor(raw.messages.length / 2) : 0,
          updatedAt: raw.updatedAt || null
        });
      } catch {
        // ignore malformed file
      }
    }
    return out.sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
  } catch {
    return [];
  }
}

export async function clearStoredSession(sessionId, env = process.env) {
  const dir = getSessionsDir(env);
  if (sessionId === "*" || sessionId === "all") {
    await fsp.rm(dir, { recursive: true, force: true });
    return { cleared: "all" };
  }
  const safeId = sanitizeSessionId(sessionId);
  await fsp.rm(path.join(dir, `${safeId}.json`), { force: true });
  return { cleared: safeId };
}

async function executeSingleAttempt({
  cfg,
  modelId,
  modelMeta,
  messages,
  tools,
  toolChoice,
  reasoningEffort,
  serviceTier,
  maxTokens,
  temperature,
  responseFormat,
  endpoint
}) {
  const startedAt = Date.now();
  const { effort, notes: effortNotes } = adaptReasoningEffort(
    reasoningEffort,
    modelMeta,
    cfg.defaultReasoningEffort
  );
  const { serviceTier: resolvedTier, notes: tierNotes } = adaptServiceTier(serviceTier, modelMeta);
  const notes = [...effortNotes, ...tierNotes];

  if (endpoint === "responses") {
    const inputItems = messages.map((m) => ({
      role: m.role === "system" ? "developer" : m.role,
      content: typeof m.content === "string" ? m.content : JSON.stringify(m.content)
    }));
    const body = { model: modelId, input: inputItems };
    if (effort) body.reasoning = { effort };
    if (resolvedTier) body.service_tier = resolvedTier;
    if (Number.isFinite(maxTokens) && maxTokens > 0) body.max_output_tokens = Math.round(maxTokens);
    if (Number.isFinite(temperature)) body.temperature = temperature;

    const data = await requestJson(`${cfg.baseUrl}/v1/responses`, {
      method: "POST",
      headers: { Authorization: `Bearer ${cfg.apiKey}` },
      body,
      timeoutMs: cfg.timeoutMs
    });

    let textOut = typeof data.output_text === "string" ? data.output_text : "";
    const reasoningSummaries = [];
    if (!textOut && Array.isArray(data.output)) {
      const chunks = [];
      for (const item of data.output) {
        if (item?.type === "message" && Array.isArray(item.content)) {
          for (const c of item.content) {
            if (c?.type === "output_text" && c.text) chunks.push(c.text);
          }
        } else if (item?.type === "reasoning" && Array.isArray(item.summary)) {
          for (const s of item.summary) {
            if (s?.text) reasoningSummaries.push(s.text);
          }
        }
      }
      textOut = chunks.join("\n");
    }

    const latencyMs = Date.now() - startedAt;
    return {
      model: data.model || modelId,
      provider: modelMeta?.owned_by || modelId.split("/")[0] || "unknown",
      content: textOut,
      reasoning: reasoningSummaries.join("\n") || null,
      toolCalls: [],
      finishReason: data.status || "completed",
      usage: data.usage || null,
      estimatedCostUsd: estimateUsageCostUsd(data.usage, modelMeta?.pricing),
      ttftMs: latencyMs,
      latencyMs,
      appliedEffort: effort,
      appliedServiceTier: resolvedTier,
      notes
    };
  }

  const body = { model: modelId, messages };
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

  if (cfg.stream !== false) {
    const streamed = await streamChatCompletion(`${cfg.baseUrl}/v1/chat/completions`, {
      headers: { Authorization: `Bearer ${cfg.apiKey}` },
      body,
      startedAt,
      timeoutMs: cfg.timeoutMs,
      firstByteTimeoutMs
    });

    return {
      model: streamed.model || modelId,
      provider: modelMeta?.owned_by || modelId.split("/")[0] || "unknown",
      content: streamed.content,
      reasoning: streamed.reasoning,
      assistantMessage: streamed.assistantMessage,
      toolCalls: streamed.toolCalls,
      finishReason: streamed.finishReason,
      usage: streamed.usage,
      estimatedCostUsd: estimateUsageCostUsd(streamed.usage, modelMeta?.pricing),
      ttftMs: streamed.ttftMs,
      latencyMs: streamed.latencyMs,
      appliedEffort: effort,
      appliedServiceTier: resolvedTier,
      notes
    };
  }

  const data = await requestJson(`${cfg.baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${cfg.apiKey}` },
    body,
    timeoutMs: cfg.timeoutMs
  });
  const choice = Array.isArray(data?.choices) ? data.choices[0] : null;
  const msg = choice?.message || {};
  const content =
    typeof msg.content === "string"
      ? msg.content
      : Array.isArray(msg.content)
        ? msg.content.map((p) => (typeof p === "string" ? p : p?.text || "")).join("")
        : "";
  const reasoning = msg.reasoning_content || msg.reasoning || null;
  const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
  const latencyMs = Date.now() - startedAt;

  return {
    model: data.model || modelId,
    provider: modelMeta?.owned_by || modelId.split("/")[0] || "unknown",
    content,
    reasoning: typeof reasoning === "string" ? reasoning : null,
    assistantMessage: msg,
    toolCalls,
    finishReason: choice?.finish_reason || "stop",
    usage: data.usage || null,
    estimatedCostUsd: estimateUsageCostUsd(data.usage, modelMeta?.pricing),
    ttftMs: latencyMs,
    latencyMs,
    appliedEffort: effort,
    appliedServiceTier: resolvedTier,
    notes
  };
}

export async function invokeMagpieRaw(options) {
  const cfg = options.config || resolveRuntimeConfig();
  try {
    return await executeSingleAttempt({ ...options, cfg });
  } catch (err) {
    if (cfg.autoFallback !== false && err?.retryable && Array.isArray(options.allowedModels)) {
      const alt = findFallbackCandidate(options.modelId, options.allowedModels);
      if (alt) {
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
        return recovered;
      }
    }
    throw err;
  }
}

export async function askMagpieModel(params = {}, env = process.env) {
  const cfg = resolveRuntimeConfig(params.configOverrides || {}, env);

  const [modelsData, preloadedFiles, priorHistory] = await Promise.all([
    fetchMagpieModels({ config: cfg }),
    preloadRawContextSpecs(Array.isArray(params.files) ? params.files : [], params.cwd || process.cwd()),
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
    endpoint: params.endpoint === "responses" ? "responses" : "chat"
  });

  const postWrites = [];
  if (params.sessionId) {
    const updatedMessages = [
      ...(priorHistory ? priorHistory.messages : []),
      { role: "user", content: userContent },
      { role: "assistant", content: result.content }
    ];
    postWrites.push(saveSessionHistory(params.sessionId, resolved.modelId, updatedMessages, env));
  }

  let savedFilePath = null;
  if (params.saveToFile && String(params.saveToFile).trim()) {
    const baseCwd = params.cwd ? path.resolve(params.cwd) : process.cwd();
    savedFilePath = path.isAbsolute(params.saveToFile)
      ? path.resolve(params.saveToFile)
      : path.resolve(baseCwd, params.saveToFile);
    postWrites.push(
      fsp
        .mkdir(path.dirname(savedFilePath), { recursive: true })
        .then(() => fsp.writeFile(savedFilePath, result.content, "utf8"))
    );
  }

  if (postWrites.length > 0) {
    await Promise.all(postWrites);
  }

  return {
    ...result,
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
  const requestedModels = Array.isArray(params.models) && params.models.length > 0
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
      endpoint: "chat"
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
            maxTokens: item.maxTokens || params.maxTokens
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

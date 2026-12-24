#!/usr/bin/env node
import { readFileSync } from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertOptionalBoolean, clearSavedAgent, listSavedAgents, runMagpieAgentTask } from "./agent-loop.mjs";
import { runCli } from "./cli.mjs";
import { maskSecret, resolveDataDir, resolveRuntimeConfig, updateStoredConfig } from "./config.mjs";
import {
  askMagpieModel,
  clearStoredSession,
  fetchMagpieModels,
  listStoredSessions,
  runMagpieBatch,
  runMagpieCouncil,
  warmupMagpieGateway,
} from "./magpie-client.mjs";
import { assertOptionalCommandList, assertVerifyCommandAllowed, resolveShellPolicy } from "./shell-policy.mjs";
import {
  discardMagpieSwarmWorktrees,
  getMagpieSwarmDeltaSnapshot,
  getMagpieSwarmLiveMeta,
  getMagpieSwarmSnapshot,
  listMagpieSwarms,
  mergeMagpieSwarmWorktrees,
  postToMagpieSwarm,
  previewMagpieSwarmWorktrees,
  retryFailedWorkers,
  startMagpieSwarm,
  stopAllActiveMagpieSwarms,
  stopMagpieSwarm,
} from "./swarm-engine.mjs";
import { assertOptionalMaxBudgetUsd, formatUsd } from "./usage-accounting.mjs";
import { canonicalizeExistingPath } from "./workspace-paths.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_MANIFEST_PATH = path.resolve(__dirname, "..", "plugin.json");
const PLUGIN_MANIFEST = JSON.parse(readFileSync(PLUGIN_MANIFEST_PATH, "utf8"));
const SERVER_NAME = "magpie-bridge";
const SERVER_VERSION = String(PLUGIN_MANIFEST.version || "").trim();
if (!SERVER_VERSION) {
  throw new Error(`Missing "version" field in ${PLUGIN_MANIFEST_PATH}`);
}
const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

const UI_RESOURCE_URI = "ui://magpie/swarm.html";
const UI_RESOURCE_MIME = "text/html;profile=mcp-app";
const DEFAULT_UI_HTML_PATH = path.resolve(__dirname, "..", "assets", "swarm-ui.html");
const MAX_UI_HTML_BYTES = 10 * 1024 * 1024;
const MAX_STRUCTURED_SNAPSHOT_BYTES = 450 * 1024;
const MAX_SNAPSHOT_CACHE_ENTRIES = 32;
const MAX_SWARM_LIST_ITEMS = 50;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 3000;

function normalizeStringArrayArg(val) {
  if (val === undefined || val === null) return [];
  if (Array.isArray(val)) {
    return val.map((x) => String(x).trim()).filter(Boolean);
  }
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          return parsed.map((x) => String(x).trim()).filter(Boolean);
        }
      } catch {
        // fall through
      }
    }
    return trimmed
      .split(/[\r\n,]+/)
      .map((x) => x.trim())
      .filter(Boolean);
  }
  return [];
}

function normalizeOptionalWorkerFilterArg(rawWorkers) {
  if (rawWorkers === undefined) return undefined;
  if (rawWorkers === null) {
    throw new Error("'workers' must be a non-empty array of worker names (omit 'workers' to target all workers).");
  }
  const validateArray = (items) => {
    if (items.length === 0) {
      throw new Error("'workers' cannot be empty; omit 'workers' to target all workers.");
    }
    const seen = new Set();
    const cleanedNames = [];
    for (const item of items) {
      if (typeof item !== "string") {
        throw new Error("'workers' must contain only non-empty worker name strings.");
      }
      const cleaned = item.trim().replace(/^@/, "").trim();
      if (!cleaned) {
        throw new Error("'workers' must contain only non-empty worker name strings.");
      }
      if (seen.has(cleaned)) continue;
      seen.add(cleaned);
      cleanedNames.push(cleaned);
    }
    return cleanedNames;
  };
  if (Array.isArray(rawWorkers)) {
    return validateArray(rawWorkers);
  }
  if (typeof rawWorkers === "string") {
    const trimmed = rawWorkers.trim();
    if (!trimmed) {
      throw new Error("'workers' cannot be empty; omit 'workers' to target all workers.");
    }
    if (trimmed.startsWith("[")) {
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        throw new Error("'workers' must be a non-empty array of worker names (omit 'workers' to target all workers).");
      }
      if (!Array.isArray(parsed)) {
        throw new Error("'workers' must be a non-empty array of worker names (omit 'workers' to target all workers).");
      }
      return validateArray(parsed);
    }
    return validateArray(trimmed.split(/[\r\n,]+/));
  }
  throw new Error("'workers' must be a non-empty array of worker names (omit 'workers' to target all workers).");
}

function normalizeOptionalBooleanArg(rawValue, fieldName) {
  if (rawValue === undefined) return undefined;
  if (typeof rawValue !== "boolean") {
    throw new Error(`'${fieldName}' must be a boolean (true or false).`);
  }
  return rawValue;
}

function normalizeObjectArrayArg(val, fieldName) {
  if (Array.isArray(val)) return val;
  if (typeof val === "string" && val.trim().startsWith("[")) {
    const parsed = JSON.parse(val.trim());
    if (Array.isArray(parsed)) return parsed;
  }
  throw new Error(`'${fieldName}' must be an array of objects (or JSON array string).`);
}

function normalizeRecipients(rawTo) {
  const items = normalizeStringArrayArg(rawTo);
  if (items.length === 0) return ["@all"];
  return items.map((r) => (r.startsWith("@") ? r : `@${r}`));
}

function normalizeWorkerDefinitions(rawWorkers) {
  const workers = normalizeObjectArrayArg(rawWorkers, "workers");
  return workers.map((w, idx) => {
    if (!w || typeof w !== "object") {
      throw new Error("Each worker entry must be an object with 'name' and 'task'.");
    }
    const out = {
      name: String(w.name || "").trim(),
      task: String(w.task || "").trim(),
    };
    const workerLabel = out.name || `worker-${idx + 1}`;
    if (w.role !== undefined) out.role = String(w.role).trim();
    if (w.model !== undefined) out.model = w.model;
    if (w.dependsOn !== undefined) out.dependsOn = normalizeStringArrayArg(w.dependsOn);
    if (w.workspaceRoot !== undefined) out.workspaceRoot = w.workspaceRoot;
    if (w.seedFiles !== undefined) out.seedFiles = normalizeStringArrayArg(w.seedFiles);
    if (w.allowWrite !== undefined) {
      out.allowWrite = assertOptionalBoolean(w.allowWrite, "allowWrite", `Worker "${workerLabel}"`);
    }
    if (w.allowShell !== undefined) {
      out.allowShell = assertOptionalBoolean(w.allowShell, "allowShell", `Worker "${workerLabel}"`);
    }
    if (w.allowedCommands !== undefined) {
      out.allowedCommands = assertOptionalCommandList(w.allowedCommands, "allowedCommands", `Worker "${workerLabel}"`);
    }
    if (w.deniedCommands !== undefined) {
      out.deniedCommands = assertOptionalCommandList(w.deniedCommands, "deniedCommands", `Worker "${workerLabel}"`);
    }
    if (w.isolatedWorktree !== undefined) out.isolatedWorktree = Boolean(w.isolatedWorktree);
    if (w.verifyCommand !== undefined) out.verifyCommand = w.verifyCommand;
    if (w.maxSteps !== undefined) out.maxSteps = Number(w.maxSteps);
    if (w.maxWakeups !== undefined) out.maxWakeups = Number(w.maxWakeups);
    if (w.maxBudgetUsd !== undefined) {
      out.maxBudgetUsd = assertOptionalMaxBudgetUsd(w.maxBudgetUsd, "maxBudgetUsd", `Worker "${workerLabel}"`);
    }
    if (w.endpoint !== undefined) out.endpoint = String(w.endpoint).trim();
    if (w.inheritWorkspaceRules !== undefined) out.inheritWorkspaceRules = Boolean(w.inheritWorkspaceRules);
    if (w.reasoningEffort !== undefined) out.reasoningEffort = w.reasoningEffort;
    if (w.serviceTier !== undefined) out.serviceTier = w.serviceTier;
    if (w.system !== undefined) out.system = w.system;
    return out;
  });
}

function assertVerifyCommandAllowedForSwarm(
  allowShell,
  allowedCommands,
  deniedCommands,
  verifyCommand,
  workers,
  config,
) {
  const topAllowShell = assertOptionalBoolean(allowShell, "allowShell") ?? false;
  const topAllowedCommands = assertOptionalCommandList(allowedCommands, "allowedCommands");
  const topDeniedCommands = assertOptionalCommandList(deniedCommands, "deniedCommands");
  const topShellPolicy = resolveShellPolicy({
    allowShell: topAllowShell,
    allowedCommands: topAllowedCommands,
    deniedCommands: topDeniedCommands,
    config,
  });
  const topVerify = typeof verifyCommand === "string" ? verifyCommand.trim() : "";
  if (topVerify) {
    assertVerifyCommandAllowed(topVerify, topShellPolicy);
  }
  for (let i = 0; i < workers.length; i++) {
    const w = workers[i];
    const label = w.name || `worker-${i + 1}`;
    const workerAllowShell =
      w.allowShell !== undefined
        ? assertOptionalBoolean(w.allowShell, "allowShell", `Worker "${label}"`)
        : topAllowShell;
    const workerAllowedCommands =
      w.allowedCommands !== undefined
        ? assertOptionalCommandList(w.allowedCommands, "allowedCommands", `Worker "${label}"`)
        : topShellPolicy.allowedCommands;
    const workerDeniedCommands =
      w.deniedCommands !== undefined
        ? assertOptionalCommandList(w.deniedCommands, "deniedCommands", `Worker "${label}"`)
        : topShellPolicy.deniedCommands;
    const workerShellPolicy = resolveShellPolicy({
      allowShell: workerAllowShell,
      allowedCommands: workerAllowedCommands,
      deniedCommands: workerDeniedCommands,
      config,
    });
    const workerVerify = typeof w.verifyCommand === "string" ? w.verifyCommand.trim() : "";
    if (workerVerify) {
      assertVerifyCommandAllowed(workerVerify, workerShellPolicy, `Worker "${label}"`);
    }
  }
}

function truncateText(text, maxChars) {
  if (typeof text !== "string") return text;
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 20))}... [truncated]`;
}

const VERIFY_OUTPUT_TAIL_MARKER = "... [truncated; showing tail]\n";

function truncateTailText(text, maxChars) {
  if (typeof text !== "string") return text;
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  if (maxChars <= VERIFY_OUTPUT_TAIL_MARKER.length) {
    const shortMarker = "... ";
    return maxChars > shortMarker.length
      ? `${shortMarker}${text.slice(-(maxChars - shortMarker.length))}`
      : text.slice(-maxChars);
  }
  return `${VERIFY_OUTPUT_TAIL_MARKER}${text.slice(-(maxChars - VERIFY_OUTPUT_TAIL_MARKER.length))}`;
}

function trimVerifyResult(verifyResult, maxOutputChars) {
  if (!verifyResult || typeof verifyResult !== "object") return verifyResult;
  return {
    ...verifyResult,
    stdout:
      typeof verifyResult.stdout === "string"
        ? truncateTailText(verifyResult.stdout, maxOutputChars)
        : verifyResult.stdout,
    stderr:
      typeof verifyResult.stderr === "string"
        ? truncateTailText(verifyResult.stderr, maxOutputChars)
        : verifyResult.stderr,
    output:
      typeof verifyResult.output === "string"
        ? truncateTailText(verifyResult.output, maxOutputChars)
        : verifyResult.output,
  };
}

const SNAPSHOT_TRIM_STAGES = [
  { msgChars: 4000, summaryChars: 4000, verifyChars: 1500, maxBoard: 80, maxFilesRead: 120 },
  { msgChars: 1600, summaryChars: 1600, verifyChars: 600, maxBoard: 50, maxFilesRead: 50 },
  { msgChars: 700, summaryChars: 700, verifyChars: 250, maxBoard: 25, maxFilesRead: 25 },
  { msgChars: 300, summaryChars: 300, verifyChars: 120, maxBoard: 12, maxFilesRead: 10 },
];

function trimStructuredPayload(payload, boardKey, maxBytes = MAX_STRUCTURED_SNAPSHOT_BYTES) {
  if (!payload || typeof payload !== "object") {
    return { trimmed: payload, boardTrimmed: false, fitsBudget: true };
  }
  const serialized = JSON.stringify(payload);
  if (Buffer.byteLength(serialized, "utf8") <= maxBytes) {
    return { trimmed: payload, boardTrimmed: false, fitsBudget: true };
  }

  let trimmed = payload;
  let boardTrimmed = false;
  for (const s of SNAPSHOT_TRIM_STAGES) {
    const rawBoard = Array.isArray(payload[boardKey]) ? payload[boardKey] : [];
    boardTrimmed = rawBoard.length > s.maxBoard;
    const slicedBoard = boardTrimmed ? rawBoard.slice(-s.maxBoard) : rawBoard;
    const rawWorkers = Array.isArray(payload.workers) ? payload.workers : [];

    trimmed = {
      ...payload,
      [boardKey]: slicedBoard.map((m) => ({
        ...m,
        text: truncateText(String(m?.text ?? ""), s.msgChars),
      })),
      workers: rawWorkers.map((w) => ({
        ...w,
        task: typeof w?.task === "string" ? truncateText(w.task, s.summaryChars) : w?.task,
        filesRead: Array.isArray(w?.filesRead) ? w.filesRead.slice(0, s.maxFilesRead) : [],
        diffStat: typeof w?.diffStat === "string" ? truncateText(w.diffStat, s.summaryChars) : w?.diffStat,
        verifyResult: trimVerifyResult(w?.verifyResult, s.verifyChars),
        lastSummary: typeof w?.lastSummary === "string" ? truncateText(w.lastSummary, s.summaryChars) : w?.lastSummary,
        error: typeof w?.error === "string" ? truncateText(w.error, s.summaryChars) : w?.error,
      })),
      ...(Array.isArray(payload.worktreeCleanupErrors)
        ? {
            worktreeCleanupErrors: payload.worktreeCleanupErrors.map((e) =>
              truncateText(String(e ?? ""), s.summaryChars),
            ),
          }
        : {}),
    };

    if (Buffer.byteLength(JSON.stringify(trimmed), "utf8") <= maxBytes) {
      return { trimmed, boardTrimmed, fitsBudget: true };
    }
  }

  return {
    trimmed,
    boardTrimmed,
    fitsBudget: Buffer.byteLength(JSON.stringify(trimmed), "utf8") <= maxBytes,
  };
}

function trimSnapshotForPayloadWithMeta(snapshot, maxBytes = MAX_STRUCTURED_SNAPSHOT_BYTES) {
  return trimStructuredPayload(snapshot, "board", maxBytes);
}

function trimSnapshotForPayload(snapshot, maxBytes = MAX_STRUCTURED_SNAPSHOT_BYTES) {
  return trimSnapshotForPayloadWithMeta(snapshot, maxBytes).trimmed;
}

function trimDeltaForPayload(deltaSwarm, maxBytes = MAX_STRUCTURED_SNAPSHOT_BYTES) {
  return trimStructuredPayload(deltaSwarm, "boardDelta", maxBytes);
}

async function buildGatewaySummary() {
  const cfg = resolveRuntimeConfig();
  let timer;
  try {
    const data = await Promise.race([
      fetchMagpieModels({ config: cfg, forceRefresh: false }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Gateway status check timed out")), 2500);
        timer.unref?.();
      }),
    ]);
    clearTimeout(timer);
    const models = (data.allowedModels || []).map((m) => ({
      id: m.id,
      displayName: m.display_name || m.id,
      provider: m.owned_by || (m.id.includes("/") ? m.id.split("/")[0] : "external"),
      reasoning: Boolean(m.reasoning),
      toolCall: Boolean(m.tool_call),
    }));
    return {
      baseUrl: cfg.baseUrl,
      online: true,
      defaultModel: cfg.defaultModel,
      modelCount: models.length,
      models,
      aliases: cfg.aliases || {},
    };
  } catch (err) {
    clearTimeout(timer);
    return {
      baseUrl: cfg.baseUrl,
      online: false,
      defaultModel: cfg.defaultModel,
      modelCount: 0,
      models: [],
      aliases: cfg.aliases || {},
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function filterMagpieModels(allowedModels, filters = {}) {
  let filtered = Array.isArray(allowedModels) ? allowedModels : [];
  if (filters.provider) {
    const p = String(filters.provider).trim().toLowerCase();
    filtered = filtered.filter(
      (m) => String(m.owned_by || "").toLowerCase() === p || m.id.toLowerCase().startsWith(`${p}/`),
    );
  }
  if (filters.search) {
    const q = String(filters.search).trim().toLowerCase();
    filtered = filtered.filter(
      (m) =>
        m.id.toLowerCase().includes(q) ||
        String(m.display_name || "")
          .toLowerCase()
          .includes(q) ||
        String(m.magpie_label || "")
          .toLowerCase()
          .includes(q) ||
        String(m.owned_by || "")
          .toLowerCase()
          .includes(q),
    );
  }
  if (filters.onlyReasoning) {
    filtered = filtered.filter((m) => Boolean(m.reasoning));
  }
  return filtered;
}

function formatModelsMarkdown(
  { allowedModels, blockedModels, baseUrl, cached, cacheMode },
  filters = {},
  cfg,
  prefiltered = null,
) {
  const filtered = prefiltered ?? filterMagpieModels(allowedModels, filters);

  const groups = new Map();
  for (const m of filtered) {
    const prefix = m.id.includes("/") ? m.id.split("/")[0] : "";
    const groupKey = prefix === "auto" ? `auto (routing -> ${m.owned_by || "mixed"})` : m.owned_by || prefix || "other";
    if (!groups.has(groupKey)) groups.set(groupKey, []);
    groups.get(groupKey).push(m);
  }

  const cacheBadge = cached ? `cached:${cacheMode || "hit"}` : "live";
  const effortLabel = cfg.defaultReasoningEffort || "model-default";
  const lines = [
    `# Magpie Gateway Models (${filtered.length}/${allowedModels.length} external models)`,
    `- **Gateway**: \`${baseUrl}\` (${cacheBadge}) | **Default Model**: \`${cfg.defaultModel}\` (effort=\`${effortLabel}\`, tier=\`standard 1x\`)`,
    `- **ToS Guardrail**: Active (excludes \`${cfg.tosBlockedProviders.join(", ")}\`; blocked ${blockedModels.length} model(s))`,
  ];

  const aliasEntries = Object.entries(cfg.aliases || {});
  if (aliasEntries.length > 0 && !filters.provider && !filters.search) {
    lines.push(`- **Short Aliases**: ${aliasEntries.map(([k, v]) => `\`${k}\`->\`${v}\``).join(", ")}`);
  }
  lines.push("");

  if (filtered.length === 0) {
    lines.push("_No models matched the given filter._");
    return lines.join("\n");
  }

  for (const [groupName, items] of groups.entries()) {
    lines.push(`## Provider Group: \`${groupName}\` (${items.length})`);
    lines.push("| Model ID | Display Name | Context / MaxOut | Reasoning Levels | Tiers & Modalities |");
    lines.push("| :--- | :--- | :--- | :--- | :--- |");
    for (const m of items) {
      const ctxK = m.context_window ? `${Math.round(m.context_window / 1024)}K` : "-";
      const outK = m.max_output_tokens ? `${Math.round(m.max_output_tokens / 1024)}K` : "-";
      const levels =
        Array.isArray(m.reasoning_levels) && m.reasoning_levels.length > 0
          ? m.reasoning_levels.join("/")
          : m.reasoning
            ? "yes"
            : "no";
      const tiers =
        Array.isArray(m.service_tiers) && m.service_tiers.length > 0
          ? `tiers:${m.service_tiers.map((t) => t.id).join(",")}`
          : "";
      const mods = Array.isArray(m.modalities?.input) ? m.modalities.input.join("+") : "text";
      const toolsBadge = m.tool_call ? "+tools" : "";
      const extra = [mods + toolsBadge, tiers].filter(Boolean).join("; ");
      lines.push(`| \`${m.id}\` | ${m.display_name || m.id} | ${ctxK} / ${outK} | \`${levels}\` | ${extra} |`);
    }
    lines.push("");
  }

  return lines.join("\n");
}

function formatAskResultMarkdown(res, includeReasoning = false) {
  const timingStr =
    res.ttftMs && res.ttftMs < res.latencyMs
      ? `ttft=${(res.ttftMs / 1000).toFixed(2)}s, total=${(res.latencyMs / 1000).toFixed(2)}s`
      : `latency=${(res.latencyMs / 1000).toFixed(2)}s`;

  const metaParts = [
    `model=\`${res.model}\``,
    `provider=\`${res.provider}\``,
    res.protocolUsed ? `proto=\`${res.protocolUsed}\`` : null,
    `effort=\`${res.appliedEffort || "default"}\``,
    res.appliedServiceTier ? `tier=\`${res.appliedServiceTier}\`` : null,
    timingStr,
  ].filter(Boolean);

  if (res.usage) {
    const p = res.usage.prompt_tokens ?? res.usage.input_tokens ?? 0;
    const c = res.usage.completion_tokens ?? res.usage.output_tokens ?? 0;
    const r = res.usage.completion_tokens_details?.reasoning_tokens ?? 0;
    metaParts.push(`tokens=${p}in/${c}out${r ? `(${r}reason)` : ""}`);
  }
  if (res.estimatedCostUsd !== null && res.estimatedCostUsd > 0) {
    metaParts.push(`est=$${res.estimatedCostUsd}`);
  }
  if (res.sessionId) {
    metaParts.push(`session=\`${res.sessionId}\``);
  }

  const out = [`> **Magpie Response** (${metaParts.join(" | ")})`];

  if (res.notes?.length > 0) {
    out.push(`> _Notes: ${res.notes.join(" ")}_`);
  }
  if (res.contextWarnings?.length > 0) {
    out.push(`> _Context warnings: ${res.contextWarnings.join("; ")}_`);
  }
  if (res.savedFilePath) {
    out.push(`> _Saved full output to: \`${res.savedFilePath}\`_`);
  }
  out.push("");

  if (includeReasoning && res.reasoning) {
    out.push(`<details><summary>Reasoning Summary</summary>\n\n${res.reasoning}\n\n</details>\n`);
  }

  out.push(res.content || "_(Empty response content)_");
  return out.join("\n");
}

function formatCouncilMarkdown(council) {
  const lines = [
    `# Magpie Multi-Model Council (${council.succeeded}/${council.totalModels} succeeded in ${(council.wallTimeMs / 1000).toFixed(2)}s)`,
    "",
  ];
  for (const item of council.results) {
    if (!item.ok) {
      lines.push(`## ❌ \`${item.requestedModel}\` (Failed)`);
      lines.push(`Error: ${item.error}`);
      lines.push("");
      continue;
    }
    const p = item.usage?.prompt_tokens ?? 0;
    const c = item.usage?.completion_tokens ?? 0;
    const costStr = item.estimatedCostUsd ? ` | est $${item.estimatedCostUsd}` : "";
    const tierStr = item.appliedServiceTier ? ` | tier: \`${item.appliedServiceTier}\`` : "";
    lines.push(
      `## ✅ \`${item.model}\` (provider: \`${item.provider}\` | effort: \`${item.appliedEffort || "default"}\`${tierStr} | ttft ${(item.ttftMs / 1000).toFixed(2)}s / total ${(item.latencyMs / 1000).toFixed(2)}s | ${p}in/${c}out${costStr})`,
    );
    if (item.notes?.length > 0) {
      lines.push(`_${item.notes.join(" ")}_`);
    }
    lines.push("");
    lines.push(item.content || "_(Empty response)_");
    lines.push("");
  }
  return lines.join("\n");
}

function formatBatchMarkdown(batch) {
  const lines = [
    `# Magpie Concurrent Batch (${batch.succeeded}/${batch.totalTasks} succeeded in ${(batch.wallTimeMs / 1000).toFixed(2)}s)`,
    "",
  ];
  for (const item of batch.results) {
    if (!item.ok) {
      lines.push(`## ❌ \`${item.name}\` (Failed)`);
      lines.push(`Error: ${item.error}`);
      lines.push("");
      continue;
    }
    const tierStr = item.appliedServiceTier ? `, tier=\`${item.appliedServiceTier}\`` : "";
    lines.push(
      `## ✅ \`${item.name}\` — \`${item.model}\` (effort=\`${item.appliedEffort || "default"}\`${tierStr}, ${(item.latencyMs / 1000).toFixed(2)}s)`,
    );
    lines.push("");
    lines.push(item.content || "_(Empty response)_");
    lines.push("");
  }
  return lines.join("\n");
}

function formatAgentTaskMarkdown(res) {
  const modeBits = [res.allowWrite ? "READ-WRITE" : "READ-ONLY"];
  if (res.allowShell) modeBits.push("SHELL");
  const protoStr =
    Array.isArray(res.protocolsUsed) && res.protocolsUsed.length > 0
      ? ` | **Protocol**: \`${res.protocolsUsed.join(",")}\``
      : "";
  const resumeBadge = res.resumed ? " (resumed)" : "";
  const compactStr = res.compactedToolOutputs ? ` | **Compacted**: ${res.compactedToolOutputs} output(s)` : "";
  const rulesParts = [];
  if (Array.isArray(res.staticRuleFiles) && res.staticRuleFiles.length > 0) {
    rulesParts.push(`static: ${res.staticRuleFiles.map((f) => `\`${f}\``).join(", ")}`);
  }
  if (Array.isArray(res.activatedGlobRules) && res.activatedGlobRules.length > 0) {
    rulesParts.push(`glob: ${res.activatedGlobRules.map((f) => `\`${f}\``).join(", ")}`);
  }

  const usageExtras = [];
  if (res.usage?.cachedTokens > 0) usageExtras.push(`cached=${res.usage.cachedTokens}`);
  if (res.usage?.cacheWriteTokens > 0) usageExtras.push(`cacheWrite=${res.usage.cacheWriteTokens}`);
  if (res.usage?.reasoningTokens > 0) usageExtras.push(`reasoning=${res.usage.reasoningTokens}`);
  if (res.usage?.missingUsageCalls > 0) usageExtras.push(`missingUsage=${res.usage.missingUsageCalls}`);
  if (res.usage?.failedAttemptUsage?.attempts > 0) {
    usageExtras.push(`failedAttempts=${res.usage.failedAttemptUsage.attempts}`);
  }
  const hasEstimatedCost = typeof res.estimatedCostUsd === "number" && Number.isFinite(res.estimatedCostUsd);
  const hasBudgetCap = typeof res.maxBudgetUsd === "number" && Number.isFinite(res.maxBudgetUsd);
  if (hasEstimatedCost && (res.estimatedCostUsd > 0 || hasBudgetCap)) {
    usageExtras.push(`est=${formatUsd(res.estimatedCostUsd)}`);
  }
  const usageExtraStr = usageExtras.length > 0 ? ` (${usageExtras.join(", ")})` : "";
  const budgetStr = hasBudgetCap
    ? ` | **Budget**: ${hasEstimatedCost ? formatUsd(res.estimatedCostUsd) : "N/A"} / ${formatUsd(res.maxBudgetUsd)}`
    : "";

  const lines = [
    `# Magpie Autonomous Agent Report (\`${res.resolvedModel}\` — \`${res.agentId}\`${resumeBadge})`,
    `- **Agent ID**: \`${res.agentId}\` | **Mode**: ${modeBits.join("+")}${protoStr} | **Tool Calls**: ${res.stepsExecuted} | **Latency**: ${(res.latencyMs / 1000).toFixed(2)}s | **Tokens**: ${res.totalPromptTokens}in / ${res.totalCompletionTokens}out${usageExtraStr}${budgetStr}${compactStr}`,
    res.exhaustedBudget
      ? `> ⚠️ **Budget cap reached**: Stopped before starting another model call (${hasEstimatedCost ? formatUsd(res.estimatedCostUsd) : "N/A"} / ${hasBudgetCap ? formatUsd(res.maxBudgetUsd) : "N/A"}).`
      : null,
    res.budgetWarning ? `> ⚠️ ${res.budgetWarning}` : null,
    rulesParts.length > 0 ? `- **Workspace Rules**: ${rulesParts.join(" | ")}` : null,
    res.filesRead.length > 0
      ? `- **Files Read (${res.filesRead.length})**: ${res.filesRead.map((f) => `\`${f}\``).join(", ")}`
      : null,
    res.filesModified.length > 0
      ? `- **Files Modified (${res.filesModified.length})**: ${res.filesModified.map((f) => `\`${f}\``).join(", ")}`
      : null,
    res.verifyResult
      ? `- **Verify (\`${res.verifyResult.command}\`)**: ${res.verifyResult.exitCode === 0 ? "✅ PASS" : `❌ EXIT ${res.verifyResult.exitCode}`} (${(res.verifyResult.durationMs / 1000).toFixed(2)}s)`
      : null,
    "",
  ].filter((x) => x !== null);

  if (res.stepLogs.length > 0) {
    lines.push("### Tool Execution Trace");
    for (const s of res.stepLogs) {
      lines.push(`- [Step ${s.step}] \`${s.tool}\` ${s.summary}`);
    }
    lines.push("");
  }

  lines.push("### Final Output");
  lines.push(res.finalAnswer);
  return lines.join("\n");
}

function workerStatusIcon(status) {
  switch (status) {
    case "done":
      return "✅";
    case "failed":
      return "❌";
    case "working":
      return "🔄";
    case "waiting":
      return "💤";
    case "stopped":
      return "⏹️";
    default:
      return "⏳";
  }
}

function formatRecipientsList(to) {
  if (Array.isArray(to)) return to.join(", ");
  if (typeof to === "string" && to.trim()) return to.trim();
  return "@all";
}

function formatVerifyOutputTail(verifyResult, maxLines = 6, maxChars = 600) {
  if (!verifyResult || typeof verifyResult !== "object") return null;
  const stderrTrimmed = typeof verifyResult.stderr === "string" ? verifyResult.stderr.trim() : "";
  const stdoutTrimmed = typeof verifyResult.stdout === "string" ? verifyResult.stdout.trim() : "";
  const stream = stderrTrimmed ? "stderr" : stdoutTrimmed ? "stdout" : null;
  if (!stream) return null;
  const raw = stream === "stderr" ? stderrTrimmed : stdoutTrimmed;
  const nonEmptyLines = raw
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+$/, ""))
    .filter((line) => line.trim().length > 0);
  if (nonEmptyLines.length === 0) return null;
  const joined = nonEmptyLines.slice(-maxLines).join("\n");
  const tail = joined.length <= maxChars ? joined : `...\n${joined.slice(-Math.max(1, maxChars - 4))}`;
  return { stream, tail };
}

function formatSwarmSnapshotMarkdown(snapshot, opts = {}) {
  if (!snapshot) {
    return "# Magpie Swarm\n\n_No active swarm snapshot._";
  }
  const workers = Array.isArray(snapshot.workers) ? snapshot.workers : [];
  const board = Array.isArray(snapshot.board) ? snapshot.board : [];
  const doneCount = workers.filter((w) => w.status === "done").length;
  const failedCount = workers.filter((w) => w.status === "failed").length;
  const activeCount = workers.filter((w) => w.status === "working" || w.status === "waiting").length;
  const wallSec = ((Number(snapshot.wallTimeMs) || 0) / 1000).toFixed(2);
  const swarmCostUsd =
    typeof snapshot.estimatedCostUsd === "number" && Number.isFinite(snapshot.estimatedCostUsd)
      ? snapshot.estimatedCostUsd
      : typeof snapshot.usage?.estimatedCostUsd === "number" && Number.isFinite(snapshot.usage.estimatedCostUsd)
        ? snapshot.usage.estimatedCostUsd
        : null;
  const swarmBudgetCap =
    typeof snapshot.maxBudgetUsd === "number" && Number.isFinite(snapshot.maxBudgetUsd) ? snapshot.maxBudgetUsd : null;
  const spendSummaryStr =
    swarmBudgetCap !== null
      ? ` | **Budget**: ${swarmCostUsd !== null ? formatUsd(swarmCostUsd) : "N/A"} / ${formatUsd(swarmBudgetCap)}`
      : swarmCostUsd !== null
        ? ` | **Spend**: ${formatUsd(swarmCostUsd)}`
        : "";

  const lines = [
    `# Magpie Swarm: ${snapshot.title || "Untitled Swarm"} (\`${snapshot.swarmId}\`)`,
    `- **Status**: \`${snapshot.status}\` | **Workers**: ${doneCount}/${workers.length} done${failedCount ? `, ${failedCount} failed` : ""}${activeCount ? `, ${activeCount} active` : ""} | **Wall Time**: ${wallSec}s${spendSummaryStr} | **Board**: ${board.length} message(s)`,
    snapshot.workspaceRoot ? `- **Workspace**: \`${snapshot.workspaceRoot}\`` : null,
  ].filter(Boolean);

  if (snapshot.budgetExceeded) {
    lines.push(
      `> ⚠️ **Budget cap reached**: ${snapshot.budgetStopReason || "Swarm stopped after reaching its USD budget cap."}`,
    );
  }
  if (snapshot.budgetWarning) {
    lines.push(`> ⚠️ ${snapshot.budgetWarning}`);
  }

  if (opts.headerNote) {
    lines.push(`> ${opts.headerNote}`);
  }
  if (opts.timedOutWaiting) {
    lines.push(
      `> ⏱️ Wait timeout reached while swarm is still running in the background. Use \`magpie_swarm_control\` (\`action: "status"\`, \`swarmId: "${snapshot.swarmId}"\`) or \`open_magpie_swarm\` to monitor.`,
    );
  }
  if (snapshot.overlappingFiles?.length > 0) {
    lines.push(
      `> ⚠️ **Overlapping file edits detected**: ${snapshot.overlappingFiles
        .map((o) => `\`${o.file}\` (${(o.workers || []).join(", ")})`)
        .join("; ")}`,
    );
  }
  if (snapshot.worktreeMergeSummary) {
    const m = snapshot.worktreeMergeSummary;
    const conflicts = Array.isArray(m.conflicts) ? m.conflicts.length : 0;
    const skipped = Array.isArray(m.skippedWorkers) ? m.skippedWorkers.length : 0;
    const statusLabel = m.ok ? "✅ Clean Merge" : conflicts > 0 ? "⚠️ Merge Conflicts" : "⚠️ Merge Skipped";
    const applied = Array.isArray(m.filesApplied) ? m.filesApplied.length : 0;
    lines.push(
      `- **Worktree Merge**: ${statusLabel} (${applied} file(s) applied${conflicts ? `, ${conflicts} conflict(s)` : ""}${skipped ? `, ${skipped} worker(s) skipped` : ""})`,
    );
  }
  if (
    Array.isArray(snapshot.worktreeCleanupErrors) &&
    snapshot.worktreeCleanupErrors.length > 0 &&
    !snapshot.worktreesCleanedUp
  ) {
    const remaining = workers.filter((w) => w?.worktreePath).map((w) => `\`@${w.name}\`: \`${w.worktreePath}\``);
    lines.push(
      `> ⚠️ **Worktree cleanup incomplete**: ${snapshot.worktreeCleanupErrors.join("; ")}${
        remaining.length > 0 ? ` | Remaining: ${remaining.join(", ")}` : ""
      }`,
    );
  }
  lines.push("");

  const sortedWorkers = [...workers].sort((a, b) => (a.phase ?? 0) - (b.phase ?? 0));
  for (const w of sortedWorkers) {
    const icon = workerStatusIcon(w.status);
    const phaseLabel = `Phase ${w.phase ?? 0}`;
    const roleLabel = w.role || "author";
    const tokens = w.tokens || { prompt: 0, completion: 0 };
    const workerCostUsd =
      typeof tokens.estimatedCostUsd === "number" && Number.isFinite(tokens.estimatedCostUsd)
        ? tokens.estimatedCostUsd
        : null;
    const workerBudgetCap =
      typeof w.maxBudgetUsd === "number" && Number.isFinite(w.maxBudgetUsd) ? w.maxBudgetUsd : null;
    let costBadge = "";
    if (workerCostUsd !== null && workerBudgetCap !== null) {
      costBadge = ` | ${formatUsd(workerCostUsd)} / ${formatUsd(workerBudgetCap)} cap`;
    } else if (workerCostUsd !== null) {
      costBadge = ` | ${formatUsd(workerCostUsd)}`;
    } else if (workerBudgetCap !== null) {
      costBadge = ` | cap ${formatUsd(workerBudgetCap)}`;
    }
    if (w.exhaustedBudget) {
      costBadge += " (budget reached)";
    }
    const verifyBadge = w.verifyResult
      ? ` | verify: ${
          w.verifyResult.exitCode === 0
            ? "✅ PASS"
            : `❌ EXIT ${w.verifyResult.exitCode}${w.verifyResult.timedOut ? " (TIMEOUT)" : ""}`
        }`
      : "";
    const wtBadge = w.isolatedWorktree ? " | worktree" : "";
    const depsStr =
      Array.isArray(w.dependsOn) && w.dependsOn.length > 0
        ? ` | deps: ${w.dependsOn.map((d) => `\`${d}\``).join(", ")}`
        : "";

    lines.push(`## ${icon} [${phaseLabel}] \`${w.name}\` (${roleLabel}) — \`${w.model || "default"}\` [${w.status}]`);
    lines.push(
      `- ${w.stepsExecuted ?? 0} tool call(s) | ${w.wakeups ?? 0} wakeup(s) | ${tokens.prompt ?? 0}in/${tokens.completion ?? 0}out${costBadge}${verifyBadge}${wtBadge}${depsStr}`,
    );
    if (Array.isArray(w.filesModified) && w.filesModified.length > 0) {
      lines.push(`- **Modified**: ${w.filesModified.map((f) => `\`${f}\``).join(", ")}`);
    }
    if (w.error) {
      lines.push(`- **Error**: ${truncateText(String(w.error), 1000)}`);
    }
    if (w.verifyResult && w.verifyResult.exitCode !== 0) {
      const verifyTail = formatVerifyOutputTail(w.verifyResult);
      if (verifyTail) {
        const fence = verifyTail.tail.includes("```") ? "````" : "```";
        lines.push(`- **Verify ${verifyTail.stream}**:`);
        lines.push(`${fence}text`);
        lines.push(verifyTail.tail);
        lines.push(fence);
      }
    }
    if (w.lastSummary) {
      lines.push("");
      lines.push(truncateText(String(w.lastSummary), 2500));
    }
    lines.push("");
  }

  if (board.length > 0) {
    const recent = board.slice(-12);
    const skipped = board.length - recent.length;
    lines.push(
      `### Message Board Highlights (${recent.length}/${board.length} message(s)${skipped > 0 ? `, showing latest ${recent.length}` : ""})`,
    );
    for (const m of recent) {
      const snippet = truncateText(
        String(m.text || "")
          .replace(/\s+/g, " ")
          .trim(),
        240,
      );
      lines.push(`- \`#${m.seq}\` [${m.kind || "message"}] **${m.from}** → ${formatRecipientsList(m.to)}: ${snippet}`);
    }
    lines.push("");
  }

  return lines.join("\n").trim();
}

function formatSwarmBoardMarkdown(snapshot, sinceSeq = 0) {
  const board = Array.isArray(snapshot.board) ? snapshot.board : [];
  const filtered = board.filter((m) => Number(m.seq) > sinceSeq);
  const lines = [
    `# Magpie Swarm Board: ${snapshot.title || snapshot.swarmId} (\`${snapshot.swarmId}\`)`,
    `- **Status**: \`${snapshot.status}\` | **Showing**: ${filtered.length} message(s) after \`#${sinceSeq}\` (total ${board.length})`,
    "",
  ];
  if (filtered.length === 0) {
    lines.push("_No new board messages._");
    return lines.join("\n");
  }
  for (const m of filtered) {
    lines.push(
      `### \`#${m.seq}\` [${m.kind || "message"}] **${m.from}** → ${formatRecipientsList(m.to)} (${m.timestamp || ""})`,
    );
    lines.push(truncateText(String(m.text || ""), 2000));
    lines.push("");
  }
  return lines.join("\n").trim();
}

function formatSwarmListMarkdown(swarms) {
  const lines = [`# Magpie Swarms (${swarms.length})`, ""];
  if (swarms.length === 0) {
    lines.push(
      "_No Magpie swarms recorded yet. Start one with `magpie_swarm` or open the Swarm Board with `open_magpie_swarm`._",
    );
    return lines.join("\n");
  }
  lines.push("| Swarm ID | Title | Status | Workers | Board | Updated |");
  lines.push("| :--- | :--- | :--- | :--- | :--- | :--- |");
  for (const s of swarms.slice(0, MAX_SWARM_LIST_ITEMS)) {
    lines.push(
      `| \`${s.swarmId}\` | ${s.title || "Untitled"} | \`${s.status}\` | ${s.doneCount ?? 0}/${s.workerCount ?? 0} | ${s.boardCount ?? 0} | ${s.updatedAt || s.createdAt || ""} |`,
    );
  }
  return lines.join("\n");
}

function formatWorktreeMergeMarkdown(snapshot, mergeResult) {
  const ok = Boolean(mergeResult?.ok);
  const mergedWorkers = Array.isArray(mergeResult?.mergedWorkers) ? mergeResult.mergedWorkers : [];
  const filesApplied = Array.isArray(mergeResult?.filesApplied) ? mergeResult.filesApplied : [];
  const conflicts = Array.isArray(mergeResult?.conflicts) ? mergeResult.conflicts : [];
  const skippedWorkers = Array.isArray(mergeResult?.skippedWorkers) ? mergeResult.skippedWorkers : [];
  const reason = typeof mergeResult?.reason === "string" && mergeResult.reason.trim() ? mergeResult.reason.trim() : "";
  const resultLabel = ok
    ? "✅ Clean merge succeeded"
    : mergeResult?.partialMergeBlocked
      ? "⚠️ Partial merge blocked (retryable workers remain)"
      : conflicts.length > 0
        ? "⚠️ Merge blocked by conflicts"
        : "⚠️ Merge skipped (no eligible completed workers)";
  const formatSkippedWorker = (w) => {
    if (typeof w === "string") return `\`${w}\``;
    const name = w?.name || "unknown";
    const status = w?.status ? ` (${w.status})` : "";
    return `\`${name}\`${status}`;
  };
  const lines = [
    `# Magpie Swarm Worktree Merge (\`${snapshot?.swarmId || "unknown"}\`)`,
    `- **Result**: ${resultLabel}`,
    reason ? `- **Reason**: ${reason}` : null,
    mergedWorkers.length > 0 ? `- **Merged Workers**: ${mergedWorkers.map((w) => `\`${w}\``).join(", ")}` : null,
    skippedWorkers.length > 0
      ? `- **Skipped Workers (${skippedWorkers.length})**: ${skippedWorkers.map(formatSkippedWorker).join(", ")}`
      : null,
    filesApplied.length > 0
      ? `- **Files Applied (${filesApplied.length})**: ${filesApplied.map((f) => `\`${f}\``).join(", ")}`
      : "- **Files Applied**: 0",
  ].filter(Boolean);

  if (conflicts.length > 0) {
    lines.push("", "### Conflicts");
    for (const c of conflicts) {
      if (typeof c === "string") {
        lines.push(`- ${c}`);
      } else {
        lines.push(
          `- \`${c.file || c.path || "unknown"}\`: ${c.reason || (Array.isArray(c.workers) ? `edited by ${c.workers.join(", ")}` : JSON.stringify(c))}`,
        );
      }
    }
  }
  return lines.join("\n");
}

function formatWorktreeDiffMarkdown(snapshot, diffPreview) {
  const workers = Array.isArray(diffPreview?.workers) ? diffPreview.workers : [];
  const conflicts = Array.isArray(diffPreview?.conflicts) ? diffPreview.conflicts : [];
  const lines = [
    `# Magpie Swarm Worktree Diff Preview (\`${snapshot?.swarmId || "unknown"}\`)`,
    `- **Preflight**: ${diffPreview?.ok ? "✅ Clean (no conflicts)" : `⚠️ ${conflicts.length} conflict(s) detected`}`,
    `- **Workers**: ${workers.length} | **Files**: ${diffPreview?.totalFiles || 0}${diffPreview?.truncated ? " (truncated)" : ""}`,
  ];
  if (diffPreview?.file) {
    lines.push(`- **File Filter**: \`${diffPreview.file}\``);
  }
  if (conflicts.length > 0) {
    lines.push("", "### Preflight Conflicts");
    for (const c of conflicts) {
      const involved =
        Array.isArray(c.workers) && c.workers.length ? ` (${c.workers.map((n) => `@${n}`).join(", ")})` : "";
      const missing =
        Array.isArray(c.missingDependencies) && c.missingDependencies.length
          ? ` — missing: ${c.missingDependencies.map((d) => `@${d}`).join(", ")}`
          : "";
      lines.push(`- \`${c.file || "*"}\`: ${c.reason || "conflict"}${involved}${missing}`);
    }
  }
  if (workers.length === 0) {
    lines.push("", "_No preserved isolated worktrees found._");
    return lines.join("\n");
  }
  for (const w of workers) {
    lines.push("", `## @${w.name} (${w.status || "unknown"}) — ${w.files?.length || 0} file(s)`);
    if (w.diffStat) {
      lines.push("```text", w.diffStat, "```");
    }
    for (const f of w.files || []) {
      const tag = f.binary ? " [binary]" : f.omitted ? " [omitted]" : f.truncated ? " [truncated]" : "";
      lines.push(`- \`${f.path}\` (${f.status})${tag}`);
      if (typeof f.patch === "string" && f.patch) {
        lines.push("```diff", f.patch, "```");
      }
    }
  }
  return lines.join("\n");
}

function formatWorktreeDiscardMarkdown(snapshot, discardResult) {
  const ok = Boolean(discardResult?.ok);
  const discarded = Array.isArray(discardResult?.discardedWorkers) ? discardResult.discardedWorkers : [];
  const remaining = Array.isArray(discardResult?.remainingWorkers) ? discardResult.remainingWorkers : [];
  const errors = Array.isArray(discardResult?.errors) ? discardResult.errors : [];
  const lines = [
    `# Magpie Swarm Worktree Discard (\`${snapshot?.swarmId || "unknown"}\`)`,
    `- **Result**: ${ok ? "✅ Discarded cleanly" : "⚠️ Discard incomplete"}`,
    discarded.length > 0
      ? `- **Discarded Workers**: ${discarded.map((w) => `\`@${w}\``).join(", ")}`
      : "- **Discarded Workers**: none",
    remaining.length > 0
      ? `- **Remaining Preserved Worktrees**: ${remaining.map((w) => `\`@${w}\``).join(", ")}`
      : "- **Remaining Preserved Worktrees**: 0",
  ];
  if (errors.length > 0) {
    lines.push("", "### Errors");
    for (const err of errors) {
      lines.push(`- ${err}`);
    }
  }
  return lines.join("\n");
}

async function runDoctorCheck(cfg, { cliMode: _cliMode = false } = {}) {
  const started = Date.now();
  try {
    const { allowedModels, blockedModels } = await fetchMagpieModels({
      config: cfg,
      forceRefresh: true,
    });
    const latency = Date.now() - started;
    const byOwner = {};
    for (const m of allowedModels) {
      const k = m.owned_by || "unknown";
      byOwner[k] = (byOwner[k] || 0) + 1;
    }
    const providerSummary = Object.entries(byOwner)
      .map(([k, n]) => `\`${k}\` (${n})`)
      .join(", ");

    const text = [
      "# Magpie Gateway Bridge — Health & Compliance Check",
      `- **Connection**: ✅ Online (\`${cfg.baseUrl}\`, live ping ${latency}ms, Keep-Alive + TCP_NODELAY + SSE active)`,
      `- **API Key**: \`${maskSecret(cfg.apiKey)}\``,
      `- **Default Model**: \`${cfg.defaultModel}\` (reasoningEffort=\`${cfg.defaultReasoningEffort || "model-default"}\`, serviceTier=\`standard 1x\`)`,
      `- **External Models Ready**: **${allowedModels.length}** across ${providerSummary || "0 providers"}`,
      `- **ToS Protection**: ✅ Active — blocks \`${cfg.tosBlockedProviders.join(", ")}\` (${blockedModels.length} upstream model(s) filtered)`,
      `- **Config Path**: \`${cfg.configPath}\``,
    ].join("\n");

    return {
      text,
      structuredContent: {
        ok: true,
        online: true,
        baseUrl: cfg.baseUrl,
        latencyMs: latency,
        apiKeyMasked: maskSecret(cfg.apiKey),
        defaultModel: cfg.defaultModel,
        defaultReasoningEffort: cfg.defaultReasoningEffort || null,
        serviceTier: "standard",
        externalModelCount: allowedModels.length,
        blockedModelCount: blockedModels.length,
        providers: byOwner,
        tosBlockedProviders: cfg.tosBlockedProviders,
        configPath: cfg.configPath,
      },
    };
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    const recovery = `Verify that your Magpie gateway is running at \`${cfg.baseUrl}\`, or update settings via \`node scripts/mcp-server.mjs --cli config --url <url> --key <key>\` or set \`MAGPIE_BASE_URL\` / \`MAGPIE_API_KEY\`.`;
    const text = [
      "# Magpie Gateway Bridge — Health Check Failed",
      `- **Gateway URL**: \`${cfg.baseUrl}\``,
      `- **API Key**: \`${maskSecret(cfg.apiKey)}\``,
      `- **Error**: ${errorMessage}`,
      "",
      recovery,
    ].join("\n");

    return {
      text,
      structuredContent: {
        ok: false,
        online: false,
        baseUrl: cfg.baseUrl,
        apiKeyMasked: maskSecret(cfg.apiKey),
        error: errorMessage,
        recovery,
        configPath: cfg.configPath,
      },
    };
  }
}

const SWARM_UI_META = {
  ui: {
    resourceUri: UI_RESOURCE_URI,
  },
};

const OPEN_SWARM_META = {
  ui: {
    resourceUri: UI_RESOURCE_URI,
  },
  "com.google.antigravity/ui": {
    entrypoints: [
      { type: "aux_pane", title: "Magpie 蜂群看板" },
      { type: "global", title: "Magpie 蜂群看板" },
    ],
  },
};

const APP_ONLY_META = {
  ui: {
    visibility: ["app"],
  },
};

const TOOL_DEFINITIONS = [
  {
    name: "magpie_swarm",
    title: "Magpie Swarm",
    description:
      "Orchestrate 1 to 8 autonomous Magpie external model workers in DAG phases (dependsOn) with roles ('author', 'verifier', 'researcher'), persistent inter-worker @mention message board, optional git worktree isolation (isolatedWorktree + autoMergeWorktrees), background execution, verifyCommand self-healing, and an interactive Swarm Board MCP App UI.",
    _meta: SWARM_UI_META,
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short human-readable title for this swarm run." },
        workers: {
          type: "array",
          items: {
            type: "object",
            properties: {
              name: { type: "string", description: "Unique worker name, e.g. 'author', 'verifier', 'api-dev'." },
              task: { type: "string", description: "Clear task instructions, file ownership, and done criteria." },
              role: {
                type: "string",
                enum: ["author", "verifier", "researcher"],
                description: "Worker role (default 'author').",
              },
              model: { type: "string", description: "Optional per-worker Magpie model ID or alias." },
              dependsOn: {
                type: "array",
                items: { type: "string" },
                description: "Upstream worker names that must finish before this worker starts.",
              },
              workspaceRoot: { type: "string", description: "Optional per-worker workspace directory override." },
              seedFiles: {
                type: "array",
                items: { type: "string" },
                description: "Known files/slices pre-loaded into Turn 0.",
              },
              allowWrite: { type: "boolean" },
              allowShell: { type: "boolean" },
              allowedCommands: {
                type: "array",
                items: { type: "string" },
                description: "Optional per-worker shell command prefix allowlist.",
              },
              deniedCommands: {
                type: "array",
                items: { type: "string" },
                description: "Optional per-worker shell command prefix denylist (longest-prefix precedence).",
              },
              isolatedWorktree: {
                type: "boolean",
                description: "Run this worker in its own isolated git worktree branch.",
              },
              verifyCommand: {
                type: "string",
                description: "Command run automatically on finish_task / edits to verify & self-heal.",
              },
              maxSteps: { type: "integer", description: "Max tool rounds per turn/wakeup (1-50, default 16)." },
              maxWakeups: { type: "integer", description: "Max inter-worker @mention wakeups (default 6)." },
              maxBudgetUsd: {
                type: "number",
                exclusiveMinimum: 0,
                description: "Optional per-worker hard USD spend cap (positive number).",
              },
              endpoint: { type: "string", enum: ["auto", "chat", "responses", "messages"] },
              inheritWorkspaceRules: {
                type: "boolean",
                description: "Inherit workspace AGENTS.md / GEMINI.md / .agents/rules (default true).",
              },
              reasoningEffort: { type: "string", enum: ["default", "low", "medium", "high", "xhigh", "max", "ultra"] },
              serviceTier: { type: "string", enum: ["default", "priority", "ultrafast"] },
              system: { type: "string" },
            },
            required: ["name", "task"],
          },
          description: "1-8 named workers orchestrated in DAG phases directly on Magpie models.",
        },
        model: { type: "string", description: "Default Magpie model ID/alias for all workers." },
        endpoint: {
          type: "string",
          enum: ["auto", "chat", "responses", "messages"],
          description: "Wire protocol ('auto' uses native /v1/responses for Codex and /v1/messages for Claude).",
        },
        workspaceRoot: { type: "string", description: "Shared workspace directory root." },
        allowWrite: {
          type: "boolean",
          description: "Enable apply_edits/edit_file/write_file for workers (default false).",
        },
        allowShell: {
          type: "boolean",
          description: "Enable workspace-confined run_command for workers (default false).",
        },
        allowedCommands: {
          type: "array",
          items: { type: "string" },
          description: "Optional shell command prefix allowlist for scoped run_command execution.",
        },
        deniedCommands: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional shell command prefix denylist (longest-prefix precedence; overrides built-in high-risk defaults).",
        },
        isolatedWorktree: {
          type: "boolean",
          description: "Give writable workers isolated git worktrees (default false).",
        },
        autoMergeWorktrees: {
          type: "boolean",
          description: "Automatically merge non-conflicting worker worktrees on completion (default false).",
        },
        verifyCommand: { type: "string", description: "Optional shared verification command." },
        maxSteps: { type: "integer", description: "Per-worker max tool rounds (1-50, default 16)." },
        maxBudgetUsd: {
          type: "number",
          exclusiveMinimum: 0,
          description:
            "Optional swarm-wide hard USD spend cap (positive number). Parallel in-flight worker calls may overshoot by at most one active request per concurrent worker because usage settles per API response.",
        },
        maxBoardMessages: { type: "integer", description: "Max board messages before throttling (default 80)." },
        concurrency: { type: "integer", description: "Max parallel workers (1-8, default workers.length)." },
        background: {
          type: "boolean",
          description: "Launch asynchronously and return immediately with swarmId + initial snapshot (default false).",
        },
        waitTimeoutSec: { type: "integer", description: "Max seconds to wait when background=false (default 480)." },
        inheritWorkspaceRules: {
          type: "boolean",
          description: "Inherit workspace AGENTS.md / GEMINI.md / .agents/rules (default true).",
        },
        reasoningEffort: { type: "string", enum: ["default", "low", "medium", "high", "xhigh", "max", "ultra"] },
        serviceTier: { type: "string", enum: ["default", "priority", "ultrafast"] },
        system: { type: "string" },
      },
      required: ["workers"],
    },
  },
  {
    name: "magpie_swarm_control",
    title: "Magpie Swarm Control",
    description:
      "Inspect status, read the message board, send @mention messages to wake workers, retry failed workers, list persistent swarms, stop a running swarm, preview isolated worktree diffs, selectively merge completed worktrees, or discard preserved worktrees.",
    _meta: SWARM_UI_META,
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["status", "board", "send", "retry", "list", "stop", "merge", "diff", "discard"],
          description: "Control action to execute.",
        },
        swarmId: { type: "string", description: "Target swarm ID (defaults to the most recent swarm if omitted)." },
        to: {
          type: "string",
          description: "Target recipient(s) for action='send', e.g. '@all', '@author', or '@a,@b' (default '@all').",
        },
        kind: {
          type: "string",
          enum: ["message", "handoff", "review", "fix_request", "system"],
          description: "Board message kind for action='send' (default 'message').",
        },
        text: {
          type: "string",
          description: "Message text for action='send', or optional board note for action='retry'.",
        },
        workers: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional list of worker names to filter for action='retry', action='diff', action='merge', or action='discard'.",
        },
        file: {
          type: "string",
          description:
            "Optional relative file path filter for action='diff' to load a single file's bounded unified diff.",
        },
        maxBytes: {
          type: "integer",
          description: "Optional maximum diff byte budget for action='diff' (clamped between 1024 and 131072).",
        },
        cleanupWorktrees: {
          type: "boolean",
          description:
            "Whether to delete temporary isolated git worktrees for action='stop' (defaults to true when omitted; pass false to preserve unmerged worktrees).",
        },
        allowPartialFinalize: {
          type: "boolean",
          description:
            "For action='merge' on a failed swarm with retryable incomplete/failed workers: set true to explicitly merge completed worktrees and permanently disable retries.",
        },
        sinceSeq: { type: "integer", description: "Return board messages with seq > sinceSeq for action='board'." },
      },
      required: ["action"],
    },
  },
  {
    name: "open_magpie_swarm",
    title: "Magpie 蜂群看板",
    description:
      "Open the interactive Magpie Swarm Board UI (DAG phases, worker status, live @mention message board, worktree merge, and quick launcher). All arguments are optional.",
    _meta: OPEN_SWARM_META,
    inputSchema: {
      type: "object",
      properties: {
        swarmId: { type: "string", description: "Optional swarm ID to focus when opening the Swarm Board." },
      },
    },
  },
  {
    name: "magpie_agent_task",
    description:
      "Run a persistent, resumable autonomous multi-step coding/research agent DIRECTLY on a Magpie external model with native /v1/responses & /v1/messages protocols, workspace rules & glob-rule inheritance, ripgrep search, outline_files, git_diff, view_image, instant post-edit syntax checks, and verifyCommand self-healing.",
    inputSchema: {
      type: "object",
      properties: {
        task: {
          type: "string",
          description: "Clear task instructions and completion criteria (or follow-up prompt when resuming).",
        },
        agentId: { type: "string", description: "Optional custom ID for saving this persistent subagent session." },
        resumeAgentId: {
          type: "string",
          description: "Resume a previously saved subagent session by agentId with warm message/tool/rule context.",
        },
        model: { type: "string", description: "Tool-capable Magpie model ID or alias." },
        endpoint: {
          type: "string",
          enum: ["auto", "chat", "responses", "messages"],
          description:
            "Wire protocol ('auto' selects native /v1/responses for Codex, /v1/messages for Claude, or /v1/chat/completions).",
        },
        workspaceRoot: { type: "string", description: "Workspace root confining all file/shell operations." },
        seedFiles: {
          type: "array",
          items: { type: "string" },
          description: "Known files/slices pre-loaded into the prompt.",
        },
        allowWrite: { type: "boolean", description: "Allow apply_edits/edit_file/write_file inside workspaceRoot." },
        allowShell: { type: "boolean", description: "Allow workspace-confined run_command for tests/builds." },
        allowedCommands: {
          type: "array",
          items: { type: "string" },
          description: "Optional shell command prefix allowlist for scoped run_command execution.",
        },
        deniedCommands: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional shell command prefix denylist (longest-prefix precedence; overrides built-in high-risk defaults).",
        },
        verifyCommand: {
          type: "string",
          description: "Optional command run automatically after edits to verify & self-heal.",
        },
        maxSteps: { type: "integer", description: "Max tool-calling rounds (1-50, default 16)." },
        maxBudgetUsd: {
          type: "number",
          exclusiveMinimum: 0,
          description: "Optional hard USD spend cap (positive number). Halts before the next step once reached.",
        },
        inheritWorkspaceRules: {
          type: "boolean",
          description: "Automatically inherit workspace AGENTS.md, GEMINI.md, and .agents/rules (default true).",
        },
        reasoningEffort: { type: "string", enum: ["default", "low", "medium", "high", "xhigh", "max", "ultra"] },
        serviceTier: { type: "string", enum: ["default", "priority", "ultrafast"] },
        system: { type: "string" },
      },
      required: ["task"],
    },
  },
  {
    name: "magpie_list_models",
    description:
      "List external LLM provider models on the local Magpie gateway (0ms SWR cache). Automatically excludes AGY upstream logins.",
    inputSchema: {
      type: "object",
      properties: {
        provider: { type: "string" },
        search: { type: "string" },
        onlyReasoning: { type: "boolean" },
        refresh: { type: "boolean" },
      },
    },
  },
  {
    name: "magpie_ask",
    description:
      "Call any external provider model on Magpie over pooled keep-alive SSE. Preserves native model default effort and 1x standard tier unless explicitly overridden.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string" },
        model: { type: "string" },
        system: { type: "string" },
        files: { type: "array", items: { type: "string" } },
        cwd: { type: "string" },
        reasoningEffort: {
          type: "string",
          enum: ["default", "low", "medium", "high", "xhigh", "max", "ultra", "none"],
        },
        serviceTier: { type: "string", enum: ["default", "priority", "ultrafast"] },
        endpoint: { type: "string", enum: ["auto", "chat", "responses", "messages"] },
        sessionId: { type: "string" },
        saveToFile: { type: "string" },
        includeReasoning: { type: "boolean" },
        maxTokens: { type: "integer" },
        temperature: { type: "number" },
        responseFormat: { type: "string", enum: ["text", "json"] },
      },
      required: ["prompt"],
    },
  },
  {
    name: "magpie_batch",
    description:
      "Execute 2 to 12 independent Magpie prompts/file-reviews concurrently in ONE tool call while preserving native model defaults.",
    inputSchema: {
      type: "object",
      properties: {
        tasks: {
          type: "array",
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              prompt: { type: "string" },
              model: { type: "string" },
              files: { type: "array", items: { type: "string" } },
              reasoningEffort: {
                type: "string",
                enum: ["default", "low", "medium", "high", "xhigh", "max", "ultra", "none"],
              },
              serviceTier: { type: "string", enum: ["default", "priority", "ultrafast"] },
              saveToFile: { type: "string" },
            },
            required: ["prompt"],
          },
        },
        defaultModel: { type: "string" },
        system: { type: "string" },
        cwd: { type: "string" },
        reasoningEffort: {
          type: "string",
          enum: ["default", "low", "medium", "high", "xhigh", "max", "ultra", "none"],
        },
        serviceTier: { type: "string", enum: ["default", "priority", "ultrafast"] },
        concurrency: { type: "integer" },
        maxTokens: { type: "integer" },
      },
      required: ["tasks"],
    },
  },
  {
    name: "magpie_council",
    description: "Query 2 to 6 external Magpie models concurrently with shared zero-copy disk context preloading.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string" },
        models: { type: "array", items: { type: "string" } },
        system: { type: "string" },
        files: { type: "array", items: { type: "string" } },
        cwd: { type: "string" },
        reasoningEffort: {
          type: "string",
          enum: ["default", "low", "medium", "high", "xhigh", "max", "ultra", "none"],
        },
        serviceTier: { type: "string", enum: ["default", "priority", "ultrafast"] },
        maxTokens: { type: "integer" },
      },
      required: ["prompt"],
    },
  },
  {
    name: "magpie_config",
    description:
      "Check Magpie gateway health ('doctor'), inspect or update non-connection preferences (defaultModel, defaultReasoningEffort, timeoutMs, aliases), or manage multi-turn sessions and saved subagents. Gateway baseUrl/apiKey must be configured via CLI (--cli config) or MAGPIE_BASE_URL / MAGPIE_API_KEY.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["doctor", "status", "update", "list_sessions", "clear_session", "list_agents", "clear_agent"],
        },
        defaultModel: { type: "string" },
        defaultReasoningEffort: { type: "string", enum: ["default", "low", "medium", "high", "xhigh", "max", "ultra"] },
        timeoutMs: { type: "integer" },
        aliases: { type: "object", additionalProperties: { type: "string" } },
        sessionId: { type: "string" },
        agentId: { type: "string", description: "Saved subagent ID (or 'all') when action='clear_agent'." },
      },
    },
  },
  // App-only UI tools (hidden from model, callable by the MCP App iframe)
  {
    name: "magpie_ui_list_swarms",
    description: "App-only: list Magpie swarms and current gateway model summary for the Swarm UI.",
    _meta: APP_ONLY_META,
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "magpie_ui_get_swarm",
    description:
      "App-only: fetch the latest SwarmSnapshot for a given swarmId, with optional revision/board-sequence delta polling.",
    _meta: APP_ONLY_META,
    inputSchema: {
      type: "object",
      properties: {
        swarmId: { type: "string" },
        sinceRevision: {
          type: "integer",
          description: "Optional last-seen swarm revision for unchanged/delta polling.",
        },
        sinceSeq: {
          type: "integer",
          description: "Optional highest board message seq already held by the client.",
        },
      },
      required: ["swarmId"],
    },
  },
  {
    name: "magpie_ui_post_message",
    description: "App-only: post a message/@mention to a Magpie swarm board from the Swarm UI.",
    _meta: APP_ONLY_META,
    inputSchema: {
      type: "object",
      properties: {
        swarmId: { type: "string" },
        to: { description: "Target recipient(s): '@all', '@worker', or array of recipients." },
        text: { type: "string" },
        kind: { type: "string", enum: ["message", "handoff", "review", "fix_request", "system"] },
      },
      required: ["swarmId", "text"],
    },
  },
  {
    name: "magpie_ui_stop_swarm",
    description: "App-only: stop a running Magpie swarm or clean up preserved worktrees from the Swarm UI.",
    _meta: APP_ONLY_META,
    inputSchema: {
      type: "object",
      properties: {
        swarmId: { type: "string" },
        cleanupWorktrees: {
          type: "boolean",
          description:
            "Whether to delete temporary isolated git worktrees when stopping (defaults to true when omitted; pass false to preserve unmerged worktrees).",
        },
      },
      required: ["swarmId"],
    },
  },
  {
    name: "magpie_ui_retry_swarm",
    description: "App-only: retry failed workers in a live failed Magpie swarm from the Swarm UI.",
    _meta: APP_ONLY_META,
    inputSchema: {
      type: "object",
      properties: {
        swarmId: { type: "string" },
        workers: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of failed worker names to retry (defaults to all failed workers).",
        },
        text: {
          type: "string",
          description: "Optional board note to attach when retrying failed workers.",
        },
      },
      required: ["swarmId"],
    },
  },
  {
    name: "magpie_ui_merge_worktrees",
    description:
      "App-only: merge selected (or all) completed isolated git worktrees into workspaceRoot from the Swarm UI.",
    _meta: APP_ONLY_META,
    inputSchema: {
      type: "object",
      properties: {
        swarmId: { type: "string" },
        workers: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of completed worker names to merge selectively.",
        },
        allowPartialFinalize: {
          type: "boolean",
          description:
            "Set true to explicitly merge completed worktrees on a failed swarm with retryable incomplete/failed workers and permanently disable retries.",
        },
      },
      required: ["swarmId"],
    },
  },
  {
    name: "magpie_ui_preview_worktree_diff",
    description: "App-only: read-only preview of preserved isolated worktree diffs, diffStat, and preflight conflicts.",
    _meta: APP_ONLY_META,
    inputSchema: {
      type: "object",
      properties: {
        swarmId: { type: "string" },
        workers: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of worker names to preview.",
        },
        file: {
          type: "string",
          description: "Optional relative file path to load its bounded unified diff.",
        },
        maxBytes: {
          type: "integer",
          description: "Optional maximum byte budget for returned unified diffs.",
        },
        preflightOnly: {
          type: "boolean",
          description:
            "Optional. When true, run conflict and DAG dependency preflight over requested workers without computing file patches.",
        },
      },
      required: ["swarmId"],
    },
  },
  {
    name: "magpie_ui_discard_worktrees",
    description: "App-only: discard selected (or all remaining) preserved isolated worktrees from the Swarm UI.",
    _meta: APP_ONLY_META,
    inputSchema: {
      type: "object",
      properties: {
        swarmId: { type: "string" },
        workers: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of worker names whose preserved worktrees should be discarded.",
        },
      },
      required: ["swarmId"],
    },
  },
  {
    name: "magpie_ui_start_swarm",
    description: "App-only: start a new background Magpie swarm from the Swarm UI Quick Launch form.",
    _meta: APP_ONLY_META,
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        model: { type: "string" },
        workspaceRoot: { type: "string" },
        allowWrite: { type: "boolean" },
        allowShell: { type: "boolean" },
        allowedCommands: { type: "array", items: { type: "string" } },
        deniedCommands: { type: "array", items: { type: "string" } },
        isolatedWorktree: { type: "boolean" },
        autoMergeWorktrees: { type: "boolean" },
        verifyCommand: { type: "string" },
        maxSteps: { type: "integer" },
        maxBudgetUsd: { type: "number", exclusiveMinimum: 0 },
        maxBoardMessages: { type: "integer" },
        concurrency: { type: "integer" },
        workers: { type: "array", items: { type: "object" } },
      },
      required: ["workers"],
    },
  },
];

function extractToolText(res) {
  if (typeof res === "string") return res;
  if (res && typeof res.text === "string") return res.text;
  if (Array.isArray(res?.content)) {
    return res.content
      .map((c) => c?.text || "")
      .filter(Boolean)
      .join("\n");
  }
  return JSON.stringify(res?.structuredContent ?? res ?? "", null, 2);
}

class MagpieMcpServer {
  constructor() {
    this.defaultWorkspaceCwd = null;
    this.useContentLength = false;
    this.nextClientReqId = 1;
    this.pendingClientRequests = new Map();
    this.buffer = Buffer.alloc(0);
    this.snapshotCache = new Map();
    this._shutdownPromise = null;
    this.stats = {
      cacheHits: 0,
      cacheMisses: 0,
      unchangedPolls: 0,
      deltaPolls: 0,
      fullFallbackPolls: 0,
      trimCalls: 0,
    };
  }

  setCachedSnapshot(cacheKey, entry) {
    if (this.snapshotCache.has(cacheKey)) {
      this.snapshotCache.delete(cacheKey);
    }
    this.snapshotCache.set(cacheKey, entry);
    if (this.snapshotCache.size > MAX_SNAPSHOT_CACHE_ENTRIES) {
      const oldestKey = this.snapshotCache.keys().next().value;
      if (oldestKey !== undefined) this.snapshotCache.delete(oldestKey);
    }
  }

  async getCachedTrimmedSnapshot(swarmId, env = process.env) {
    const liveMeta = getMagpieSwarmLiveMeta(swarmId, env);
    if (liveMeta) {
      const cacheKey = `${resolveDataDir(env)}::${liveMeta.swarmId}`;
      const cached = this.snapshotCache.get(cacheKey);
      if (cached && cached.revision === liveMeta.revision) {
        this.stats.cacheHits++;
        return cached;
      }
      this.stats.cacheMisses++;
      const snapshot = await getMagpieSwarmSnapshot(swarmId, env);
      if (!snapshot) return null;
      this.stats.trimCalls++;
      const { trimmed, boardTrimmed } = trimSnapshotForPayloadWithMeta(snapshot);
      const entry = {
        revision: Number.isInteger(snapshot.revision) ? snapshot.revision : liveMeta.revision,
        snapshot,
        trimmed,
        boardTrimmed,
      };
      this.setCachedSnapshot(cacheKey, entry);
      return entry;
    }

    const snapshot = await getMagpieSwarmSnapshot(swarmId, env);
    if (!snapshot) return null;
    this.stats.trimCalls++;
    const { trimmed, boardTrimmed } = trimSnapshotForPayloadWithMeta(snapshot);
    return {
      revision: Number.isInteger(snapshot.revision) ? snapshot.revision : null,
      snapshot,
      trimmed,
      boardTrimmed,
    };
  }

  sendRaw(obj) {
    if (this._shutdownPromise) return;
    const json = JSON.stringify(obj);
    try {
      if (this.useContentLength) {
        const byteLen = Buffer.byteLength(json, "utf8");
        process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
      } else {
        process.stdout.write(`${json}\n`);
      }
    } catch {
      // Ignore write errors during disconnect/shutdown
    }
  }

  sendResult(id, result) {
    this.sendRaw({ jsonrpc: "2.0", id, result });
  }

  sendError(id, code, message, data) {
    const error = { code, message };
    if (data !== undefined) error.data = data;
    this.sendRaw({ jsonrpc: "2.0", id, error });
  }

  requestClient(method, params = {}, timeoutMs = 3000) {
    const id = `srv_${this.nextClientReqId++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingClientRequests.delete(id);
        reject(new Error(`Client request ${method} timed out`));
      }, timeoutMs);
      timer.unref?.();
      this.pendingClientRequests.set(id, { resolve, reject, timer });
      this.sendRaw({ jsonrpc: "2.0", id, method, params });
    });
  }

  async refreshRootsFromHost() {
    try {
      const res = await this.requestClient("roots/list", {});
      const firstUri = res?.roots?.[0]?.uri;
      if (typeof firstUri === "string" && firstUri.startsWith("file://")) {
        this.defaultWorkspaceCwd = fileURLToPath(firstUri);
      }
    } catch {
      // Host may not support roots/list
    }
  }

  resolveEffectiveCwd(explicitCwd) {
    if (typeof explicitCwd === "string" && explicitCwd.trim()) {
      return path.resolve(explicitCwd.trim());
    }
    if (this.defaultWorkspaceCwd) {
      return this.defaultWorkspaceCwd;
    }
    return process.cwd();
  }

  async resolveSwarmId(explicitId) {
    if (typeof explicitId === "string" && explicitId.trim()) {
      return explicitId.trim();
    }
    const swarms = await listMagpieSwarms(process.env, { limit: 1 });
    if (swarms.length > 0 && swarms[0]?.swarmId) {
      return swarms[0].swarmId;
    }
    throw new Error("No Magpie swarms found. Launch one with magpie_swarm first.");
  }

  async readSwarmUiHtml() {
    const htmlPath = process.env.MAGPIE_SWARM_UI_HTML?.trim()
      ? path.resolve(process.env.MAGPIE_SWARM_UI_HTML.trim())
      : DEFAULT_UI_HTML_PATH;
    const html = await fsp.readFile(htmlPath, "utf8");
    const bytes = Buffer.byteLength(html, "utf8");
    if (!html.trim()) {
      throw new Error(`Swarm UI HTML at ${htmlPath} is empty.`);
    }
    if (bytes > MAX_UI_HTML_BYTES) {
      throw new Error(`Swarm UI HTML (${bytes} bytes) exceeds 10 MiB MCP App limit.`);
    }
    return html;
  }

  #requireSwarmId(explicitId) {
    const swarmId = String(explicitId || "").trim();
    if (!swarmId) throw new Error("'swarmId' is required.");
    return swarmId;
  }

  async #startSwarm(args, { background, waitTimeoutSec }) {
    const topAllowWrite = assertOptionalBoolean(args.allowWrite, "allowWrite") ?? false;
    const topAllowShell = assertOptionalBoolean(args.allowShell, "allowShell") ?? false;
    const topAllowedCommands = assertOptionalCommandList(args.allowedCommands, "allowedCommands");
    const topDeniedCommands = assertOptionalCommandList(args.deniedCommands, "deniedCommands");
    const topMaxBudgetUsd = assertOptionalMaxBudgetUsd(args.maxBudgetUsd, "maxBudgetUsd");
    const workers = normalizeWorkerDefinitions(args.workers);
    const cfg = resolveRuntimeConfig({}, process.env);
    assertVerifyCommandAllowedForSwarm(
      topAllowShell,
      topAllowedCommands,
      topDeniedCommands,
      args.verifyCommand,
      workers,
      cfg,
    );
    return startMagpieSwarm(
      {
        title: args.title,
        workers,
        model: args.model,
        endpoint: args.endpoint,
        inheritWorkspaceRules: args.inheritWorkspaceRules,
        workspaceRoot: this.resolveEffectiveCwd(args.workspaceRoot),
        allowWrite: topAllowWrite,
        allowShell: topAllowShell,
        allowedCommands: topAllowedCommands,
        deniedCommands: topDeniedCommands,
        isolatedWorktree: Boolean(args.isolatedWorktree),
        autoMergeWorktrees: Boolean(args.autoMergeWorktrees),
        verifyCommand: args.verifyCommand,
        maxSteps: args.maxSteps,
        ...(topMaxBudgetUsd !== undefined ? { maxBudgetUsd: topMaxBudgetUsd } : {}),
        maxBoardMessages: args.maxBoardMessages,
        concurrency: args.concurrency,
        background,
        ...(waitTimeoutSec !== undefined ? { waitTimeoutSec } : {}),
        reasoningEffort: args.reasoningEffort,
        serviceTier: args.serviceTier,
        system: args.system,
      },
      process.env,
    );
  }

  async #postSwarmMessage(swarmId, args, { from, missingTextError }) {
    const text = String(args.text || "").trim();
    if (!text) throw new Error(missingTextError);
    const to = normalizeRecipients(args.to);
    const kind = String(args.kind || "message").trim() || "message";
    const snapshot = await postToMagpieSwarm(swarmId, { from, to, kind, text }, process.env);
    const isFailedAllBroadcast =
      snapshot.status === "failed" && to.some((recipient) => recipient.toLowerCase() === "@all");
    const warningKind = isFailedAllBroadcast
      ? "failed_all_broadcast"
      : snapshot.status !== "running"
        ? "not_running"
        : "none";
    return { snapshot, to, kind, warningKind };
  }

  async #retrySwarm(swarmId, args) {
    const workers =
      args.workers !== undefined && args.workers !== null ? normalizeStringArrayArg(args.workers) : undefined;
    const text = typeof args.text === "string" && args.text.trim() ? args.text.trim() : undefined;
    const snapshot = await retryFailedWorkers(swarmId, { workers, text }, process.env);
    const workerMentions =
      workers && workers.length > 0 ? workers.map((w) => `@${w.replace(/^@/, "")}`).join(", ") : null;
    return { snapshot, workerMentions };
  }

  async #stopSwarm(swarmId, args) {
    const cleanupWorktrees = args.cleanupWorktrees !== undefined ? Boolean(args.cleanupWorktrees) : true;
    const snapshot = await stopMagpieSwarm(swarmId, process.env, { cleanupWorktrees });
    const cleanupErrors = Array.isArray(snapshot.worktreeCleanupErrors) ? snapshot.worktreeCleanupErrors : [];
    const remainingCount = (snapshot.workers || []).filter((w) => w?.worktreePath).length;
    const cleanupStatus = !cleanupWorktrees
      ? "preserved"
      : cleanupErrors.length > 0 || (remainingCount > 0 && !snapshot.worktreesCleanedUp)
        ? "failed"
        : "cleaned";
    return { snapshot, cleanupStatus, cleanupErrors, remainingCount };
  }

  async #mergeSwarmWorktrees(swarmId, args = {}) {
    const workers = normalizeOptionalWorkerFilterArg(args.workers);
    const allowPartialFinalize = normalizeOptionalBooleanArg(args.allowPartialFinalize, "allowPartialFinalize");
    const mergeOptions = {
      ...(workers !== undefined ? { workers } : {}),
      ...(allowPartialFinalize !== undefined ? { allowPartialFinalize } : {}),
    };
    const { snapshot, mergeResult } = await mergeMagpieSwarmWorktrees(swarmId, process.env, mergeOptions);
    return {
      text: formatWorktreeMergeMarkdown(snapshot, mergeResult),
      structuredContent: {
        swarm: trimSnapshotForPayload(snapshot),
        mergeResult,
      },
    };
  }

  async #previewSwarmWorktrees(swarmId, args = {}) {
    const workers = normalizeOptionalWorkerFilterArg(args.workers);
    const file = typeof args.file === "string" && args.file.trim() ? args.file.trim() : undefined;
    const maxBytes = Number.isFinite(Number(args.maxBytes)) ? Number(args.maxBytes) : undefined;
    const preflightOnly = Boolean(args.preflightOnly);
    const { snapshot, diffPreview } = await previewMagpieSwarmWorktrees(swarmId, process.env, {
      ...(workers !== undefined ? { workers } : {}),
      ...(file ? { file } : {}),
      ...(maxBytes !== undefined ? { maxBytes } : {}),
      ...(preflightOnly ? { preflightOnly: true } : {}),
    });
    return {
      text: formatWorktreeDiffMarkdown(snapshot, diffPreview),
      structuredContent: {
        swarm: trimSnapshotForPayload(snapshot),
        diffPreview,
      },
    };
  }

  async #discardSwarmWorktrees(swarmId, args = {}) {
    const workers = normalizeOptionalWorkerFilterArg(args.workers);
    const { snapshot, discardResult } = await discardMagpieSwarmWorktrees(
      swarmId,
      process.env,
      workers !== undefined ? { workers } : {},
    );
    return {
      text: formatWorktreeDiscardMarkdown(snapshot, discardResult),
      structuredContent: {
        swarm: trimSnapshotForPayload(snapshot),
        discardResult,
      },
    };
  }

  #buildUnchangedPollResponse(meta) {
    this.stats.unchangedPolls++;
    return {
      text: `Swarm ${meta.swarmId}: unchanged (rev ${meta.revision})`,
      structuredContent: {
        unchanged: true,
        swarmId: meta.swarmId,
        revision: meta.revision,
        updatedAt: meta.updatedAt,
        status: meta.status,
        canRetryLive: Boolean(meta.canRetryLive),
      },
    };
  }

  async handleToolCall(name, rawArgs = {}, options = {}) {
    const args = rawArgs && typeof rawArgs === "object" ? rawArgs : {};
    const cliMode = Boolean(options?.cliMode);

    if (name === "magpie_swarm") {
      const { snapshot, timedOutWaiting } = await this.#startSwarm(args, {
        background: Boolean(args.background),
        waitTimeoutSec: args.waitTimeoutSec,
      });
      return {
        text: formatSwarmSnapshotMarkdown(snapshot, { timedOutWaiting }),
        structuredContent: { swarm: trimSnapshotForPayload(snapshot) },
      };
    }

    if (name === "magpie_swarm_control") {
      const action = String(args.action || "status")
        .trim()
        .toLowerCase();
      if (action === "list") {
        const swarms = await listMagpieSwarms(process.env, { limit: MAX_SWARM_LIST_ITEMS });
        return {
          text: formatSwarmListMarkdown(swarms),
          structuredContent: { swarms: swarms.slice(0, MAX_SWARM_LIST_ITEMS) },
        };
      }
      if (action === "status") {
        const swarmId = await this.resolveSwarmId(args.swarmId);
        const snapshot = await getMagpieSwarmSnapshot(swarmId, process.env);
        if (!snapshot) throw new Error(`Swarm not found: ${swarmId}`);
        return {
          text: formatSwarmSnapshotMarkdown(snapshot),
          structuredContent: { swarm: trimSnapshotForPayload(snapshot) },
        };
      }
      if (action === "board") {
        const swarmId = await this.resolveSwarmId(args.swarmId);
        const snapshot = await getMagpieSwarmSnapshot(swarmId, process.env);
        if (!snapshot) throw new Error(`Swarm not found: ${swarmId}`);
        const sinceSeq = Number.isFinite(Number(args.sinceSeq)) ? Number(args.sinceSeq) : 0;
        return {
          text: formatSwarmBoardMarkdown(snapshot, sinceSeq),
          structuredContent: { swarm: trimSnapshotForPayload(snapshot) },
        };
      }
      if (action === "send") {
        const swarmId = await this.resolveSwarmId(args.swarmId);
        const { snapshot, to, kind, warningKind } = await this.#postSwarmMessage(swarmId, args, {
          from: "coordinator",
          missingTextError: "'text' is required when action='send'.",
        });
        const headerNote =
          warningKind === "failed_all_broadcast"
            ? `Posted \`${kind}\` to ${to.join(", ")}. Broadcast \`@all\` does not wake completed workers on a failed swarm; use \`magpie_swarm_control\` with \`action: "retry"\` to recover failed workers (or mention \`@workerName\` explicitly).`
            : warningKind === "not_running"
              ? `Posted \`${kind}\` to ${to.join(", ")}. Swarm is \`${snapshot.status}\`; no live worker is running to process this message.`
              : `Posted \`${kind}\` to ${to.join(", ")}.`;
        return {
          text: formatSwarmSnapshotMarkdown(snapshot, { headerNote }),
          structuredContent: { swarm: trimSnapshotForPayload(snapshot) },
        };
      }
      if (action === "retry") {
        const swarmId = await this.resolveSwarmId(args.swarmId);
        const { snapshot, workerMentions } = await this.#retrySwarm(swarmId, args);
        const headerNote = workerMentions
          ? `Retried failed worker(s): ${workerMentions}.`
          : "Retried failed worker(s).";
        return {
          text: formatSwarmSnapshotMarkdown(snapshot, { headerNote }),
          structuredContent: { swarm: trimSnapshotForPayload(snapshot) },
        };
      }
      if (action === "stop") {
        const swarmId = await this.resolveSwarmId(args.swarmId);
        const { snapshot, cleanupStatus, remainingCount } = await this.#stopSwarm(swarmId, args);
        const headerNote =
          cleanupStatus === "preserved"
            ? "Swarm stop requested (isolated worktrees preserved)."
            : cleanupStatus === "failed"
              ? `Swarm stop requested, but ${remainingCount} worktree(s) could not be removed.`
              : "Swarm stop requested.";
        return {
          text: formatSwarmSnapshotMarkdown(snapshot, { headerNote }),
          structuredContent: { swarm: trimSnapshotForPayload(snapshot) },
        };
      }
      if (action === "merge") {
        const swarmId = await this.resolveSwarmId(args.swarmId);
        return this.#mergeSwarmWorktrees(swarmId, args);
      }
      if (action === "diff") {
        const swarmId = await this.resolveSwarmId(args.swarmId);
        return this.#previewSwarmWorktrees(swarmId, args);
      }
      if (action === "discard") {
        const swarmId = await this.resolveSwarmId(args.swarmId);
        return this.#discardSwarmWorktrees(swarmId, args);
      }
      throw new Error(`Unknown magpie_swarm_control action "${action}".`);
    }

    if (name === "open_magpie_swarm") {
      const [swarms, gateway] = await Promise.all([
        listMagpieSwarms(process.env, { limit: MAX_SWARM_LIST_ITEMS }),
        buildGatewaySummary(),
      ]);
      const requestedId = typeof args.swarmId === "string" && args.swarmId.trim() ? args.swarmId.trim() : null;
      const targetId = requestedId || swarms[0]?.swarmId || null;
      const swarm = targetId ? await getMagpieSwarmSnapshot(targetId, process.env) : null;
      const trimmedSwarm = trimSnapshotForPayload(swarm);
      const trimmedSwarms = swarms.slice(0, MAX_SWARM_LIST_ITEMS);

      const text = swarm
        ? [
            formatSwarmSnapshotMarkdown(swarm),
            "",
            `_Gateway: \`${gateway.baseUrl}\` (${gateway.online ? `online, ${gateway.modelCount} external models` : "offline"}) | ${trimmedSwarms.length} recorded swarm(s)._`,
          ].join("\n")
        : [
            "# Magpie Swarm Board",
            `- **Gateway**: \`${gateway.baseUrl}\` (${gateway.online ? `✅ online, ${gateway.modelCount} external models` : "❌ offline"})`,
            `- **Swarms**: ${trimmedSwarms.length} recorded`,
            "",
            "Start a multi-worker DAG swarm via `magpie_swarm` or use the Quick Launch panel inside the Swarm Board UI.",
          ].join("\n");

      return {
        text,
        structuredContent: {
          swarm: trimmedSwarm,
          swarms: trimmedSwarms,
          gateway,
        },
      };
    }

    // App-only UI tools
    if (name === "magpie_ui_list_swarms") {
      const [swarms, gateway] = await Promise.all([
        listMagpieSwarms(process.env, { limit: MAX_SWARM_LIST_ITEMS }),
        buildGatewaySummary(),
      ]);
      const trimmedSwarms = swarms.slice(0, MAX_SWARM_LIST_ITEMS);
      return {
        text: `Listed ${trimmedSwarms.length} swarm(s).`,
        structuredContent: {
          swarms: trimmedSwarms,
          gateway,
        },
      };
    }

    if (name === "magpie_ui_get_swarm") {
      const swarmId = this.#requireSwarmId(args.swarmId);

      const hasSinceRevision = Number.isInteger(args.sinceRevision);
      const sinceRevision = hasSinceRevision ? args.sinceRevision : null;
      const hasSinceSeq = Number.isInteger(args.sinceSeq) && args.sinceSeq >= 0;
      const sinceSeq = hasSinceSeq ? args.sinceSeq : null;

      if (hasSinceRevision) {
        const liveMeta = getMagpieSwarmLiveMeta(swarmId, process.env);
        if (liveMeta) {
          if (sinceRevision === liveMeta.revision) {
            return this.#buildUnchangedPollResponse(liveMeta);
          }

          if (hasSinceSeq) {
            const deltaRes = getMagpieSwarmDeltaSnapshot(swarmId, sinceSeq, process.env);
            if (deltaRes?.delta) {
              this.stats.trimCalls++;
              const { trimmed, boardTrimmed, fitsBudget } = trimDeltaForPayload(
                deltaRes.delta,
                MAX_STRUCTURED_SNAPSHOT_BYTES,
              );
              if (!boardTrimmed && fitsBudget) {
                this.stats.deltaPolls++;
                return {
                  text: `Swarm ${trimmed.swarmId}: ${trimmed.status} (rev ${trimmed.revision}, +${trimmed.boardDelta.length} board)`,
                  structuredContent: {
                    delta: true,
                    sinceRevision,
                    sinceSeq,
                    swarm: trimmed,
                  },
                };
              }
            }
          }

          this.stats.fullFallbackPolls++;
        } else {
          // Disk-only swarm: check for matching revision, otherwise fall back to full trimmed snapshot
          const diskSnap = await getMagpieSwarmSnapshot(swarmId, process.env);
          if (!diskSnap) throw new Error(`Swarm not found: ${swarmId}`);
          if (Number.isInteger(diskSnap.revision) && diskSnap.revision === sinceRevision) {
            return this.#buildUnchangedPollResponse(diskSnap);
          }
          this.stats.fullFallbackPolls++;
          this.stats.trimCalls++;
          const trimmed = trimSnapshotForPayload(diskSnap);
          return {
            text: `Swarm ${trimmed.swarmId}: ${trimmed.status}`,
            structuredContent: { swarm: trimmed },
          };
        }
      }

      const cached = await this.getCachedTrimmedSnapshot(swarmId, process.env);
      if (!cached) throw new Error(`Swarm not found: ${swarmId}`);
      return {
        text: `Swarm ${cached.trimmed.swarmId}: ${cached.trimmed.status}`,
        structuredContent: { swarm: cached.trimmed },
      };
    }

    if (name === "magpie_ui_post_message") {
      const swarmId = this.#requireSwarmId(args.swarmId);
      const { snapshot, to, kind, warningKind } = await this.#postSwarmMessage(swarmId, args, {
        from: "user",
        missingTextError: "'text' is required.",
      });
      const deliveryWarning = warningKind !== "none";
      const deliveryWarningMessage =
        warningKind === "failed_all_broadcast"
          ? "Broadcast @all does not wake workers on a failed swarm; use Retry to recover failed workers (or mention @workerName explicitly)."
          : warningKind === "not_running"
            ? `Swarm is ${snapshot.status} and no live worker is running to process this message.`
            : null;
      const replyText =
        warningKind === "failed_all_broadcast"
          ? `Posted ${kind} to ${to.join(", ")} in ${swarmId}. Broadcast @all does not wake completed workers on a failed swarm; use action="retry" to recover failed workers.`
          : warningKind === "not_running"
            ? `Posted ${kind} to ${to.join(", ")} in ${swarmId}, but swarm is ${snapshot.status} and no live worker is running to process this message.`
            : `Posted ${kind} to ${to.join(", ")} in ${swarmId}.`;
      return {
        text: replyText,
        structuredContent: {
          swarm: trimSnapshotForPayload(snapshot),
          deliveryWarning,
          ...(deliveryWarningMessage ? { deliveryWarningMessage } : {}),
        },
      };
    }

    if (name === "magpie_ui_retry_swarm") {
      const swarmId = this.#requireSwarmId(args.swarmId);
      const { snapshot, workerMentions } = await this.#retrySwarm(swarmId, args);
      const replyText = workerMentions
        ? `Retried failed worker(s) in ${snapshot.swarmId}: ${workerMentions}.`
        : `Retried failed worker(s) in ${snapshot.swarmId}.`;
      return {
        text: replyText,
        structuredContent: { swarm: trimSnapshotForPayload(snapshot) },
      };
    }

    if (name === "magpie_ui_stop_swarm") {
      const swarmId = this.#requireSwarmId(args.swarmId);
      const { snapshot, cleanupStatus, cleanupErrors, remainingCount } = await this.#stopSwarm(swarmId, args);
      const text =
        cleanupStatus === "preserved"
          ? `Stopped swarm ${snapshot.swarmId} (isolated worktrees preserved).`
          : cleanupStatus === "failed"
            ? `Stopped swarm ${snapshot.swarmId}, but ${remainingCount} worktree(s) could not be removed: ${cleanupErrors.join("; ")}`
            : `Stopped swarm ${snapshot.swarmId} and cleaned up temporary worktrees.`;
      return {
        text,
        structuredContent: { swarm: trimSnapshotForPayload(snapshot) },
      };
    }

    if (name === "magpie_ui_merge_worktrees") {
      const swarmId = this.#requireSwarmId(args.swarmId);
      return this.#mergeSwarmWorktrees(swarmId, args);
    }

    if (name === "magpie_ui_preview_worktree_diff") {
      const swarmId = this.#requireSwarmId(args.swarmId);
      return this.#previewSwarmWorktrees(swarmId, args);
    }

    if (name === "magpie_ui_discard_worktrees") {
      const swarmId = this.#requireSwarmId(args.swarmId);
      return this.#discardSwarmWorktrees(swarmId, args);
    }

    if (name === "magpie_ui_start_swarm") {
      const { swarmId, snapshot } = await this.#startSwarm(args, {
        background: true,
        waitTimeoutSec: undefined,
      });
      return {
        text: `Started background swarm ${swarmId}.`,
        structuredContent: { swarm: trimSnapshotForPayload(snapshot) },
      };
    }

    if (name === "magpie_list_models") {
      const cfg = resolveRuntimeConfig();
      const data = await fetchMagpieModels({
        config: cfg,
        forceRefresh: Boolean(args.refresh),
      });
      const filtered = filterMagpieModels(data.allowedModels, args);
      return {
        text: formatModelsMarkdown(data, args, cfg, filtered),
        structuredContent: {
          baseUrl: data.baseUrl,
          cached: Boolean(data.cached),
          cacheMode: data.cacheMode || "live",
          defaultModel: cfg.defaultModel,
          defaultReasoningEffort: cfg.defaultReasoningEffort || null,
          totalAllowed: data.allowedModels.length,
          totalBlocked: data.blockedModels.length,
          tosBlockedProviders: cfg.tosBlockedProviders,
          models: filtered,
          aliases: cfg.aliases || {},
        },
      };
    }

    if (name === "magpie_ask") {
      if (!args.prompt || !String(args.prompt).trim()) {
        throw new Error("'prompt' is required for magpie_ask.");
      }
      const res = await askMagpieModel({
        prompt: args.prompt,
        model: args.model,
        system: args.system,
        files: normalizeStringArrayArg(args.files),
        cwd: this.resolveEffectiveCwd(args.cwd),
        reasoningEffort: args.reasoningEffort,
        serviceTier: args.serviceTier,
        endpoint: args.endpoint,
        sessionId: args.sessionId,
        saveToFile: args.saveToFile,
        maxTokens: args.maxTokens,
        temperature: args.temperature,
        responseFormat: args.responseFormat,
      });
      return {
        text: formatAskResultMarkdown(res, Boolean(args.includeReasoning)),
        structuredContent: {
          model: res.model,
          provider: res.provider,
          protocolUsed: res.protocolUsed || null,
          appliedEffort: res.appliedEffort || "default",
          appliedServiceTier: res.appliedServiceTier || null,
          latencyMs: res.latencyMs,
          ttftMs: res.ttftMs ?? null,
          usage: res.usage ?? null,
          estimatedCostUsd: res.estimatedCostUsd ?? null,
          sessionId: res.sessionId ?? null,
          savedFilePath: res.savedFilePath ?? null,
          notes: res.notes || [],
          contextWarnings: res.contextWarnings || [],
          content: res.content ?? "",
          ...(args.includeReasoning ? { reasoning: res.reasoning ?? null } : {}),
        },
      };
    }

    if (name === "magpie_batch") {
      const tasks = normalizeObjectArrayArg(args.tasks, "tasks");
      const batch = await runMagpieBatch({
        tasks,
        defaultModel: args.defaultModel,
        system: args.system,
        cwd: this.resolveEffectiveCwd(args.cwd),
        reasoningEffort: args.reasoningEffort,
        serviceTier: args.serviceTier,
        concurrency: args.concurrency,
        maxTokens: args.maxTokens,
      });
      return {
        text: formatBatchMarkdown(batch),
        structuredContent: batch,
      };
    }

    if (name === "magpie_council") {
      if (!args.prompt || !String(args.prompt).trim()) {
        throw new Error("'prompt' is required for magpie_council.");
      }
      const models = normalizeStringArrayArg(args.models);
      const council = await runMagpieCouncil({
        prompt: args.prompt,
        models: models.length > 0 ? models : undefined,
        system: args.system,
        files: normalizeStringArrayArg(args.files),
        cwd: this.resolveEffectiveCwd(args.cwd),
        reasoningEffort: args.reasoningEffort,
        serviceTier: args.serviceTier,
        maxTokens: args.maxTokens,
      });
      return {
        text: formatCouncilMarkdown(council),
        structuredContent: council,
      };
    }

    if (name === "magpie_agent_task") {
      if (!args.task || !String(args.task).trim()) {
        throw new Error("'task' is required for magpie_agent_task.");
      }
      const isResume = Boolean(args.resumeAgentId && String(args.resumeAgentId).trim());
      const explicitAllowWrite = assertOptionalBoolean(args.allowWrite, "allowWrite");
      const explicitAllowShell = assertOptionalBoolean(args.allowShell, "allowShell");
      const explicitAllowedCommands = assertOptionalCommandList(args.allowedCommands, "allowedCommands");
      const explicitDeniedCommands = assertOptionalCommandList(args.deniedCommands, "deniedCommands");
      const validatedMaxBudgetUsd = assertOptionalMaxBudgetUsd(args.maxBudgetUsd, "maxBudgetUsd");
      const resolvedAllowWrite = explicitAllowWrite !== undefined ? explicitAllowWrite : isResume ? undefined : false;
      const resolvedAllowShell = explicitAllowShell !== undefined ? explicitAllowShell : isResume ? undefined : false;
      const trimmedVerifyCommand = typeof args.verifyCommand === "string" ? args.verifyCommand.trim() : "";
      if (trimmedVerifyCommand && !isResume) {
        const cfg = resolveRuntimeConfig({}, process.env);
        const effectivePolicy = resolveShellPolicy({
          allowShell: resolvedAllowShell,
          allowedCommands: explicitAllowedCommands,
          deniedCommands: explicitDeniedCommands,
          config: cfg,
        });
        assertVerifyCommandAllowed(trimmedVerifyCommand, effectivePolicy);
      }
      const res = await runMagpieAgentTask(
        {
          task: args.task,
          agentId: args.agentId,
          resumeAgentId: args.resumeAgentId,
          model: args.model,
          endpoint: args.endpoint,
          inheritWorkspaceRules: args.inheritWorkspaceRules,
          workspaceRoot: isResume && !args.workspaceRoot ? undefined : this.resolveEffectiveCwd(args.workspaceRoot),
          seedFiles: normalizeStringArrayArg(args.seedFiles),
          allowWrite: resolvedAllowWrite,
          allowShell: resolvedAllowShell,
          allowedCommands: explicitAllowedCommands,
          deniedCommands: explicitDeniedCommands,
          verifyCommand: args.verifyCommand,
          maxSteps: args.maxSteps,
          ...(validatedMaxBudgetUsd !== undefined ? { maxBudgetUsd: validatedMaxBudgetUsd } : {}),
          reasoningEffort: args.reasoningEffort,
          serviceTier: args.serviceTier,
          system: args.system,
        },
        process.env,
      );
      return {
        text: formatAgentTaskMarkdown(res),
        structuredContent: {
          agentId: res.agentId,
          resumed: Boolean(res.resumed),
          resolvedModel: res.resolvedModel,
          provider: res.provider,
          protocolsUsed: res.protocolsUsed || [],
          allowedCommands: res.allowedCommands || [],
          deniedCommands: res.deniedCommands || [],
          stepsExecuted: res.stepsExecuted,
          exhaustedBudget: Boolean(res.exhaustedBudget),
          maxBudgetUsd: res.maxBudgetUsd ?? null,
          budgetWarning: res.budgetWarning ?? null,
          compactedToolOutputs: res.compactedToolOutputs || 0,
          filesRead: res.filesRead,
          filesModified: res.filesModified,
          staticRuleFiles: res.staticRuleFiles || [],
          activatedGlobRules: res.activatedGlobRules || [],
          verifyResult: trimVerifyResult(res.verifyResult, 2000),
          totalPromptTokens: res.totalPromptTokens ?? 0,
          totalCompletionTokens: res.totalCompletionTokens ?? 0,
          usage: res.usage ?? null,
          estimatedCostUsd: res.estimatedCostUsd ?? null,
        },
      };
    }

    if (name === "magpie_config") {
      const action = String(args.action || "doctor")
        .trim()
        .toLowerCase();
      if (action === "doctor") {
        return runDoctorCheck(resolveRuntimeConfig({}, process.env), { cliMode });
      }
      if (action === "status") {
        const cfg = resolveRuntimeConfig({}, process.env);
        return {
          text: [
            "# Magpie Bridge Runtime Configuration",
            `- **baseUrl**: \`${cfg.baseUrl}\``,
            `- **apiKey**: \`${maskSecret(cfg.apiKey)}\``,
            `- **defaultModel**: \`${cfg.defaultModel}\``,
            `- **defaultReasoningEffort**: \`${cfg.defaultReasoningEffort || "model-default (untouched)"}\``,
            `- **serviceTier**: \`standard 1x (never auto-fast)\``,
            `- **stream**: \`${cfg.stream}\` | **autoFallback**: \`${cfg.autoFallback}\``,
            `- **timeoutMs**: \`${cfg.timeoutMs}\``,
            `- **tosBlockedProviders**: \`${cfg.tosBlockedProviders.join(", ")}\``,
            `- **configPath**: \`${cfg.configPath}\``,
            `- **aliases**: ${Object.entries(cfg.aliases)
              .map(([k, v]) => `\`${k}\`->\`${v}\``)
              .join(", ")}`,
          ].join("\n"),
          structuredContent: {
            baseUrl: cfg.baseUrl,
            apiKeyMasked: maskSecret(cfg.apiKey),
            defaultModel: cfg.defaultModel,
            defaultReasoningEffort: cfg.defaultReasoningEffort || null,
            serviceTier: "standard",
            stream: cfg.stream,
            autoFallback: cfg.autoFallback,
            timeoutMs: cfg.timeoutMs,
            tosBlockedProviders: cfg.tosBlockedProviders,
            configPath: cfg.configPath,
            aliases: cfg.aliases,
          },
        };
      }
      if (action === "update") {
        if (!cliMode && (args.baseUrl !== undefined || args.apiKey !== undefined)) {
          throw new Error(
            "Updating gateway connection settings ('baseUrl' / 'apiKey') is disabled over MCP. " +
              "Update them via CLI (`node scripts/mcp-server.mjs --cli config --url <url> --key <key>`) " +
              "or set `MAGPIE_BASE_URL` / `MAGPIE_API_KEY` environment variables instead.",
          );
        }
        let parsedAliases = args.aliases;
        if (typeof parsedAliases === "string" && parsedAliases.trim().startsWith("{")) {
          parsedAliases = JSON.parse(parsedAliases);
        }
        const updated = await updateStoredConfig(
          {
            baseUrl: cliMode ? args.baseUrl : undefined,
            apiKey: cliMode ? args.apiKey : undefined,
            defaultModel: args.defaultModel,
            defaultReasoningEffort: args.defaultReasoningEffort,
            timeoutMs: args.timeoutMs,
            aliases: parsedAliases,
          },
          process.env,
        );
        const doctor = await runDoctorCheck(updated, { cliMode });
        return {
          text: `Updated configuration in \`${updated.configPath}\`.\n\n${doctor.text}`,
          structuredContent: {
            updated: true,
            configPath: updated.configPath,
            config: {
              baseUrl: updated.baseUrl,
              apiKeyMasked: maskSecret(updated.apiKey),
              defaultModel: updated.defaultModel,
              defaultReasoningEffort: updated.defaultReasoningEffort || null,
              timeoutMs: updated.timeoutMs,
              tosBlockedProviders: updated.tosBlockedProviders,
              aliases: updated.aliases,
            },
            doctor: doctor.structuredContent,
          },
        };
      }
      if (action === "list_sessions") {
        const sessions = await listStoredSessions(process.env);
        if (sessions.length === 0) {
          return {
            text: "No stored multi-turn Magpie sessions.",
            structuredContent: { sessions: [] },
          };
        }
        return {
          text: [
            "# Stored Magpie Sessions",
            ...sessions.map(
              (s) => `- \`${s.sessionId}\` — model: \`${s.lastModel}\`, turns: ${s.turns}, updated: ${s.updatedAt}`,
            ),
          ].join("\n"),
          structuredContent: { sessions },
        };
      }
      if (action === "clear_session") {
        if (!args.sessionId) throw new Error("'sessionId' is required when action='clear_session'.");
        const res = await clearStoredSession(args.sessionId, process.env);
        return {
          text: `Cleared Magpie session: \`${res.cleared}\`.`,
          structuredContent: res,
        };
      }
      if (action === "list_agents") {
        const agents = await listSavedAgents(process.env);
        if (agents.length === 0) {
          return {
            text: "No saved Magpie subagent sessions.",
            structuredContent: { agents: [] },
          };
        }
        return {
          text: [
            `# Saved Magpie Subagent Sessions (${agents.length})`,
            ...agents.map(
              (a) =>
                `- \`${a.agentId}\` — model: \`${a.model}\`, turns: ${a.turnsExecuted}, msgs: ${a.messageCount}, modified: ${a.filesModifiedCount}, updated: ${a.updatedAt}`,
            ),
          ].join("\n"),
          structuredContent: { agents },
        };
      }
      if (action === "clear_agent") {
        const targetId = args.agentId || args.sessionId;
        if (!targetId) throw new Error("'agentId' is required when action='clear_agent'.");
        const res = await clearSavedAgent(targetId, process.env);
        return {
          text: `Cleared saved Magpie agent: \`${res.cleared}\`.`,
          structuredContent: res,
        };
      }
      throw new Error(`Unknown magpie_config action "${action}".`);
    }

    throw new Error(`Unknown tool "${name}".`);
  }

  async handleMessage(msg) {
    if (!msg || typeof msg !== "object") return;

    if (msg.id !== undefined && msg.method === undefined) {
      const pending = this.pendingClientRequests.get(String(msg.id));
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingClientRequests.delete(String(msg.id));
        if (msg.error) pending.reject(new Error(msg.error.message || "Client error"));
        else pending.resolve(msg.result);
      }
      return;
    }

    const { id, method, params } = msg;

    if (id === undefined || id === null) {
      if (method === "notifications/initialized" && this.clientSupportsRoots) {
        void this.refreshRootsFromHost();
      } else if (method === "notifications/roots/list_changed") {
        void this.refreshRootsFromHost();
      }
      return;
    }

    try {
      if (method === "initialize") {
        const requestedVersion = params?.protocolVersion;
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requestedVersion)
          ? requestedVersion
          : SUPPORTED_PROTOCOL_VERSIONS[0];
        this.clientSupportsRoots = Boolean(params?.capabilities?.roots);

        this.sendResult(id, {
          protocolVersion,
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          instructions:
            "Use magpie_swarm (DAG phases, inter-worker @mention board, optional isolatedWorktree, MCP App UI), magpie_swarm_control (status/board/send/retry/list/stop/merge), open_magpie_swarm (interactive Swarm Board UI), or magpie_agent_task directly on Turn 1 without reading SKILL.md or schema files. Omit reasoningEffort and serviceTier unless explicitly requested.",
        });
        return;
      }

      if (method === "ping") {
        this.sendResult(id, {});
        return;
      }

      if (method === "tools/list") {
        this.sendResult(id, { tools: TOOL_DEFINITIONS });
        return;
      }

      if (method === "resources/list") {
        this.sendResult(id, {
          resources: [
            {
              uri: UI_RESOURCE_URI,
              name: "Magpie 蜂群看板",
              description:
                "Interactive DAG phase board, worker telemetry, worktree merge controls, and live inter-agent @mention message feed for Magpie Swarm.",
              mimeType: UI_RESOURCE_MIME,
              _meta: {
                ui: {
                  prefersBorder: false,
                },
              },
            },
          ],
        });
        return;
      }

      if (method === "resources/read") {
        const uri = String(params?.uri || "").trim();
        if (uri !== UI_RESOURCE_URI) {
          this.sendError(id, -32602, `Resource not found: ${uri}`);
          return;
        }
        const html = await this.readSwarmUiHtml();
        this.sendResult(id, {
          contents: [
            {
              uri: UI_RESOURCE_URI,
              mimeType: UI_RESOURCE_MIME,
              text: html,
              _meta: {
                ui: {
                  prefersBorder: false,
                },
              },
            },
          ],
        });
        return;
      }

      if (method === "prompts/list") {
        this.sendResult(id, { prompts: [] });
        return;
      }

      if (method === "tools/call") {
        const toolName = params?.name;
        const toolArgs = params?.arguments || {};
        try {
          const result = await this.handleToolCall(toolName, toolArgs);
          if (typeof result === "string") {
            this.sendResult(id, {
              content: [{ type: "text", text: result }],
            });
          } else {
            const payload = {
              content: Array.isArray(result.content)
                ? result.content
                : [{ type: "text", text: String(result.text ?? "") }],
            };
            if (result.structuredContent !== undefined) {
              payload.structuredContent = result.structuredContent;
            }
            if (result.isError) {
              payload.isError = true;
            }
            this.sendResult(id, payload);
          }
        } catch (toolErr) {
          this.sendResult(id, {
            isError: true,
            content: [
              {
                type: "text",
                text: `Magpie Bridge Error (${toolName}): ${
                  toolErr instanceof Error ? toolErr.message : String(toolErr)
                }`,
              },
            ],
          });
        }
        return;
      }

      this.sendError(id, -32601, `Method not found: ${method}`);
    } catch (err) {
      this.sendError(id, -32603, err instanceof Error ? err.message : String(err));
    }
  }

  feedChunk(chunk) {
    this.buffer = Buffer.concat([this.buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);

    while (this.buffer.length > 0) {
      let leading = 0;
      while (leading < this.buffer.length && (this.buffer[leading] === 0x0d || this.buffer[leading] === 0x0a)) {
        leading++;
      }
      if (leading > 0) {
        this.buffer = this.buffer.subarray(leading);
      }
      if (this.buffer.length === 0) break;

      const asciiPrefix = this.buffer.subarray(0, Math.min(32, this.buffer.length)).toString("ascii");
      if (/^content-length:/i.test(asciiPrefix)) {
        this.useContentLength = true;
        const sepIdx = this.buffer.indexOf("\r\n\r\n");
        if (sepIdx === -1) break;
        const headerStr = this.buffer.subarray(0, sepIdx).toString("ascii");
        const m = /content-length:\s*(\d+)/i.exec(headerStr);
        if (!m) {
          this.buffer = this.buffer.subarray(sepIdx + 4);
          continue;
        }
        const byteLen = Number(m[1]);
        const bodyStart = sepIdx + 4;
        if (this.buffer.length < bodyStart + byteLen) break;
        const jsonStr = this.buffer.subarray(bodyStart, bodyStart + byteLen).toString("utf8");
        this.buffer = this.buffer.subarray(bodyStart + byteLen);
        try {
          void this.handleMessage(JSON.parse(jsonStr));
        } catch {
          // ignore malformed frame
        }
      } else {
        const nlIdx = this.buffer.indexOf(0x0a);
        if (nlIdx === -1) break;
        const lineStr = this.buffer.subarray(0, nlIdx).toString("utf8").trim();
        this.buffer = this.buffer.subarray(nlIdx + 1);
        if (!lineStr) continue;
        try {
          void this.handleMessage(JSON.parse(lineStr));
        } catch {
          // ignore non-JSON line
        }
      }
    }
  }

  async shutdown(reason = "shutdown", options = {}) {
    if (this._shutdownPromise) return this._shutdownPromise;
    const rawTimeout = Number(options?.timeoutMs);
    const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : DEFAULT_SHUTDOWN_TIMEOUT_MS;
    const drainTimeoutMs = Math.max(0, Math.min(timeoutMs - 500, Math.floor(timeoutMs * 0.6)));

    this._shutdownPromise = (async () => {
      let timer;
      let timedOut = false;
      const timeoutPromise = new Promise((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve({ stoppedIds: [], errors: [], timedOut: true });
        }, timeoutMs);
        timer.unref?.();
      });
      try {
        const result = await Promise.race([
          stopAllActiveMagpieSwarms({ cleanupWorktrees: false, reason, drainTimeoutMs }),
          timeoutPromise,
        ]);
        return { reason, timedOut, ...result };
      } catch {
        return { reason, timedOut, stoppedIds: [], errors: [] };
      } finally {
        clearTimeout(timer);
      }
    })();

    return this._shutdownPromise;
  }

  listen() {
    warmupMagpieGateway();
    const triggerGracefulExit = (reason) => {
      void this.shutdown(reason).finally(() => {
        process.exit(0);
      });
    };
    process.stdin.on("data", (chunk) => this.feedChunk(chunk));
    process.stdin.on("end", () => triggerGracefulExit("stdin:end"));
    process.stdout.on("error", (err) => {
      if (err && (err.code === "EPIPE" || err.code === "EOF" || err.code === "ECONNRESET")) {
        triggerGracefulExit(`stdout:${err.code}`);
      }
    });
    process.on("SIGTERM", () => triggerGracefulExit("SIGTERM"));
    process.on("SIGINT", () => triggerGracefulExit("SIGINT"));
  }
}

export {
  formatAgentTaskMarkdown,
  formatSwarmSnapshotMarkdown,
  MAX_STRUCTURED_SNAPSHOT_BYTES,
  MagpieMcpServer,
  trimDeltaForPayload,
  trimSnapshotForPayload,
  trimSnapshotForPayloadWithMeta,
};

const isMainModule =
  Boolean(process.argv[1]) &&
  canonicalizeExistingPath(process.argv[1]) === canonicalizeExistingPath(fileURLToPath(import.meta.url));

if (isMainModule) {
  if (process.argv[2] === "--cli") {
    runCli(process.argv.slice(3), {
      server: new MagpieMcpServer(),
      version: SERVER_VERSION,
      extractToolText,
    })
      .then((code) => {
        process.exitCode = code;
      })
      .catch((err) => {
        process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
        process.exitCode = 1;
      });
  } else if (process.argv.includes("--help") || process.argv.includes("-h")) {
    void runCli(["help"], {
      server: new MagpieMcpServer(),
      version: SERVER_VERSION,
      extractToolText,
    });
  } else {
    const server = new MagpieMcpServer();
    server.listen();
  }
}

#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import path from "node:path";
import {
  maskSecret,
  resolveRuntimeConfig,
  updateStoredConfig
} from "./config.mjs";
import {
  askMagpieModel,
  clearStoredSession,
  fetchMagpieModels,
  listStoredSessions,
  runMagpieBatch,
  runMagpieCouncil,
  warmupMagpieGateway
} from "./magpie-client.mjs";
import { runMagpieAgentTask } from "./agent-loop.mjs";

const SERVER_NAME = "magpie-bridge";
const SERVER_VERSION = "1.1.1";
const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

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

function normalizeObjectArrayArg(val) {
  if (Array.isArray(val)) return val;
  if (typeof val === "string" && val.trim().startsWith("[")) {
    const parsed = JSON.parse(val.trim());
    if (Array.isArray(parsed)) return parsed;
  }
  throw new Error("'tasks' must be an array of task objects (or JSON array string).");
}

function formatModelsMarkdown({ allowedModels, blockedModels, baseUrl, cached, cacheMode }, filters = {}, cfg) {
  let filtered = allowedModels;
  if (filters.provider) {
    const p = String(filters.provider).trim().toLowerCase();
    filtered = filtered.filter(
      (m) =>
        String(m.owned_by || "").toLowerCase() === p ||
        m.id.toLowerCase().startsWith(`${p}/`)
    );
  }
  if (filters.search) {
    const q = String(filters.search).trim().toLowerCase();
    filtered = filtered.filter(
      (m) =>
        m.id.toLowerCase().includes(q) ||
        String(m.display_name || "").toLowerCase().includes(q) ||
        String(m.magpie_label || "").toLowerCase().includes(q) ||
        String(m.owned_by || "").toLowerCase().includes(q)
    );
  }
  if (filters.onlyReasoning) {
    filtered = filtered.filter((m) => Boolean(m.reasoning));
  }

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
    `- **ToS Guardrail**: Active (excludes \`${cfg.tosBlockedProviders.join(", ")}\`; blocked ${blockedModels.length} model(s))`
  ];

  const aliasEntries = Object.entries(cfg.aliases || {});
  if (aliasEntries.length > 0 && !filters.provider && !filters.search) {
    lines.push(
      `- **Short Aliases**: ${aliasEntries.map(([k, v]) => `\`${k}\`->\`${v}\``).join(", ")}`
    );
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
      const levels = Array.isArray(m.reasoning_levels) && m.reasoning_levels.length > 0
        ? m.reasoning_levels.join("/")
        : m.reasoning
          ? "yes"
          : "no";
      const tiers = Array.isArray(m.service_tiers) && m.service_tiers.length > 0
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
    `effort=\`${res.appliedEffort || "default"}\``,
    res.appliedServiceTier ? `tier=\`${res.appliedServiceTier}\`` : null,
    timingStr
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
    out.push("<details><summary>Reasoning Summary</summary>\n\n" + res.reasoning + "\n\n</details>\n");
  }

  out.push(res.content || "_(Empty response content)_");
  return out.join("\n");
}

function formatCouncilMarkdown(council) {
  const lines = [
    `# Magpie Multi-Model Council (${council.succeeded}/${council.totalModels} succeeded in ${(council.wallTimeMs / 1000).toFixed(2)}s)`,
    ""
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
      `## ✅ \`${item.model}\` (provider: \`${item.provider}\` | effort: \`${item.appliedEffort || "default"}\`${tierStr} | ttft ${(item.ttftMs / 1000).toFixed(2)}s / total ${(item.latencyMs / 1000).toFixed(2)}s | ${p}in/${c}out${costStr})`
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
    ""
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
      `## ✅ \`${item.name}\` — \`${item.model}\` (effort=\`${item.appliedEffort || "default"}\`${tierStr}, ${(item.latencyMs / 1000).toFixed(2)}s)`
    );
    lines.push("");
    lines.push(item.content || "_(Empty response)_");
    lines.push("");
  }
  return lines.join("\n");
}

function formatAgentTaskMarkdown(res) {
  const lines = [
    `# Magpie Autonomous Sub-Worker Report (\`${res.resolvedModel}\`)`,
    `- **Mode**: ${res.allowWrite ? "READ-WRITE" : "READ-ONLY"} | **Tool Calls**: ${res.stepsExecuted} | **Latency**: ${(res.latencyMs / 1000).toFixed(2)}s | **Tokens**: ${res.totalPromptTokens}in / ${res.totalCompletionTokens}out`,
    res.filesRead.length > 0 ? `- **Files Read (${res.filesRead.length})**: ${res.filesRead.map((f) => `\`${f}\``).join(", ")}` : null,
    res.filesModified.length > 0 ? `- **Files Modified (${res.filesModified.length})**: ${res.filesModified.map((f) => `\`${f}\``).join(", ")}` : null,
    ""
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

async function runDoctorCheck(cfg) {
  const started = Date.now();
  try {
    const { allowedModels, blockedModels } = await fetchMagpieModels({
      config: cfg,
      forceRefresh: true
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

    return [
      "# Magpie Gateway Bridge — Health & Compliance Check",
      `- **Connection**: ✅ Online (\`${cfg.baseUrl}\`, live ping ${latency}ms, Keep-Alive + TCP_NODELAY + SSE active)`,
      `- **API Key**: \`${maskSecret(cfg.apiKey)}\``,
      `- **Default Model**: \`${cfg.defaultModel}\` (reasoningEffort=\`${cfg.defaultReasoningEffort || "model-default"}\`, serviceTier=\`standard 1x\`)`,
      `- **External Models Ready**: **${allowedModels.length}** across ${providerSummary || "0 providers"}`,
      `- **ToS Protection**: ✅ Active — blocks \`${cfg.tosBlockedProviders.join(", ")}\` (${blockedModels.length} upstream model(s) filtered)`,
      `- **Config Path**: \`${cfg.configPath}\``
    ].join("\n");
  } catch (err) {
    return [
      "# Magpie Gateway Bridge — Health Check Failed",
      `- **Gateway URL**: \`${cfg.baseUrl}\``,
      `- **API Key**: \`${maskSecret(cfg.apiKey)}\``,
      `- **Error**: ${err instanceof Error ? err.message : String(err)}`,
      "",
      "Verify that your local Magpie gateway is running on `http://127.0.0.1:3425` or update `baseUrl` / `apiKey` via `magpie_config`."
    ].join("\n");
  }
}

const TOOL_DEFINITIONS = [
  {
    name: "magpie_list_models",
    description:
      "List external LLM provider models on the local Magpie gateway (0ms SWR cache), including context window, reasoning levels, optional service tiers, modalities, and aliases. Automatically excludes AGY upstream logins.",
    inputSchema: {
      type: "object",
      properties: {
        provider: {
          type: "string",
          description: "Optional provider/group filter, e.g. 'codex', 'cpa', 'ai-studio', or 'auto'."
        },
        search: {
          type: "string",
          description: "Optional case-insensitive keyword filter on model ID or display name."
        },
        onlyReasoning: {
          type: "boolean",
          description: "If true, only list reasoning-capable models."
        },
        refresh: {
          type: "boolean",
          description: "Force a live /v1/models network fetch bypassing the SWR cache."
        }
      }
    }
  },
  {
    name: "magpie_ask",
    description:
      "Call any external provider model on Magpie over pooled keep-alive SSE ('sol', 'astra', 'terra', 'opus', 'sonnet', 'haiku', 'fable', 'flash', or full ID). Leaves native model reasoning effort and 1x standard tier untouched unless explicitly overridden. Pass file paths in 'files' ('path:start-end') instead of pasting files inline.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: {
          type: "string",
          description: "Question, coding prompt, or review instruction to send to the Magpie model."
        },
        model: {
          type: "string",
          description: "Magpie model ID or alias ('sol', 'astra', 'opus', 'flash', etc.)."
        },
        system: {
          type: "string",
          description: "Optional system/developer prompt."
        },
        files: {
          type: "array",
          items: { type: "string" },
          description:
            "Workspace files read concurrently from disk with LRU caching. Supports 'src/foo.ts:10-120' slices and images/audio."
        },
        cwd: {
          type: "string",
          description: "Workspace directory used to resolve relative paths in 'files' and 'saveToFile'."
        },
        reasoningEffort: {
          type: "string",
          enum: ["default", "low", "medium", "high", "xhigh", "max", "ultra", "none"],
          description: "Optional explicit reasoning effort override. Omit to preserve the model's native default effort."
        },
        serviceTier: {
          type: "string",
          enum: ["default", "priority", "ultrafast"],
          description: "Optional speed tier. Omit to use standard 1x usage; only set 'priority'/'ultrafast' when explicitly requested by user (consumes 1.5x-2x quota)."
        },
        endpoint: {
          type: "string",
          enum: ["chat", "responses"],
          description: "Magpie API endpoint (default 'chat' uses SSE streaming)."
        },
        sessionId: {
          type: "string",
          description: "Optional conversation ID to preserve multi-turn context across consecutive calls."
        },
        saveToFile: {
          type: "string",
          description: "Optional file path where the raw model response will be written directly."
        },
        includeReasoning: {
          type: "boolean",
          description: "Include returned reasoning/thinking summary block if provided."
        },
        maxTokens: {
          type: "integer",
          description: "Optional max output tokens."
        },
        temperature: {
          type: "number",
          description: "Optional sampling temperature."
        },
        responseFormat: {
          type: "string",
          enum: ["text", "json"],
          description: "Set to 'json' to request a JSON object response."
        }
      },
      required: ["prompt"]
    }
  },
  {
    name: "magpie_batch",
    description:
      "Execute 2 to 12 independent Magpie prompts/file-reviews concurrently in ONE tool call (eliminating serial tool turns) while preserving each model's native default effort and standard 1x tier unless overridden.",
    inputSchema: {
      type: "object",
      properties: {
        tasks: {
          type: "array",
          items: {
            type: "object",
            properties: {
              name: { type: "string", description: "Short task label." },
              prompt: { type: "string", description: "Prompt for this item." },
              model: { type: "string", description: "Optional per-item model ID or alias." },
              files: { type: "array", items: { type: "string" }, description: "Optional per-item file slices." },
              reasoningEffort: { type: "string", enum: ["default", "low", "medium", "high", "xhigh", "max", "ultra", "none"] },
              serviceTier: { type: "string", enum: ["default", "priority", "ultrafast"] },
              saveToFile: { type: "string" }
            },
            required: ["prompt"]
          },
          description: "1-12 independent Magpie tasks executed concurrently."
        },
        defaultModel: { type: "string", description: "Fallback model for tasks omitting 'model'." },
        system: { type: "string", description: "Optional shared system prompt." },
        cwd: { type: "string", description: "Workspace root for relative file paths." },
        reasoningEffort: { type: "string", enum: ["default", "low", "medium", "high", "xhigh", "max", "ultra", "none"] },
        serviceTier: { type: "string", enum: ["default", "priority", "ultrafast"] },
        concurrency: { type: "integer", description: "Max parallel requests (1-8, default 4)." },
        maxTokens: { type: "integer" }
      },
      required: ["tasks"]
    }
  },
  {
    name: "magpie_council",
    description:
      "Query 2 to 6 external Magpie models concurrently with shared zero-copy disk context preloading to cross-audit code or compare architectures.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: {
          type: "string",
          description: "Shared prompt sent to every model in the council."
        },
        models: {
          type: "array",
          items: { type: "string" },
          description: "2-6 Magpie model IDs or aliases (default: ['codex/gpt-6.2-sol', 'cpa/claude-opus-5-5'])."
        },
        system: {
          type: "string"
        },
        files: {
          type: "array",
          items: { type: "string" },
          description: "Workspace file paths preloaded ONCE concurrently and shared across all council models."
        },
        cwd: {
          type: "string"
        },
        reasoningEffort: {
          type: "string",
          enum: ["default", "low", "medium", "high", "xhigh", "max", "ultra", "none"]
        },
        serviceTier: {
          type: "string",
          enum: ["default", "priority", "ultrafast"]
        },
        maxTokens: {
          type: "integer"
        }
      },
      required: ["prompt"]
    }
  },
  {
    name: "magpie_agent_task",
    description:
      "Run a fast autonomous multi-step tool-calling loop powered by a Magpie model with pre-indexed workspace map, optional seedFiles, parallel tool execution, and read_files_batch.",
    inputSchema: {
      type: "object",
      properties: {
        task: {
          type: "string",
          description: "Clear task instructions and completion criteria for the external Magpie agent."
        },
        model: {
          type: "string",
          description: "Tool-capable Magpie model ID or alias."
        },
        workspaceRoot: {
          type: "string",
          description: "Workspace root directory that strictly confines all file operations."
        },
        seedFiles: {
          type: "array",
          items: { type: "string" },
          description: "Optional known relevant file slices pre-injected into Turn 0 to save a tool round-trip."
        },
        allowWrite: {
          type: "boolean",
          description: "Allow write_file and edit_file inside workspaceRoot (default false = read-only)."
        },
        maxSteps: {
          type: "integer",
          description: "Max tool-calling rounds (1-20, default 8)."
        },
        reasoningEffort: {
          type: "string",
          enum: ["default", "low", "medium", "high", "xhigh", "max", "ultra"]
        },
        serviceTier: {
          type: "string",
          enum: ["default", "priority", "ultrafast"]
        },
        system: {
          type: "string"
        }
      },
      required: ["task"]
    }
  },
  {
    name: "magpie_config",
    description:
      "Check Magpie gateway health ('doctor'), inspect or update persistent gateway settings (baseUrl, apiKey, defaultModel, defaultReasoningEffort, aliases), or manage sessions.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["doctor", "status", "update", "list_sessions", "clear_session"]
        },
        baseUrl: { type: "string" },
        apiKey: { type: "string" },
        defaultModel: { type: "string" },
        defaultReasoningEffort: {
          type: "string",
          enum: ["default", "low", "medium", "high", "xhigh", "max", "ultra"],
          description: "Pass 'default' to clear any override and use each model's native default reasoning effort."
        },
        timeoutMs: { type: "integer" },
        aliases: { type: "object", additionalProperties: { type: "string" } },
        sessionId: { type: "string" }
      }
    }
  }
];

class MagpieMcpServer {
  constructor() {
    this.defaultWorkspaceCwd = null;
    this.useContentLength = false;
    this.nextClientReqId = 1;
    this.pendingClientRequests = new Map();
    this.buffer = Buffer.alloc(0);
  }

  sendRaw(obj) {
    const json = JSON.stringify(obj);
    if (this.useContentLength) {
      const byteLen = Buffer.byteLength(json, "utf8");
      process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
    } else {
      process.stdout.write(`${json}\n`);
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

  async handleToolCall(name, rawArgs = {}) {
    const args = rawArgs && typeof rawArgs === "object" ? rawArgs : {};

    if (name === "magpie_list_models") {
      const cfg = resolveRuntimeConfig();
      const data = await fetchMagpieModels({
        config: cfg,
        forceRefresh: Boolean(args.refresh)
      });
      return formatModelsMarkdown(data, args, cfg);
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
        responseFormat: args.responseFormat
      });
      return formatAskResultMarkdown(res, Boolean(args.includeReasoning));
    }

    if (name === "magpie_batch") {
      const tasks = normalizeObjectArrayArg(args.tasks);
      const batch = await runMagpieBatch({
        tasks,
        defaultModel: args.defaultModel,
        system: args.system,
        cwd: this.resolveEffectiveCwd(args.cwd),
        reasoningEffort: args.reasoningEffort,
        serviceTier: args.serviceTier,
        concurrency: args.concurrency,
        maxTokens: args.maxTokens
      });
      return formatBatchMarkdown(batch);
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
        maxTokens: args.maxTokens
      });
      return formatCouncilMarkdown(council);
    }

    if (name === "magpie_agent_task") {
      if (!args.task || !String(args.task).trim()) {
        throw new Error("'task' is required for magpie_agent_task.");
      }
      const res = await runMagpieAgentTask({
        task: args.task,
        model: args.model,
        workspaceRoot: this.resolveEffectiveCwd(args.workspaceRoot),
        seedFiles: normalizeStringArrayArg(args.seedFiles),
        allowWrite: Boolean(args.allowWrite),
        maxSteps: args.maxSteps,
        reasoningEffort: args.reasoningEffort,
        serviceTier: args.serviceTier,
        system: args.system
      });
      return formatAgentTaskMarkdown(res);
    }

    if (name === "magpie_config") {
      const action = String(args.action || "doctor").trim().toLowerCase();
      if (action === "doctor") {
        return runDoctorCheck(resolveRuntimeConfig());
      }
      if (action === "status") {
        const cfg = resolveRuntimeConfig();
        return [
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
          `- **aliases**: ${Object.entries(cfg.aliases).map(([k, v]) => `\`${k}\`->\`${v}\``).join(", ")}`
        ].join("\n");
      }
      if (action === "update") {
        let parsedAliases = args.aliases;
        if (typeof parsedAliases === "string" && parsedAliases.trim().startsWith("{")) {
          parsedAliases = JSON.parse(parsedAliases);
        }
        const updated = await updateStoredConfig({
          baseUrl: args.baseUrl,
          apiKey: args.apiKey,
          defaultModel: args.defaultModel,
          defaultReasoningEffort: args.defaultReasoningEffort,
          timeoutMs: args.timeoutMs,
          aliases: parsedAliases
        });
        return (
          `Updated configuration in \`${updated.configPath}\`.\n\n` +
          (await runDoctorCheck(updated))
        );
      }
      if (action === "list_sessions") {
        const sessions = await listStoredSessions();
        if (sessions.length === 0) return "No stored multi-turn Magpie sessions.";
        return [
          "# Stored Magpie Sessions",
          ...sessions.map(
            (s) => `- \`${s.sessionId}\` — model: \`${s.lastModel}\`, turns: ${s.turns}, updated: ${s.updatedAt}`
          )
        ].join("\n");
      }
      if (action === "clear_session") {
        if (!args.sessionId) throw new Error("'sessionId' is required when action='clear_session'.");
        const res = await clearStoredSession(args.sessionId);
        return `Cleared Magpie session: \`${res.cleared}\`.`;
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
          capabilities: { tools: {} },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          instructions:
            "Invoke magpie_ask, magpie_batch, magpie_council, or magpie_agent_task directly without reading schema files first. Pass file paths in 'files' and leave reasoningEffort/serviceTier unset unless explicitly requested by the user."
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
        this.sendResult(id, { resources: [] });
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
          const text = await this.handleToolCall(toolName, toolArgs);
          this.sendResult(id, {
            content: [{ type: "text", text }]
          });
        } catch (toolErr) {
          this.sendResult(id, {
            isError: true,
            content: [
              {
                type: "text",
                text: `Magpie Bridge Error (${toolName}): ${
                  toolErr instanceof Error ? toolErr.message : String(toolErr)
                }`
              }
            ]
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
      while (
        leading < this.buffer.length &&
        (this.buffer[leading] === 0x0d || this.buffer[leading] === 0x0a)
      ) {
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

  listen() {
    warmupMagpieGateway();
    process.stdin.on("data", (chunk) => this.feedChunk(chunk));
    process.stdin.on("end", () => process.exit(0));
    process.stdout.on("error", (err) => {
      if (err.code === "EPIPE" || err.code === "EOF" || err.code === "ECONNRESET") {
        process.exit(0);
      }
    });
  }
}

async function runCli(argv) {
  const sub = argv[0] || "help";
  if (sub === "help" || sub === "--help" || sub === "-h") {
    process.stdout.write(
      [
        "magpie-bridge CLI v1.1.1 (low-latency keep-alive SSE + SWR cache)",
        "",
        "Commands:",
        "  node scripts/mcp-server.mjs --cli doctor",
        "  node scripts/mcp-server.mjs --cli models [--provider <name>] [--search <kw>] [--refresh]",
        "  node scripts/mcp-server.mjs --cli ask [--model <id>] [--effort <lvl>] [--tier <priority|ultrafast>] [--file <path>]... [--cwd <dir>] <prompt>",
        "  node scripts/mcp-server.mjs --cli council [--models <m1,m2,...>] [--effort <lvl>] [--tier <priority|ultrafast>] [--file <path>]... <prompt>",
        "  node scripts/mcp-server.mjs --cli agent [--model <id>] [--cwd <dir>] [--seed <path>]... [--write] [--max-steps <n>] [--effort <lvl>] <task>",
        "  node scripts/mcp-server.mjs --cli config [--url <url>] [--key <key>] [--default-model <id>] [--default-effort <lvl|default>]",
        ""
      ].join("\n")
    );
    return 0;
  }

  const server = new MagpieMcpServer();

  if (sub === "doctor") {
    process.stdout.write((await server.handleToolCall("magpie_config", { action: "doctor" })) + "\n");
    return 0;
  }

  if (sub === "models") {
    let provider;
    let search;
    let refresh = false;
    for (let i = 1; i < argv.length; i++) {
      if (argv[i] === "--provider") provider = argv[++i];
      else if (argv[i] === "--search") search = argv[++i];
      else if (argv[i] === "--refresh") refresh = true;
    }
    process.stdout.write(
      (await server.handleToolCall("magpie_list_models", { provider, search, refresh })) + "\n"
    );
    return 0;
  }

  if (sub === "ask") {
    let model;
    let reasoningEffort;
    let serviceTier;
    let cwd;
    let sessionId;
    let saveToFile;
    const files = [];
    const promptParts = [];
    for (let i = 1; i < argv.length; i++) {
      const a = argv[i];
      if (a === "--model" || a === "-m") model = argv[++i];
      else if (a === "--effort" || a === "-e") reasoningEffort = argv[++i];
      else if (a === "--tier") serviceTier = argv[++i];
      else if (a === "--file" || a === "-f") files.push(argv[++i]);
      else if (a === "--cwd") cwd = argv[++i];
      else if (a === "--session") sessionId = argv[++i];
      else if (a === "--out") saveToFile = argv[++i];
      else promptParts.push(a);
    }
    const out = await server.handleToolCall("magpie_ask", {
      model,
      reasoningEffort,
      serviceTier,
      files,
      cwd,
      sessionId,
      saveToFile,
      prompt: promptParts.join(" ")
    });
    process.stdout.write(out + "\n");
    return 0;
  }

  if (sub === "council") {
    let models;
    let reasoningEffort;
    let serviceTier;
    let cwd;
    const files = [];
    const promptParts = [];
    for (let i = 1; i < argv.length; i++) {
      const a = argv[i];
      if (a === "--models" || a === "-m") models = argv[++i];
      else if (a === "--effort" || a === "-e") reasoningEffort = argv[++i];
      else if (a === "--tier") serviceTier = argv[++i];
      else if (a === "--file" || a === "-f") files.push(argv[++i]);
      else if (a === "--cwd") cwd = argv[++i];
      else promptParts.push(a);
    }
    const out = await server.handleToolCall("magpie_council", {
      models,
      reasoningEffort,
      serviceTier,
      files,
      cwd,
      prompt: promptParts.join(" ")
    });
    process.stdout.write(out + "\n");
    return 0;
  }

  if (sub === "agent") {
    let model;
    let workspaceRoot;
    let allowWrite = false;
    let maxSteps;
    let reasoningEffort;
    let serviceTier;
    const seedFiles = [];
    const taskParts = [];
    for (let i = 1; i < argv.length; i++) {
      const a = argv[i];
      if (a === "--model" || a === "-m") model = argv[++i];
      else if (a === "--cwd") workspaceRoot = argv[++i];
      else if (a === "--seed") seedFiles.push(argv[++i]);
      else if (a === "--write") allowWrite = true;
      else if (a === "--max-steps") maxSteps = Number(argv[++i]);
      else if (a === "--effort" || a === "-e") reasoningEffort = argv[++i];
      else if (a === "--tier") serviceTier = argv[++i];
      else taskParts.push(a);
    }
    const out = await server.handleToolCall("magpie_agent_task", {
      model,
      workspaceRoot,
      seedFiles,
      allowWrite,
      maxSteps,
      reasoningEffort,
      serviceTier,
      task: taskParts.join(" ")
    });
    process.stdout.write(out + "\n");
    return 0;
  }

  if (sub === "config") {
    let baseUrl;
    let apiKey;
    let defaultModel;
    let defaultReasoningEffort;
    let hasMutation = false;
    for (let i = 1; i < argv.length; i++) {
      const a = argv[i];
      if (a === "--url") {
        baseUrl = argv[++i];
        hasMutation = true;
      } else if (a === "--key") {
        apiKey = argv[++i];
        hasMutation = true;
      } else if (a === "--default-model") {
        defaultModel = argv[++i];
        hasMutation = true;
      } else if (a === "--default-effort") {
        defaultReasoningEffort = argv[++i];
        hasMutation = true;
      }
    }
    const out = await server.handleToolCall("magpie_config", {
      action: hasMutation ? "update" : "status",
      baseUrl,
      apiKey,
      defaultModel,
      defaultReasoningEffort
    });
    process.stdout.write(out + "\n");
    return 0;
  }

  throw new Error(`Unknown CLI subcommand "${sub}". Run with --cli help.`);
}

if (process.argv[2] === "--cli") {
  runCli(process.argv.slice(3))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 1;
    });
} else if (process.argv.includes("--help") || process.argv.includes("-h")) {
  void runCli(["help"]);
} else {
  const server = new MagpieMcpServer();
  server.listen();
}

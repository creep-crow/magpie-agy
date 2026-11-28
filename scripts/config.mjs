import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const DEFAULT_TOS_BLOCKED_PROVIDERS = [
  "agy",
  "antigravity",
  "google-antigravity",
  "gemini-cli-agy"
];

export const DEFAULT_ALIASES = {
  sol: "auto/gpt-6.2-sol",
  astra: "auto/gpt-6.2-astra",
  terra: "auto/gpt-6.1-terra",
  "codex-sol": "codex/gpt-6.2-sol",
  "codex-astra": "codex/gpt-6.2-astra",
  "codex-terra": "codex/gpt-6.1-terra",
  opus: "cpa/claude-opus-5-5",
  sonnet: "cpa/claude-sonnet-5-5",
  haiku: "cpa/claude-haiku-5-5",
  fable: "cpa/claude-fable-5-2",
  flash: "ai-studio/gemini-4-hydrogen"
};

export const DEFAULT_CONFIG = {
  baseUrl: "http://127.0.0.1:3425",
  apiKey: "magpie",
  defaultModel: "auto/gpt-6.2-sol",
  // Empty string = keep each model's native default reasoning effort untouched unless explicitly specified
  defaultReasoningEffort: "",
  stream: true,
  autoFallback: true,
  timeoutMs: 180000,
  tosBlockedProviders: DEFAULT_TOS_BLOCKED_PROVIDERS,
  aliases: DEFAULT_ALIASES
};

// Mtime-keyed config cache so hot-path calls avoid synchronous disk reads + JSON.parse
let cachedCfgFile = {
  path: "",
  mtimeMs: -1,
  data: {}
};

export function resolveDataDir(env = process.env) {
  const pluginData = env.PLUGIN_DATA?.trim();
  if (pluginData) {
    return path.resolve(pluginData);
  }
  const customDir = env.MAGPIE_BRIDGE_DATA_DIR?.trim();
  if (customDir) {
    return path.resolve(customDir);
  }
  const home =
    process.platform === "win32"
      ? env.USERPROFILE || env.HOME || os.homedir()
      : env.HOME || env.USERPROFILE || os.homedir();
  return path.join(home, ".gemini", "cache", "magpie-bridge");
}

export function getConfigFilePath(env = process.env) {
  return path.join(resolveDataDir(env), "config.json");
}

export function getModelsCacheFilePath(env = process.env) {
  return path.join(resolveDataDir(env), "models-cache.json");
}

export function getSessionsDir(env = process.env) {
  return path.join(resolveDataDir(env), "sessions");
}

export function normalizeBaseUrl(rawUrl) {
  const trimmed = String(rawUrl || DEFAULT_CONFIG.baseUrl).trim().replace(/\/+$/, "");
  if (trimmed.endsWith("/v1")) {
    return trimmed.slice(0, -3);
  }
  return trimmed;
}

export function readStoredConfigSync(env = process.env) {
  const cfgPath = getConfigFilePath(env);
  try {
    const st = fs.statSync(cfgPath);
    if (cachedCfgFile.path === cfgPath && cachedCfgFile.mtimeMs === st.mtimeMs) {
      return cachedCfgFile.data;
    }
    const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    const valid = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    cachedCfgFile = { path: cfgPath, mtimeMs: st.mtimeMs, data: valid };
    return valid;
  } catch {
    return {};
  }
}

export function resolveRuntimeConfig(overrides = {}, env = process.env) {
  const stored = readStoredConfigSync(env);

  const envBlocked = env.MAGPIE_EXCLUDE_PROVIDERS
    ? env.MAGPIE_EXCLUDE_PROVIDERS.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)
    : null;

  const baseBlocked = Array.isArray(stored.tosBlockedProviders)
    ? stored.tosBlockedProviders
    : DEFAULT_TOS_BLOCKED_PROVIDERS;

  const mergedBlocked = Array.from(
    new Set([
      ...DEFAULT_TOS_BLOCKED_PROVIDERS,
      ...(envBlocked || baseBlocked).map((s) => String(s).trim().toLowerCase()).filter(Boolean)
    ])
  );

  const mergedAliases = {
    ...DEFAULT_ALIASES,
    ...(stored.aliases && typeof stored.aliases === "object" ? stored.aliases : {}),
    ...(overrides.aliases && typeof overrides.aliases === "object" ? overrides.aliases : {})
  };

  const rawTimeout =
    overrides.timeoutMs ??
    (env.MAGPIE_TIMEOUT_MS ? Number(env.MAGPIE_TIMEOUT_MS) : undefined) ??
    stored.timeoutMs ??
    DEFAULT_CONFIG.timeoutMs;
  const timeoutMs = Number.isFinite(rawTimeout)
    ? Math.max(5000, Math.min(600000, Math.round(rawTimeout)))
    : DEFAULT_CONFIG.timeoutMs;

  const rawEffort =
    overrides.defaultReasoningEffort ??
    env.MAGPIE_DEFAULT_EFFORT ??
    stored.defaultReasoningEffort ??
    DEFAULT_CONFIG.defaultReasoningEffort;
  const normalizedEffort = String(rawEffort || "").trim().toLowerCase();

  return {
    baseUrl: normalizeBaseUrl(overrides.baseUrl || env.MAGPIE_BASE_URL || stored.baseUrl || DEFAULT_CONFIG.baseUrl),
    apiKey: String(overrides.apiKey ?? env.MAGPIE_API_KEY ?? stored.apiKey ?? DEFAULT_CONFIG.apiKey),
    defaultModel: String(
      overrides.defaultModel || env.MAGPIE_DEFAULT_MODEL || stored.defaultModel || DEFAULT_CONFIG.defaultModel
    ).trim(),
    defaultReasoningEffort:
      normalizedEffort === "default" || normalizedEffort === "auto" ? "" : normalizedEffort,
    stream: overrides.stream ?? stored.stream ?? DEFAULT_CONFIG.stream,
    autoFallback: overrides.autoFallback ?? stored.autoFallback ?? DEFAULT_CONFIG.autoFallback,
    timeoutMs,
    tosBlockedProviders: mergedBlocked,
    aliases: mergedAliases,
    configPath: getConfigFilePath(env),
    modelsCachePath: getModelsCacheFilePath(env),
    dataDir: resolveDataDir(env)
  };
}

export async function updateStoredConfig(patch = {}, env = process.env) {
  const current = readStoredConfigSync(env);
  const next = { ...current };

  if (patch.baseUrl !== undefined) {
    next.baseUrl = normalizeBaseUrl(patch.baseUrl);
  }
  if (patch.apiKey !== undefined && String(patch.apiKey).trim() !== "") {
    next.apiKey = String(patch.apiKey).trim();
  }
  if (patch.defaultModel !== undefined && String(patch.defaultModel).trim() !== "") {
    next.defaultModel = String(patch.defaultModel).trim();
  }
  if (patch.defaultReasoningEffort !== undefined) {
    const val = String(patch.defaultReasoningEffort).trim().toLowerCase();
    if (!val || val === "default" || val === "auto") {
      delete next.defaultReasoningEffort;
    } else {
      next.defaultReasoningEffort = val;
    }
  }
  if (patch.timeoutMs !== undefined && Number.isFinite(Number(patch.timeoutMs))) {
    next.timeoutMs = Math.max(5000, Math.min(600000, Math.round(Number(patch.timeoutMs))));
  }
  if (patch.aliases && typeof patch.aliases === "object" && !Array.isArray(patch.aliases)) {
    next.aliases = {
      ...(current.aliases && typeof current.aliases === "object" ? current.aliases : {}),
      ...patch.aliases
    };
    for (const [k, v] of Object.entries(next.aliases)) {
      if (v === null || v === "") {
        delete next.aliases[k];
      }
    }
  }
  if (Array.isArray(patch.extraBlockedProviders)) {
    next.tosBlockedProviders = Array.from(
      new Set([
        ...DEFAULT_TOS_BLOCKED_PROVIDERS,
        ...patch.extraBlockedProviders.map((s) => String(s).trim().toLowerCase()).filter(Boolean)
      ])
    );
  }

  // Ensure legacy fast-tier keys are cleaned up if present
  delete next.preferFastTier;
  delete next.defaultSpeedProfile;

  const cfgPath = getConfigFilePath(env);
  await fsp.mkdir(path.dirname(cfgPath), { recursive: true });
  await fsp.writeFile(cfgPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  cachedCfgFile = { path: "", mtimeMs: -1, data: {} };
  return resolveRuntimeConfig({}, env);
}

export function maskSecret(secret) {
  const s = String(secret || "");
  if (!s) return "(empty)";
  if (s.length <= 4) return `${s[0]}***`;
  if (s.length <= 8) return `${s.slice(0, 2)}***${s.slice(-1)}`;
  return `${s.slice(0, 3)}...${s.slice(-3)}`;
}

export function isTosBlockedModel(modelObjOrId, blockedProviders = DEFAULT_TOS_BLOCKED_PROVIDERS) {
  const blocked = new Set(blockedProviders.map((p) => String(p).toLowerCase()));
  if (typeof modelObjOrId === "string") {
    const lower = modelObjOrId.trim().toLowerCase();
    const prefix = lower.includes("/") ? lower.split("/")[0] : "";
    return blocked.has(lower) || (prefix !== "" && blocked.has(prefix));
  }
  if (modelObjOrId && typeof modelObjOrId === "object") {
    const id = String(modelObjOrId.id || "").trim().toLowerCase();
    const prefix = id.includes("/") ? id.split("/")[0] : "";
    const owner = String(modelObjOrId.owned_by || "").trim().toLowerCase();
    return blocked.has(owner) || (prefix !== "" && blocked.has(prefix));
  }
  return false;
}

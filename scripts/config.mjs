import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readJsonFileWithRecoverySync, updateJsonFileLocked } from "./json-store.mjs";
import { assertOptionalCommandList, DEFAULT_DENIED_COMMANDS } from "./shell-policy.mjs";

export { DEFAULT_DENIED_COMMANDS };

export const DEFAULT_TOS_BLOCKED_PROVIDERS = ["agy", "antigravity", "google-antigravity", "gemini-cli-agy"];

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
  flash: "ai-studio/gemini-4-hydrogen",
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
  maxContextBytes: 180_000,
  maxSessionHistoryBytes: 256 * 1024,
  maxAgentHistoryBytes: 512 * 1024,
  tosBlockedProviders: DEFAULT_TOS_BLOCKED_PROVIDERS,
  allowedCommands: [],
  deniedCommands: [...DEFAULT_DENIED_COMMANDS],
  aliases: DEFAULT_ALIASES,
};

// Mtime/size/ino-keyed config cache so hot-path calls avoid synchronous disk reads + JSON.parse
let cachedCfgFile = {
  path: "",
  mtimeMs: -1,
  size: -1,
  ino: -1,
  data: {},
};

function isValidConfigObject(val) {
  return val !== null && typeof val === "object" && !Array.isArray(val);
}

function clearConfigCache() {
  cachedCfgFile = {
    path: "",
    mtimeMs: -1,
    size: -1,
    ino: -1,
    data: {},
  };
}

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

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);
const ALLOWED_PROTOCOLS = new Set(["http:", "https:"]);

function stripIpv6Brackets(hostname) {
  return String(hostname || "")
    .trim()
    .replace(/^\[|\]$/g, "")
    .toLowerCase();
}

export function isLoopbackHost(hostname) {
  return LOOPBACK_HOSTS.has(stripIpv6Brackets(hostname));
}

export function parseAllowedHosts(env = process.env) {
  const raw = String(env?.MAGPIE_ALLOWED_HOSTS || "");
  if (!raw.trim()) return new Set();
  const allowed = new Set();
  for (const part of raw.split(",")) {
    const trimmed = part.trim().toLowerCase();
    if (!trimmed || trimmed === "*" || /\s/.test(trimmed) || trimmed.includes("://")) {
      continue;
    }
    allowed.add(trimmed);
    const bare = stripIpv6Brackets(trimmed);
    if (bare) allowed.add(bare);
  }
  return allowed;
}

export function validateGatewayUrl(rawUrl, env = process.env) {
  const input = String(rawUrl ?? "").trim();
  if (!input) {
    throw new Error("Invalid Magpie gateway URL: value must be a non-empty http:// or https:// URL.");
  }

  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    throw new Error("Invalid Magpie gateway URL: failed to parse URL.");
  }

  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(
      `Invalid Magpie gateway URL: protocol "${parsed.protocol}" is not allowed (only http: and https: are supported).`,
    );
  }

  if (parsed.username || parsed.password) {
    const hostInfo = parsed.host ? ` for host "${parsed.host}"` : "";
    throw new Error(`Invalid Magpie gateway URL${hostInfo}: embedded credentials are not allowed.`);
  }

  const bareHostname = stripIpv6Brackets(parsed.hostname);
  const hostWithPort = parsed.host.toLowerCase();
  if (!bareHostname) {
    throw new Error("Invalid Magpie gateway URL: hostname is required.");
  }

  if (!isLoopbackHost(bareHostname)) {
    const allowedHosts = parseAllowedHosts(env);
    if (!allowedHosts.has(bareHostname) && !allowedHosts.has(hostWithPort)) {
      throw new Error(
        `Blocked non-loopback Magpie gateway host "${parsed.hostname}". ` +
          `Only loopback hosts (127.0.0.1, ::1, localhost) are allowed by default; ` +
          `add "${parsed.hostname}" to MAGPIE_ALLOWED_HOSTS to explicitly allow it.`,
      );
    }
  }

  return parsed;
}

export function normalizeBaseUrl(rawUrl, env = process.env) {
  const candidate =
    rawUrl === undefined || rawUrl === null || String(rawUrl).trim() === ""
      ? DEFAULT_CONFIG.baseUrl
      : String(rawUrl).trim();
  const parsed = validateGatewayUrl(candidate, env);
  if (parsed.search || parsed.hash) {
    const hostInfo = parsed.host ? ` for host "${parsed.host}"` : "";
    throw new Error(`Invalid Magpie gateway baseUrl${hostInfo}: query strings and fragments are not allowed.`);
  }
  let pathname = parsed.pathname.replace(/\/+$/, "");
  if (pathname === "/v1" || pathname.endsWith("/v1")) {
    pathname = pathname.slice(0, -3).replace(/\/+$/, "");
  }
  return `${parsed.origin}${pathname}`;
}

function tryGetNormalizedOrigin(rawUrl, env = process.env) {
  try {
    return new URL(normalizeBaseUrl(rawUrl, env)).origin;
  } catch {
    return null;
  }
}

export function readStoredConfigSync(env = process.env) {
  const cfgPath = getConfigFilePath(env);
  let st;
  try {
    st = fs.statSync(cfgPath);
  } catch (err) {
    if (err?.code === "ENOENT") {
      if (cachedCfgFile.path === cfgPath) {
        clearConfigCache();
      }
      return {};
    }
    throw err;
  }

  if (
    cachedCfgFile.path === cfgPath &&
    cachedCfgFile.mtimeMs === st.mtimeMs &&
    cachedCfgFile.size === st.size &&
    cachedCfgFile.ino === st.ino
  ) {
    return cachedCfgFile.data;
  }

  const loaded = readJsonFileWithRecoverySync(cfgPath, {
    validate: isValidConfigObject,
    fallback: () => ({}),
  });
  const data = loaded.data;
  try {
    const latestStat = loaded.status === "recovered" ? fs.statSync(cfgPath) : st;
    cachedCfgFile = {
      path: cfgPath,
      mtimeMs: latestStat.mtimeMs,
      size: latestStat.size,
      ino: latestStat.ino,
      data,
    };
  } catch {
    clearConfigCache();
  }
  return data;
}

export function resolveRuntimeConfig(overrides = {}, env = process.env) {
  const stored = readStoredConfigSync(env);

  const envBlocked = env.MAGPIE_EXCLUDE_PROVIDERS
    ? env.MAGPIE_EXCLUDE_PROVIDERS.split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
    : null;

  const baseBlocked = Array.isArray(stored.tosBlockedProviders)
    ? stored.tosBlockedProviders
    : DEFAULT_TOS_BLOCKED_PROVIDERS;

  const mergedBlocked = Array.from(
    new Set([
      ...DEFAULT_TOS_BLOCKED_PROVIDERS,
      ...(envBlocked || baseBlocked).map((s) => String(s).trim().toLowerCase()).filter(Boolean),
    ]),
  );

  const mergedAliases = {
    ...DEFAULT_ALIASES,
    ...(stored.aliases && typeof stored.aliases === "object" ? stored.aliases : {}),
    ...(overrides.aliases && typeof overrides.aliases === "object" ? overrides.aliases : {}),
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
  const normalizedEffort = String(rawEffort || "")
    .trim()
    .toLowerCase();

  const baseUrl = normalizeBaseUrl(
    overrides.baseUrl || env.MAGPIE_BASE_URL || stored.baseUrl || DEFAULT_CONFIG.baseUrl,
    env,
  );
  const effectiveUrl = new URL(baseUrl);
  const effectiveOrigin = effectiveUrl.origin;

  const envApiKey =
    env.MAGPIE_API_KEY !== undefined && String(env.MAGPIE_API_KEY).trim() !== ""
      ? String(env.MAGPIE_API_KEY).trim()
      : null;
  const storedApiKey =
    stored.apiKey !== undefined && String(stored.apiKey).trim() !== "" ? String(stored.apiKey).trim() : null;

  let resolvedApiKey = "";
  if (overrides.apiKey !== undefined) {
    resolvedApiKey = String(overrides.apiKey);
  } else if (envApiKey !== null) {
    const envOrigin = tryGetNormalizedOrigin(env.MAGPIE_BASE_URL || DEFAULT_CONFIG.baseUrl, env);
    if (envOrigin && envOrigin === effectiveOrigin) {
      resolvedApiKey = envApiKey;
    }
  } else if (storedApiKey !== null) {
    const storedOrigin =
      typeof stored.apiKeyOrigin === "string" && stored.apiKeyOrigin.trim()
        ? stored.apiKeyOrigin.trim()
        : tryGetNormalizedOrigin(stored.baseUrl || DEFAULT_CONFIG.baseUrl, env);
    if (storedOrigin && storedOrigin === effectiveOrigin) {
      resolvedApiKey = storedApiKey;
    }
  } else if (isLoopbackHost(effectiveUrl.hostname)) {
    resolvedApiKey = DEFAULT_CONFIG.apiKey;
  }

  const resolvePositiveIntBudget = (overrideVal, envKey, storedVal, fallback, minVal = 1024) => {
    const raw =
      overrideVal !== undefined
        ? Number(overrideVal)
        : env[envKey] !== undefined && String(env[envKey]).trim() !== ""
          ? Number(env[envKey])
          : storedVal !== undefined
            ? Number(storedVal)
            : fallback;
    return Number.isFinite(raw) && raw > 0 ? Math.max(minVal, Math.round(raw)) : fallback;
  };

  const maxContextBytes = resolvePositiveIntBudget(
    overrides.maxContextBytes,
    "MAGPIE_MAX_CONTEXT_BYTES",
    stored.maxContextBytes,
    DEFAULT_CONFIG.maxContextBytes,
    2048,
  );
  const maxSessionHistoryBytes = resolvePositiveIntBudget(
    overrides.maxSessionHistoryBytes,
    "MAGPIE_MAX_SESSION_HISTORY_BYTES",
    stored.maxSessionHistoryBytes,
    DEFAULT_CONFIG.maxSessionHistoryBytes,
    1024,
  );
  const maxAgentHistoryBytes = resolvePositiveIntBudget(
    overrides.maxAgentHistoryBytes,
    "MAGPIE_MAX_AGENT_HISTORY_BYTES",
    stored.maxAgentHistoryBytes,
    DEFAULT_CONFIG.maxAgentHistoryBytes,
    1024,
  );

  const parseEnvCommandList = (envVal) => {
    if (envVal === undefined) return undefined;
    const raw = String(envVal).trim();
    if (!raw) return [];
    return raw
      .split(/[\r\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  };

  const allowedCommands =
    overrides.allowedCommands !== undefined
      ? assertOptionalCommandList(overrides.allowedCommands, "allowedCommands")
      : env.MAGPIE_ALLOWED_COMMANDS !== undefined
        ? parseEnvCommandList(env.MAGPIE_ALLOWED_COMMANDS)
        : Array.isArray(stored.allowedCommands)
          ? assertOptionalCommandList(stored.allowedCommands, "allowedCommands")
          : [...DEFAULT_CONFIG.allowedCommands];

  const deniedCommands =
    overrides.deniedCommands !== undefined
      ? assertOptionalCommandList(overrides.deniedCommands, "deniedCommands")
      : env.MAGPIE_DENIED_COMMANDS !== undefined
        ? parseEnvCommandList(env.MAGPIE_DENIED_COMMANDS)
        : Array.isArray(stored.deniedCommands)
          ? assertOptionalCommandList(stored.deniedCommands, "deniedCommands")
          : [...DEFAULT_CONFIG.deniedCommands];

  return {
    baseUrl,
    apiKey: resolvedApiKey,
    defaultModel: String(
      overrides.defaultModel || env.MAGPIE_DEFAULT_MODEL || stored.defaultModel || DEFAULT_CONFIG.defaultModel,
    ).trim(),
    defaultReasoningEffort: normalizedEffort === "default" || normalizedEffort === "auto" ? "" : normalizedEffort,
    stream: overrides.stream ?? stored.stream ?? DEFAULT_CONFIG.stream,
    autoFallback: overrides.autoFallback ?? stored.autoFallback ?? DEFAULT_CONFIG.autoFallback,
    timeoutMs,
    maxContextBytes,
    maxSessionHistoryBytes,
    maxAgentHistoryBytes,
    tosBlockedProviders: mergedBlocked,
    allowedCommands,
    deniedCommands,
    aliases: mergedAliases,
    configPath: getConfigFilePath(env),
    modelsCachePath: getModelsCacheFilePath(env),
    dataDir: resolveDataDir(env),
  };
}

export async function updateStoredConfig(patch = {}, env = process.env) {
  const cfgPath = getConfigFilePath(env);
  await updateJsonFileLocked(
    cfgPath,
    (current) => {
      const next = { ...current };

      const prevOrigin = tryGetNormalizedOrigin(current.baseUrl || DEFAULT_CONFIG.baseUrl, env);
      let nextOrigin = prevOrigin;

      if (patch.baseUrl !== undefined) {
        next.baseUrl = normalizeBaseUrl(patch.baseUrl, env);
        nextOrigin = new URL(next.baseUrl).origin;
      }

      const hasNewApiKey = patch.apiKey !== undefined && String(patch.apiKey).trim() !== "";
      if (hasNewApiKey) {
        next.apiKey = String(patch.apiKey).trim();
        if (nextOrigin) {
          next.apiKeyOrigin = nextOrigin;
        }
      } else if (
        (patch.baseUrl !== undefined && nextOrigin !== prevOrigin) ||
        (typeof current.apiKeyOrigin === "string" &&
          current.apiKeyOrigin.trim() &&
          nextOrigin &&
          current.apiKeyOrigin.trim() !== nextOrigin)
      ) {
        delete next.apiKey;
        delete next.apiKeyOrigin;
      } else if (next.apiKey !== undefined && !next.apiKeyOrigin && nextOrigin) {
        next.apiKeyOrigin = nextOrigin;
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
          ...patch.aliases,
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
            ...patch.extraBlockedProviders.map((s) => String(s).trim().toLowerCase()).filter(Boolean),
          ]),
        );
      }
      if (patch.allowedCommands !== undefined) {
        next.allowedCommands = assertOptionalCommandList(patch.allowedCommands, "allowedCommands");
      }
      if (patch.deniedCommands !== undefined) {
        next.deniedCommands = assertOptionalCommandList(patch.deniedCommands, "deniedCommands");
      }

      // Ensure legacy fast-tier keys are cleaned up if present
      delete next.preferFastTier;
      delete next.defaultSpeedProfile;

      return next;
    },
    {
      validate: isValidConfigObject,
      fallback: () => ({}),
    },
  );
  clearConfigCache();
  return resolveRuntimeConfig({}, env);
}

export function maskSecret(secret) {
  const s = String(secret || "");
  if (!s) return "(empty)";
  if (s.length <= 4) return `${s[0]}***`;
  if (s.length <= 8) return `${s.slice(0, 2)}***${s.slice(-1)}`;
  return `${s.slice(0, 3)}...${s.slice(-3)}`;
}

export function normalizeBlockedProviders(blockedProviders = DEFAULT_TOS_BLOCKED_PROVIDERS) {
  const source = Array.isArray(blockedProviders) ? blockedProviders : DEFAULT_TOS_BLOCKED_PROVIDERS;
  return Array.from(
    new Set(
      source
        .map((p) =>
          String(p ?? "")
            .trim()
            .toLowerCase(),
        )
        .filter(Boolean),
    ),
  ).sort();
}

export function isTosBlockedModel(modelObjOrId, blockedProviders = DEFAULT_TOS_BLOCKED_PROVIDERS) {
  const blocked = new Set(normalizeBlockedProviders(blockedProviders));
  if (typeof modelObjOrId === "string") {
    const lower = modelObjOrId.trim().toLowerCase();
    const prefix = lower.includes("/") ? lower.split("/")[0] : "";
    return blocked.has(lower) || (prefix !== "" && blocked.has(prefix));
  }
  if (modelObjOrId && typeof modelObjOrId === "object") {
    const id = String(modelObjOrId.id || "")
      .trim()
      .toLowerCase();
    const prefix = id.includes("/") ? id.split("/")[0] : "";
    const owner = String(modelObjOrId.owned_by || "")
      .trim()
      .toLowerCase();
    return blocked.has(owner) || (prefix !== "" && blocked.has(prefix));
  }
  return false;
}

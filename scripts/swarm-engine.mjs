import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import {
  assertOptionalBoolean,
  canonicalizeExistingPath,
  createMagpieAgentActor,
  walkWorkspaceFiles,
} from "./agent-loop.mjs";
import { mapWithConcurrency } from "./concurrency.mjs";
import { resolveDataDir, resolveRuntimeConfig } from "./config.mjs";
import { withJsonFileLock } from "./json-store.mjs";
import { fetchMagpieModels, resolveModelSelection } from "./magpie-client.mjs";
import { createMetadataIndex, writeJsonAtomic } from "./metadata-index.mjs";
import { assertOptionalCommandList, assertVerifyCommandAllowed, resolveShellPolicy } from "./shell-policy.mjs";
import {
  aggregateUsageSummaries,
  assertOptionalMaxBudgetUsd,
  buildWorkerTokensFromUsage,
  formatUsd,
} from "./usage-accounting.mjs";
import { loadWorkspaceRules } from "./workspace-rules.mjs";
import {
  cleanupSwarmWorktrees,
  createWorkerWorktree,
  detectGitRepo,
  getWorkerWorktreeBranch,
  getWorktreeSummary,
  mergeSwarmWorktrees,
  previewSwarmWorktrees,
  snapshotWorkerWorktree,
} from "./worktree-manager.mjs";

const VALID_ROLES = new Set(["author", "verifier", "researcher"]);
const VALID_KINDS = new Set(["brief", "message", "handoff", "review", "fix_request", "done", "system"]);
const DEFAULT_MAX_WAKEUPS = 6;
const DEFAULT_MAX_BOARD_MESSAGES = 80;
const DEFAULT_WAIT_TIMEOUT_SEC = 480;
const MAX_RECENT_TERMINAL_SNAPSHOTS = 16;
const MAX_RECENT_RECOVERABLE_RUNTIMES = 8;
const DEFAULT_STOP_DRAIN_TIMEOUT_MS = 5000;
const DEFAULT_PROGRESS_PERSIST_INTERVAL_MS = 1000;
const TERMINAL_SWARM_STATUSES = new Set(["completed", "failed", "stopped"]);

// In-memory store for live running swarms (evicted once terminal persistence settles)
const activeSwarms = new Map();

// Bounded LRU of plain snapshots for recently settled terminal swarms so immediate
// post-terminal delta polls remain lightweight without retaining runtime/actor histories
const recentTerminalSnapshots = new Map();

// Bounded LRU of recently settled recoverable (completed/failed) runtimes evicted from
// activeSwarms so follow-up wakeups (postToMagpieSwarm) and retries (retryFailedWorkers)
// can promote them back into activeSwarms without unbounded memory growth
const recentRecoverableRuntimes = new Map();

// Per-file in-flight deduplication for dead-owner disk reconciliation
const reconcileInFlight = new Map();

// Per-swarm in-flight serialization for worktree merges
const worktreeMergeInFlight = new Map();

/**
 * Checks whether an OS process with the given PID is still alive using standard
 * Node.js `process.kill(pid, 0)` semantics (treats EPERM as alive, ESRCH as dead).
 */
export function isProcessAlive(pid, killFn = process.kill) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    killFn(pid, 0);
    return true;
  } catch (err) {
    if (err && err.code === "EPERM") return true;
    return false;
  }
}

function getTerminalCacheKey(dataDir, swarmId) {
  return `${dataDir}::${swarmId}`;
}

function rememberRecentTerminalSnapshot(dataDir, snap) {
  if (!dataDir || !snap?.swarmId) return;
  const key = getTerminalCacheKey(dataDir, snap.swarmId);
  if (recentTerminalSnapshots.has(key)) {
    recentTerminalSnapshots.delete(key);
  }
  recentTerminalSnapshots.set(key, snap);
  while (recentTerminalSnapshots.size > MAX_RECENT_TERMINAL_SNAPSHOTS) {
    const oldestKey = recentTerminalSnapshots.keys().next().value;
    if (oldestKey === undefined) break;
    recentTerminalSnapshots.delete(oldestKey);
  }
}

function updateRecentTerminalSnapshotIfCached(dataDir, snap) {
  if (!dataDir || !snap?.swarmId) return;
  const key = getTerminalCacheKey(dataDir, snap.swarmId);
  if (recentTerminalSnapshots.has(key)) {
    rememberRecentTerminalSnapshot(dataDir, snap);
  }
}

function getRecentTerminalSnapshot(dataDir, swarmId) {
  const key = getTerminalCacheKey(dataDir, swarmId);
  const snap = recentTerminalSnapshots.get(key);
  if (!snap) return null;
  // Refresh LRU order
  recentTerminalSnapshots.delete(key);
  recentTerminalSnapshots.set(key, snap);
  return snap;
}

function releaseRuntimeResources(runtime) {
  if (!runtime) return;
  clearPersistTimer(runtime);
  runtime._evicted = true;
  for (const w of runtime.workers || []) {
    w.actor = null;
    w.inbox = [];
  }
}

function rememberRecentRecoverableRuntime(runtime) {
  if (!runtime?.dataDir || !runtime.swarmId) return;
  const key = getTerminalCacheKey(runtime.dataDir, runtime.swarmId);
  if (recentRecoverableRuntimes.has(key)) {
    recentRecoverableRuntimes.delete(key);
  }
  recentRecoverableRuntimes.set(key, runtime);
  while (recentRecoverableRuntimes.size > MAX_RECENT_RECOVERABLE_RUNTIMES) {
    const oldestKey = recentRecoverableRuntimes.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = recentRecoverableRuntimes.get(oldestKey);
    recentRecoverableRuntimes.delete(oldestKey);
    if (oldest && activeSwarms.get(oldest.swarmId) !== oldest) {
      releaseRuntimeResources(oldest);
    }
  }
}

function peekRecentRecoverableRuntime(dataDir, swarmId) {
  const key = getTerminalCacheKey(dataDir, swarmId);
  const runtime = recentRecoverableRuntimes.get(key);
  if (!runtime || runtime._evicted) {
    recentRecoverableRuntimes.delete(key);
    return null;
  }
  return runtime;
}

function hasLiveRecoverableRuntime(dataDir, swarmId) {
  const active = activeSwarms.get(swarmId);
  if (active && active.dataDir === dataDir && !active._evicted && !isSwarmStopped(active)) {
    return true;
  }
  const recent = peekRecentRecoverableRuntime(dataDir, swarmId);
  return Boolean(recent && !isSwarmStopped(recent));
}

function isRuntimeRetryableLive(dataDir, swarmId) {
  const active = activeSwarms.get(swarmId);
  if (active && active.dataDir === dataDir) {
    return (
      active.status === "failed" &&
      !active._evicted &&
      !active._retryInProgress &&
      !active._mergeInProgress &&
      !active.partialMergeFinalized &&
      !isSwarmStopped(active)
    );
  }
  const recent = peekRecentRecoverableRuntime(dataDir, swarmId);
  return Boolean(
    recent &&
      recent.status === "failed" &&
      !recent._retryInProgress &&
      !recent._mergeInProgress &&
      !recent.partialMergeFinalized &&
      !isSwarmStopped(recent),
  );
}

// ---------------------------------------------------------------------------
// Cross-process live runtime IPC (loopback HTTP + per-process bearer token)
// Allows standalone CLI commands (e.g. `swarm-retry`) in a separate process
// to reach the live process holding an active or recent-recoverable swarm
// runtime, while never auto-executing disk-only historical swarms.
// ---------------------------------------------------------------------------
const RUNTIME_IPC_DIRNAME = "runtime-ipc";
const RUNTIME_IPC_FILE_PREFIX = "ipc-";
const RUNTIME_IPC_MAX_BODY_BYTES = 64 * 1024;
const RUNTIME_IPC_RETRY_TIMEOUT_MS = 10_000;
const RUNTIME_IPC_MERGE_TIMEOUT_MS = 30_000;
const RUNTIME_IPC_PROBE_TIMEOUT_MS = 1500;
const RUNTIME_IPC_DESCRIPTOR_CONCURRENCY = 16;
const RUNTIME_IPC_PROBE_CONCURRENCY = 8;

let runtimeIpcServer = null;
let runtimeIpcPort = null;
let runtimeIpcToken = null;
let runtimeIpcStartedAt = null;
let runtimeIpcStartPromise = null;
const registeredIpcDataDirs = new Map(); // dataDir -> descriptorFilePath
let runtimeIpcExitHookInstalled = false;

function getRuntimeIpcDir(dataDir) {
  return path.join(dataDir, RUNTIME_IPC_DIRNAME);
}

function getRuntimeIpcDescriptorPath(dataDir, pid = process.pid) {
  return path.join(getRuntimeIpcDir(dataDir), `${RUNTIME_IPC_FILE_PREFIX}${pid}.json`);
}

function verifyIpcAuthorization(authHeader, expectedToken) {
  if (typeof authHeader !== "string" || typeof expectedToken !== "string" || !expectedToken) {
    return false;
  }
  const prefix = "Bearer ";
  if (!authHeader.startsWith(prefix)) return false;
  const provided = authHeader.slice(prefix.length).trim();
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expectedToken, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function cleanupRuntimeIpcDescriptorsSync() {
  for (const descriptorPath of registeredIpcDataDirs.values()) {
    try {
      fs.rmSync(descriptorPath, { force: true });
    } catch {
      // ignore cleanup errors on exit
    }
  }
  registeredIpcDataDirs.clear();
}

function readJsonRequestBody(req, maxBytes = RUNTIME_IPC_MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    req.on("data", (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        reject(new Error("Request body too large."));
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Invalid JSON body."));
      }
    });
    req.on("error", reject);
  });
}

function sendJsonResponse(res, statusCode, payload) {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

async function handleRuntimeIpcRequest(req, res) {
  if (!verifyIpcAuthorization(req.headers.authorization, runtimeIpcToken)) {
    sendJsonResponse(res, 401, { ok: false, error: "Unauthorized" });
    return;
  }

  if (req.method !== "POST") {
    sendJsonResponse(res, 405, { ok: false, error: "Method not allowed" });
    return;
  }

  let body;
  try {
    body = await readJsonRequestBody(req);
  } catch (err) {
    sendJsonResponse(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
    return;
  }

  const reqDataDir = typeof body?.dataDir === "string" ? path.resolve(body.dataDir) : "";
  if (!reqDataDir || !registeredIpcDataDirs.has(reqDataDir)) {
    sendJsonResponse(res, 404, {
      ok: false,
      code: "DATADIR_NOT_REGISTERED",
      error: "Data directory not owned by this process.",
    });
    return;
  }

  let safeId;
  try {
    safeId = sanitizeSwarmId(body?.swarmId);
  } catch (err) {
    sendJsonResponse(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
    return;
  }

  const reqPath = String(req.url || "").split("?")[0];
  if (reqPath === "/swarm/live-status") {
    sendJsonResponse(res, 200, {
      ok: true,
      hasLiveRuntime: hasLiveRecoverableRuntime(reqDataDir, safeId),
      canRetryLive: isRuntimeRetryableLive(reqDataDir, safeId),
    });
    return;
  }

  if (reqPath === "/swarm/retry") {
    if (!hasLiveRecoverableRuntime(reqDataDir, safeId)) {
      sendJsonResponse(res, 404, {
        ok: false,
        code: "RUNTIME_NOT_FOUND",
        error: `Swarm "${safeId}" runtime is not held by this process.`,
      });
      return;
    }
    try {
      const snapshot = await retryFailedWorkers(
        safeId,
        {
          workers: body?.workers,
          text: body?.text,
          _localOnly: true,
        },
        { ...process.env, PLUGIN_DATA: reqDataDir },
      );
      sendJsonResponse(res, 200, { ok: true, snapshot });
    } catch (err) {
      sendJsonResponse(res, 400, {
        ok: false,
        code: "RETRY_REJECTED",
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }

  if (reqPath === "/swarm/merge") {
    if (!hasLiveRecoverableRuntime(reqDataDir, safeId)) {
      sendJsonResponse(res, 404, {
        ok: false,
        code: "RUNTIME_NOT_FOUND",
        error: `Swarm "${safeId}" runtime is not held by this process.`,
      });
      return;
    }
    try {
      const result = await mergeMagpieSwarmWorktrees(
        safeId,
        { ...process.env, PLUGIN_DATA: reqDataDir },
        {
          workers: body?.workers,
          allowPartialFinalize: body?.allowPartialFinalize,
          _localOnly: true,
        },
      );
      sendJsonResponse(res, 200, {
        ok: true,
        snapshot: result.snapshot,
        mergeResult: result.mergeResult,
      });
    } catch (err) {
      sendJsonResponse(res, 400, {
        ok: false,
        code: "MERGE_REJECTED",
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }

  sendJsonResponse(res, 404, { ok: false, error: "Not found" });
}

async function ensureRuntimeIpcServer(dataDir) {
  if (!dataDir) return;
  const resolvedDir = path.resolve(dataDir);
  try {
    if (!runtimeIpcServer) {
      if (!runtimeIpcStartPromise) {
        runtimeIpcStartPromise = (async () => {
          const token = crypto.randomBytes(32).toString("hex");
          const server = http.createServer((req, res) => {
            void handleRuntimeIpcRequest(req, res).catch((err) => {
              sendJsonResponse(res, 500, {
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              });
            });
          });
          await new Promise((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", () => {
              server.off("error", reject);
              resolve();
            });
          });
          server.unref();
          const addr = server.address();
          runtimeIpcServer = server;
          runtimeIpcPort = typeof addr === "object" && addr ? addr.port : null;
          runtimeIpcToken = token;
          runtimeIpcStartedAt = new Date().toISOString();
          if (!runtimeIpcExitHookInstalled) {
            runtimeIpcExitHookInstalled = true;
            process.once("exit", cleanupRuntimeIpcDescriptorsSync);
          }
        })().finally(() => {
          runtimeIpcStartPromise = null;
        });
      }
      await runtimeIpcStartPromise;
    }

    if (!runtimeIpcPort || !runtimeIpcToken) return;

    const ipcDir = getRuntimeIpcDir(resolvedDir);
    const descriptorPath = getRuntimeIpcDescriptorPath(resolvedDir, process.pid);
    await fsp.mkdir(ipcDir, { recursive: true, mode: 0o700 });
    const tmpPath = `${descriptorPath}.${crypto.randomBytes(6).toString("hex")}.tmp`;
    const payload = JSON.stringify({
      pid: process.pid,
      port: runtimeIpcPort,
      token: runtimeIpcToken,
      dataDir: resolvedDir,
      startedAt: runtimeIpcStartedAt || new Date().toISOString(),
    });
    await fsp.writeFile(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    await fsp.rename(tmpPath, descriptorPath);
    registeredIpcDataDirs.set(resolvedDir, descriptorPath);
  } catch {
    // Best-effort: never fail swarm execution if loopback bind or descriptor write is unavailable.
  }
}

export async function closeRuntimeIpcServer() {
  const server = runtimeIpcServer;
  runtimeIpcServer = null;
  runtimeIpcPort = null;
  runtimeIpcToken = null;
  runtimeIpcStartedAt = null;
  cleanupRuntimeIpcDescriptorsSync();
  if (server) {
    await new Promise((resolve) => {
      try {
        server.close(() => resolve());
        server.closeAllConnections?.();
      } catch {
        resolve();
      }
    });
  }
}

async function listLiveRemoteIpcDescriptors(dataDir) {
  const resolvedDir = path.resolve(dataDir);
  const ipcDir = getRuntimeIpcDir(resolvedDir);
  let entries;
  try {
    entries = await fsp.readdir(ipcDir);
  } catch {
    return [];
  }

  const candidateNames = entries.filter((name) => name.startsWith(RUNTIME_IPC_FILE_PREFIX) && name.endsWith(".json"));
  if (candidateNames.length === 0) return [];

  const results = await mapWithConcurrency(candidateNames, RUNTIME_IPC_DESCRIPTOR_CONCURRENCY, async (name) => {
    const filePath = path.join(ipcDir, name);
    let parsed;
    try {
      const raw = await fsp.readFile(filePath, "utf8");
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== "object") return null;
    const pid = Number(parsed.pid);
    const port = Number(parsed.port);
    const token = typeof parsed.token === "string" ? parsed.token : "";
    const descDataDir = typeof parsed.dataDir === "string" ? path.resolve(parsed.dataDir) : "";
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return null;
    if (!isProcessAlive(pid)) {
      await fsp.unlink(filePath).catch(() => {});
      return null;
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535 || !token || descDataDir !== resolvedDir) {
      return null;
    }
    return {
      pid,
      port,
      token,
      dataDir: descDataDir,
      startedAt: String(parsed.startedAt || ""),
    };
  });

  const descriptors = results.filter(Boolean);
  descriptors.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  return descriptors;
}

function callRemoteIpc(desc, endpointPath, payload, timeoutMs, { signal } = {}) {
  if (signal?.aborted) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    const body = JSON.stringify(payload);
    let settled = false;
    let req = null;
    let activeRes = null;

    const cleanup = () => {
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
    };

    const done = (value) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };

    const onAbort = () => {
      if (activeRes && !activeRes.destroyed) {
        activeRes.destroy();
      }
      if (req && !req.destroyed) {
        req.destroy();
      }
      done(null);
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    req = http.request(
      {
        host: "127.0.0.1",
        port: desc.port,
        path: endpointPath,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
          Authorization: `Bearer ${desc.token}`,
        },
        timeout: timeoutMs,
      },
      (res) => {
        activeRes = res;
        if (settled || signal?.aborted) {
          res.destroy();
          done(null);
          return;
        }
        const chunks = [];
        res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          let parsed = null;
          try {
            parsed = raw ? JSON.parse(raw) : null;
          } catch {
            parsed = null;
          }
          done({ statusCode: res.statusCode || 0, body: parsed });
        });
        res.on("aborted", () => done(null));
        res.on("close", () => {
          if (!res.complete) {
            done(null);
          }
        });
        res.on("error", () => done(null));
      },
    );
    req.on("timeout", () => {
      req.destroy();
      done(null);
    });
    req.on("error", () => done(null));
    req.end(body);
  });
}

async function findRemoteIpcPeer(dataDir, safeId, matchResponse) {
  const descriptors = await listLiveRemoteIpcDescriptors(dataDir);
  if (descriptors.length === 0) return null;

  const resolvedDataDir = path.resolve(dataDir);
  const controller = new AbortController();
  let matched = null;

  await mapWithConcurrency(
    descriptors,
    RUNTIME_IPC_PROBE_CONCURRENCY,
    async (desc) => {
      const res = await callRemoteIpc(
        desc,
        "/swarm/live-status",
        {
          dataDir: resolvedDataDir,
          swarmId: safeId,
        },
        RUNTIME_IPC_PROBE_TIMEOUT_MS,
        { signal: controller.signal },
      );
      if (!matched && matchResponse(res)) {
        matched = desc;
        controller.abort();
      }
    },
    { signal: controller.signal },
  );

  return matched;
}

async function tryRemoteRetryFailedWorkers(dataDir, safeId, options = {}) {
  const owner = await findRemoteIpcPeer(
    dataDir,
    safeId,
    (res) => res?.statusCode === 200 && res.body?.hasLiveRuntime === true,
  );
  if (!owner) {
    return { handled: false };
  }
  const res = await callRemoteIpc(
    owner,
    "/swarm/retry",
    {
      dataDir: path.resolve(dataDir),
      swarmId: safeId,
      workers: options?.workers,
      text: options?.text,
    },
    RUNTIME_IPC_RETRY_TIMEOUT_MS,
  );
  if (!res) {
    return { handled: false };
  }
  if (res.statusCode === 200 && res.body?.ok && res.body?.snapshot) {
    return { handled: true, snapshot: res.body.snapshot };
  }
  if (res.statusCode === 400 && res.body?.code === "RETRY_REJECTED") {
    return { handled: true, error: res.body.error || "Retry rejected by owning process." };
  }
  return { handled: false };
}

async function tryRemoteMergeSwarmWorktrees(dataDir, safeId, options = {}) {
  const owner = await findRemoteIpcPeer(
    dataDir,
    safeId,
    (res) => res?.statusCode === 200 && res.body?.hasLiveRuntime === true,
  );
  if (!owner) {
    return { handled: false };
  }
  const res = await callRemoteIpc(
    owner,
    "/swarm/merge",
    {
      dataDir: path.resolve(dataDir),
      swarmId: safeId,
      workers: options?.workers,
      allowPartialFinalize: options?.allowPartialFinalize,
    },
    RUNTIME_IPC_MERGE_TIMEOUT_MS,
  );
  if (res && res.statusCode === 200 && res.body?.ok && res.body?.snapshot && res.body?.mergeResult) {
    return {
      handled: true,
      snapshot: res.body.snapshot,
      mergeResult: res.body.mergeResult,
    };
  }
  if (res && res.statusCode === 400 && res.body?.code === "MERGE_REJECTED") {
    return { handled: true, error: res.body.error || "Worktree merge rejected by owning process." };
  }
  if (res && res.statusCode === 404 && res.body?.code === "RUNTIME_NOT_FOUND") {
    return { handled: false };
  }
  if (options?.allowPartialFinalize === true) {
    return {
      handled: true,
      error: `Cannot finalize partial worktree merge for swarm "${safeId}" from another process because the owning runtime process (PID ${owner.pid}) did not support or complete the cross-process merge request.`,
    };
  }
  return { handled: false };
}

async function hasRemoteLiveRecoverableRuntime(dataDir, safeId) {
  const owner = await findRemoteIpcPeer(
    dataDir,
    safeId,
    (res) => res?.statusCode === 200 && res.body?.canRetryLive === true,
  );
  return Boolean(owner);
}

function getRecentRecoverableRuntime(dataDir, swarmId) {
  const key = getTerminalCacheKey(dataDir, swarmId);
  const runtime = recentRecoverableRuntimes.get(key);
  if (!runtime || runtime._evicted) {
    recentRecoverableRuntimes.delete(key);
    return null;
  }
  recentRecoverableRuntimes.delete(key);
  recentRecoverableRuntimes.set(key, runtime);
  return runtime;
}

function deleteRecentRecoverableRuntime(dataDir, swarmId, { release = false } = {}) {
  const key = getTerminalCacheKey(dataDir, swarmId);
  const runtime = recentRecoverableRuntimes.get(key);
  recentRecoverableRuntimes.delete(key);
  if (release && runtime && activeSwarms.get(runtime.swarmId) !== runtime) {
    releaseRuntimeResources(runtime);
  }
}

function clearRecentRecoverableRuntimes() {
  for (const runtime of recentRecoverableRuntimes.values()) {
    if (runtime && activeSwarms.get(runtime.swarmId) !== runtime) {
      releaseRuntimeResources(runtime);
    }
  }
  recentRecoverableRuntimes.clear();
}

function evictSettledTerminalRuntime(runtime, prebuiltSnap = null) {
  if (!runtime || runtime._evicted || !TERMINAL_SWARM_STATUSES.has(runtime.status)) return false;
  if ((runtime._stopInProgressCount || 0) > 0) return false;
  if ((runtime._retryInProgress || runtime._mergeInProgress) && runtime.status !== "stopped") return false;
  if (runtime._persistDirty || runtime._persistInFlight) return false;
  if ((runtime.activeWorkerPromises?.size || 0) > 0 || runtime.runningCount > 0) return false;
  if ((runtime.workers || []).some((w) => w.isRunningTurn)) return false;
  const snap = prebuiltSnap || buildSnapshot(runtime);
  rememberRecentTerminalSnapshot(runtime.dataDir, snap);
  clearPersistTimer(runtime);
  if (activeSwarms.get(runtime.swarmId) === runtime) {
    activeSwarms.delete(runtime.swarmId);
  }
  if (runtime.status === "stopped") {
    deleteRecentRecoverableRuntime(runtime.dataDir, runtime.swarmId);
    releaseRuntimeResources(runtime);
  } else {
    rememberRecentRecoverableRuntime(runtime);
  }
  return true;
}

async function settleAndEvictTerminalRuntimeIfReady(runtime) {
  if (!runtime || runtime._evicted || (runtime._stopInProgressCount || 0) > 0) return false;
  if ((runtime._retryInProgress || runtime._mergeInProgress) && runtime.status !== "stopped") return false;
  if (!TERMINAL_SWARM_STATUSES.has(runtime.status)) return false;
  if ((runtime.activeWorkerPromises?.size || 0) > 0 || runtime.runningCount > 0) return false;
  if ((runtime.workers || []).some((w) => w.isRunningTurn)) return false;

  while (runtime._persistInFlight || runtime._persistDirty) {
    if (runtime._evicted || (runtime._stopInProgressCount || 0) > 0) return false;
    if ((runtime._retryInProgress || runtime._mergeInProgress) && runtime.status !== "stopped") return false;
    if (runtime._persistInFlight) {
      await runtime._persistInFlight;
    } else if (runtime._persistDirty) {
      await schedulePersist(runtime);
    }
  }

  return evictSettledTerminalRuntime(runtime);
}

/**
 * Returns the number of currently active in-memory swarm runtimes.
 */
export function getActiveSwarmCount() {
  return activeSwarms.size;
}

/**
 * Returns the IDs of all currently active in-memory swarm runtimes.
 */
export function getActiveSwarmIds() {
  return Array.from(activeSwarms.keys());
}

function extractSwarmSummary(raw) {
  if (!raw || typeof raw !== "object" || !raw.swarmId) return null;
  const workers = Array.isArray(raw.workers) ? raw.workers : [];
  return {
    swarmId: raw.swarmId,
    title: raw.title || raw.swarmId,
    status: raw.status || "unknown",
    workerCount: workers.length,
    doneCount: workers.filter((w) => w.status === "done").length,
    boardCount: Array.isArray(raw.board) ? raw.board.length : 0,
    createdAt: raw.createdAt || null,
    updatedAt: raw.updatedAt || null,
    workspaceRoot: raw.workspaceRoot || "",
  };
}

function buildSwarmSummaryFromRuntime(runtime) {
  return {
    swarmId: runtime.swarmId,
    title: runtime.title,
    status: runtime.status,
    workerCount: runtime.workers.length,
    doneCount: runtime.workers.filter((w) => w.status === "done").length,
    boardCount: runtime.board.length,
    createdAt: runtime.createdAt,
    updatedAt: runtime.updatedAt,
    workspaceRoot: runtime.workspaceRoot,
  };
}

function hasSameStructuralSummary(a, b) {
  if (!a || !b) return false;
  return (
    a.swarmId === b.swarmId &&
    a.title === b.title &&
    a.status === b.status &&
    a.workerCount === b.workerCount &&
    a.doneCount === b.doneCount &&
    a.boardCount === b.boardCount &&
    a.createdAt === b.createdAt &&
    a.workspaceRoot === b.workspaceRoot
  );
}

const swarmIndex = createMetadataIndex({ extractSummary: extractSwarmSummary });

async function persistSwarmSnapshot(filePath, snap, { runtime = null, forceIndex = true } = {}) {
  await writeJsonAtomic(filePath, snap);
  try {
    const summary = extractSwarmSummary(snap);
    if (!summary) return;
    const isTerminal = TERMINAL_SWARM_STATUSES.has(summary.status);
    const shouldUpsert =
      forceIndex || isTerminal || !runtime || !hasSameStructuralSummary(runtime._lastIndexedSummary, summary);
    if (shouldUpsert) {
      await swarmIndex.upsert(path.dirname(filePath), path.basename(filePath), summary);
      if (runtime) {
        runtime._lastIndexedSummary = summary;
      }
    }
  } catch {
    // Non-fatal index error should not block swarm operations; next list call self-heals
  }
}

function generateSwarmId() {
  const ts = Date.now().toString(36);
  const rand = crypto.randomBytes(3).toString("hex");
  return `swarm_${ts}_${rand}`;
}

function sanitizeSwarmId(rawId) {
  const cleaned = String(rawId || "")
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, "");
  if (!cleaned) {
    throw new Error("Invalid swarmId.");
  }
  return cleaned;
}

function getSwarmsDir(env = process.env) {
  return path.join(resolveDataDir(env), "swarms");
}

function getSwarmFilePath(swarmId, env = process.env) {
  return path.join(getSwarmsDir(env), `${sanitizeSwarmId(swarmId)}.json`);
}

function normalizeRole(rawRole) {
  const r = String(rawRole || "author")
    .trim()
    .toLowerCase();
  return VALID_ROLES.has(r) ? r : "author";
}

function normalizeKind(rawKind, fallback = "message") {
  const k = String(rawKind || fallback)
    .trim()
    .toLowerCase();
  return VALID_KINDS.has(k) ? k : fallback;
}

function normalizeMentionToken(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return "";
  return trimmed.startsWith("@") ? trimmed : `@${trimmed}`;
}

function normalizeRecipients(rawTo, text = "", knownNames = null) {
  const list = [];
  if (Array.isArray(rawTo)) {
    for (const item of rawTo) {
      const tok = normalizeMentionToken(item);
      if (tok) list.push(tok);
    }
  } else if (typeof rawTo === "string" && rawTo.trim()) {
    for (const part of rawTo.split(/[\s,]+/)) {
      const tok = normalizeMentionToken(part);
      if (tok) list.push(tok);
    }
  }

  // Fallback: extract explicit @mentions from message body if `to` was omitted
  if (list.length === 0 && typeof text === "string" && text) {
    const matches = text.match(/@([a-zA-Z0-9._-]+)/g) || [];
    for (const m of matches) {
      const bare = m.slice(1);
      if (bare === "all" || bare === "coordinator" || knownNames?.has(bare)) {
        list.push(`@${bare}`);
      }
    }
  }

  const deduped = Array.from(new Set(list));
  return deduped.length > 0 ? deduped : ["@all"];
}

const MAX_SNAPSHOT_VERIFY_OUTPUT_CHARS = 4000;
const VERIFY_OUTPUT_TAIL_MARKER = "... [truncated; showing tail]\n";

function truncateTailText(text, maxChars) {
  if (typeof text !== "string") return "";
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

function trimVerifyResult(vr) {
  if (!vr || typeof vr !== "object") return null;
  return {
    command: String(vr.command || ""),
    exitCode: Number(vr.exitCode ?? -1),
    timedOut: Boolean(vr.timedOut),
    durationMs: Number(vr.durationMs || 0),
    stdout: truncateTailText(String(vr.stdout || ""), MAX_SNAPSHOT_VERIFY_OUTPUT_CHARS),
    stderr: truncateTailText(String(vr.stderr || ""), MAX_SNAPSHOT_VERIFY_OUTPUT_CHARS),
  };
}

function extractVerifyOutputExcerpt(vr, maxLines = 3, maxChars = 300) {
  if (!vr || typeof vr !== "object") return null;
  const stderrTrimmed = typeof vr.stderr === "string" ? vr.stderr.trim() : "";
  const stdoutTrimmed = typeof vr.stdout === "string" ? vr.stdout.trim() : "";
  const stream = stderrTrimmed ? "stderr" : stdoutTrimmed ? "stdout" : null;
  if (!stream) return null;
  const raw = stream === "stderr" ? stderrTrimmed : stdoutTrimmed;
  const nonEmptyLines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (nonEmptyLines.length === 0) return null;
  const joined = nonEmptyLines.slice(-maxLines).join(" | ");
  const bounded = joined.length <= maxChars ? joined : `...${joined.slice(-Math.max(1, maxChars - 3))}`;
  return { stream, text: bounded };
}

function computeOverlappingFiles(workerStates) {
  const fileMap = new Map();
  for (const w of workerStates) {
    for (const f of w.filesModified || []) {
      if (!fileMap.has(f)) fileMap.set(f, []);
      fileMap.get(f).push(w.name);
    }
  }
  const overlaps = [];
  for (const [file, workers] of fileMap.entries()) {
    if (workers.length > 1) {
      overlaps.push({ file, workers });
    }
  }
  overlaps.sort((a, b) => a.file.localeCompare(b.file));
  return overlaps;
}

/**
 * Validates worker DAG (`dependsOn`), rejects unknown dependencies and cycles,
 * and computes topological `phase` (0, 1, 2...) for every worker.
 */
function validateAndPhaseDag(workerDefs) {
  const byName = new Map();
  for (let i = 0; i < workerDefs.length; i++) {
    const w = workerDefs[i];
    if (byName.has(w.name)) {
      throw new Error(`Duplicate worker name "${w.name}". Worker names must be unique.`);
    }
    byName.set(w.name, w);
  }

  for (const w of workerDefs) {
    for (const dep of w.dependsOn) {
      if (dep === w.name) {
        throw new Error(`Worker "${w.name}" cannot depend on itself.`);
      }
      if (!byName.has(dep)) {
        throw new Error(`Worker "${w.name}" depends on unknown worker "${dep}".`);
      }
    }
  }

  // DFS cycle detection + longest-path topological phase computation
  const state = new Map(); // 0=unvisited, 1=visiting, 2=visited
  const phases = new Map();

  function visit(name, stack) {
    const st = state.get(name) || 0;
    if (st === 1) {
      const cycleStart = stack.indexOf(name);
      const cyclePath = [...stack.slice(cycleStart), name].join(" -> ");
      throw new Error(`Cycle detected in worker dependsOn graph: ${cyclePath}`);
    }
    if (st === 2) {
      return phases.get(name);
    }

    state.set(name, 1);
    const w = byName.get(name);
    let maxDepPhase = -1;
    for (const dep of w.dependsOn) {
      const depPhase = visit(dep, [...stack, name]);
      if (depPhase > maxDepPhase) maxDepPhase = depPhase;
    }
    const phase = maxDepPhase + 1;
    phases.set(name, phase);
    state.set(name, 2);
    return phase;
  }

  for (const w of workerDefs) {
    w.phase = visit(w.name, []);
  }
}

function buildSwarmBoardToolSpecs(peerNames) {
  const peerHint = peerNames.length > 0 ? peerNames.map((n) => `@${n}`).join(", ") : "@all";
  return [
    {
      type: "function",
      function: {
        name: "board_post",
        description: `Post a message to the shared swarm board and wake mentioned peers (${peerHint}, or @all). Use kind='fix_request' when a verifier asks an author to fix an issue.`,
        parameters: {
          type: "object",
          properties: {
            to: {
              type: "array",
              items: { type: "string" },
              description: "Recipient mentions such as ['@author'], ['@verifier'], or ['@all'].",
            },
            kind: {
              type: "string",
              enum: ["message", "handoff", "review", "fix_request", "done"],
              description: "Message category.",
            },
            text: {
              type: "string",
              description: "Concise, actionable message text.",
            },
          },
          required: ["to", "kind", "text"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "board_read",
        description: "Read messages from the shared swarm message board posted after sinceSeq.",
        parameters: {
          type: "object",
          properties: {
            sinceSeq: {
              type: "integer",
              description: "Return messages with seq > sinceSeq (0 to read all).",
            },
          },
        },
      },
    },
    {
      type: "function",
      function: {
        name: "finish_task",
        description:
          "Mark your task complete. Runs your configured verifyCommand first (if any); if verification fails, you receive the error output to fix inside this turn. Posts a [done] message to the board and wakes optional nextMention.",
        parameters: {
          type: "object",
          properties: {
            summary: {
              type: "string",
              description: "Concise final summary of completed work, verification results, or findings.",
            },
            nextMention: {
              type: "string",
              description: "Optional '@workerName' (e.g. '@verifier') to notify/wake upon finishing.",
            },
          },
          required: ["summary"],
        },
      },
    },
  ];
}

function formatBoardTranscript(messages, maxChars = 16_000) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return "(No messages on the board yet.)";
  }
  const lines = messages.map((m) => {
    const toStr = Array.isArray(m.to) ? m.to.join(", ") : String(m.to || "@all");
    return `#${m.seq} [${m.kind}] ${m.from} -> ${toStr} (${m.timestamp}):\n${m.text}`;
  });
  let joined = lines.join("\n\n");
  if (joined.length > maxChars) {
    joined = `...[older messages truncated]\n\n${joined.slice(joined.length - maxChars)}`;
  }
  return joined;
}

function bumpRevision(runtime) {
  if (!runtime || typeof runtime !== "object") return 0;
  runtime.revision = (Number.isInteger(runtime.revision) ? runtime.revision : 0) + 1;
  return runtime.revision;
}

function buildWorkerSnapshots(runtimeOrSnapshot) {
  if (!Array.isArray(runtimeOrSnapshot?.workers)) return [];
  return runtimeOrSnapshot.workers.map((w) => ({
    name: w.name,
    role: w.role,
    model: w.model,
    task: w.task || "",
    verifyCommand: w.verifyCommand || "",
    allowWrite: Boolean(w.allowWrite),
    allowShell: Boolean(w.allowShell),
    allowedCommands: [...(w.allowedCommands || [])],
    deniedCommands: [...(w.deniedCommands || [])],
    protocolsUsed: [...(w.protocolsUsed || [])],
    dependsOn: [...(w.dependsOn || [])],
    phase: w.phase,
    status: w.status,
    isolatedWorktree: Boolean(w.isolatedWorktree),
    worktreePath: w.worktreePath || null,
    worktreeMerged: Boolean(w.worktreeMerged),
    worktreeDiscarded: Boolean(w.worktreeDiscarded),
    mergedFilesApplied: [...(w.mergedFilesApplied || [])],
    seededFiles: [...(w.seededFiles || [])],
    branch: w.branch || null,
    baseCommit: w.baseCommit || null,
    mainBaseCommit: w.mainBaseCommit || null,
    snapshotCommit: w.snapshotCommit || null,
    stepsExecuted: w.stepsExecuted,
    wakeups: w.wakeups,
    maxBudgetUsd: w.maxBudgetUsd ?? null,
    exhaustedBudget: Boolean(w.exhaustedBudget),
    filesRead: [...(w.filesRead || [])],
    filesModified: [...(w.filesModified || [])],
    diffStat: typeof w.diffStat === "string" ? w.diffStat : "",
    verifyResult: w.verifyResult ? { ...w.verifyResult } : null,
    tokens: buildWorkerTokensFromUsage(w.tokens),
    lastSummary: w.lastSummary || "",
    error: w.error || null,
    ...(Array.isArray(w.stagingConflicts) && w.stagingConflicts.length > 0
      ? { stagingConflicts: w.stagingConflicts.map((c) => ({ ...c, workers: [...(c.workers || [])] })) }
      : {}),
  }));
}

function cloneSkippedWorkers(skippedWorkers) {
  return Array.isArray(skippedWorkers) ? skippedWorkers.map((w) => (w && typeof w === "object" ? { ...w } : w)) : [];
}

function buildMergeSummarySnapshot(summary) {
  return summary
    ? {
        ...summary,
        mergedWorkers: [...(summary.mergedWorkers || [])],
        conflicts: [...(summary.conflicts || [])],
        filesApplied: [...(summary.filesApplied || [])],
        skippedWorkers: cloneSkippedWorkers(summary.skippedWorkers),
      }
    : null;
}

function cloneBoardEntries(entries) {
  return entries.map((m) => ({
    seq: m.seq,
    timestamp: m.timestamp,
    from: m.from,
    to: [...m.to],
    kind: m.kind,
    text: m.text,
  }));
}

function buildSnapshot(runtime) {
  const isRunning = runtime.status === "running";
  const wallTimeMs = isRunning
    ? Date.now() - runtime.startedAtMs
    : (runtime.finalWallTimeMs ?? Date.now() - runtime.startedAtMs);

  const workers = buildWorkerSnapshots(runtime);
  const swarmUsage = aggregateUsageSummaries(workers.map((w) => w.tokens));

  return {
    swarmId: runtime.swarmId,
    title: runtime.title,
    status: runtime.status,
    canRetryLive:
      runtime.status === "failed" &&
      !runtime._evicted &&
      !runtime._retryInProgress &&
      !runtime._mergeInProgress &&
      !runtime.partialMergeFinalized &&
      !isSwarmStopped(runtime),
    revision: Number.isInteger(runtime.revision) ? runtime.revision : 1,
    ownerPid: isRunning ? (runtime.ownerPid ?? process.pid) : null,
    ownerStartedAt: isRunning ? (runtime.ownerStartedAt ?? runtime.createdAt) : null,
    workspaceRoot: runtime.workspaceRoot,
    allowedCommands: [...(runtime.allowedCommands || [])],
    deniedCommands: [...(runtime.deniedCommands || [])],
    createdAt: runtime.createdAt,
    updatedAt: runtime.updatedAt,
    wallTimeMs,
    usage: swarmUsage,
    estimatedCostUsd: swarmUsage.estimatedCostUsd,
    maxBudgetUsd: runtime.maxBudgetUsd ?? null,
    budgetExceeded: Boolean(runtime.budgetExceeded),
    budgetStopReason: runtime.budgetStopReason || null,
    budgetWarning: computeSwarmBudgetWarning(runtime, swarmUsage, workers),
    board: cloneBoardEntries(runtime.board),
    workers,
    overlappingFiles: computeOverlappingFiles(workers),
    worktreesCleanedUp: Boolean(runtime.worktreesCleanedUp),
    worktreeCleanupErrors: [...(runtime.worktreeCleanupErrors || [])],
    mergedWorktreeWorkers: Array.from(getMergedWorkerNameSet(runtime)),
    partialMergeFinalized: Boolean(runtime.partialMergeFinalized),
    worktreeMergeSummary: buildMergeSummarySnapshot(runtime.worktreeMergeSummary),
  };
}

function clearPersistTimer(runtime) {
  if (runtime._persistTimer) {
    clearTimeout(runtime._persistTimer);
    runtime._persistTimer = null;
  }
}

function resolvePersistThrottleMs(runtime, minIntervalMs) {
  const candidate =
    minIntervalMs !== undefined
      ? minIntervalMs
      : runtime?.persistThrottleMs !== undefined
        ? runtime.persistThrottleMs
        : DEFAULT_PROGRESS_PERSIST_INTERVAL_MS;
  const num = Number(candidate);
  if (!Number.isFinite(num) || num < 0) return DEFAULT_PROGRESS_PERSIST_INTERVAL_MS;
  return num;
}

function scheduleThrottledTimer(runtime, delayMs, intervalMs) {
  if (!runtime || runtime._evicted || runtime._persistTimer) return;
  const safeDelay = Math.max(1, Math.ceil(delayMs));
  runtime._persistTimer = setTimeout(() => {
    runtime._persistTimer = null;
    if (!runtime._evicted && runtime._persistDirty && !runtime._persistInFlight) {
      void startPersistLoop(runtime, intervalMs);
    }
  }, safeDelay);
  runtime._persistTimer.unref?.();
}

function startPersistLoop(runtime, intervalMs) {
  if (!runtime || runtime._evicted) {
    return runtime?._persistInFlight || Promise.resolve();
  }
  if (runtime._persistInFlight) return runtime._persistInFlight;

  runtime._persistInFlight = (async () => {
    try {
      while (runtime._persistDirty && !runtime._evicted) {
        const forceIndex = Boolean(runtime._persistForceIndex) || TERMINAL_SWARM_STATUSES.has(runtime.status);
        runtime._persistDirty = false;
        runtime._persistForceIndex = false;
        runtime._lastPersistAtMs = Date.now();
        const snap = buildSnapshot(runtime);
        try {
          await persistSwarmSnapshot(runtime.filePath, snap, { runtime, forceIndex });
        } catch {
          // Non-fatal persistence error should not crash active swarm execution
        }

        if (
          runtime._persistDirty &&
          !runtime._evicted &&
          !runtime._persistForceIndex &&
          !TERMINAL_SWARM_STATUSES.has(runtime.status)
        ) {
          const effectiveInterval = resolvePersistThrottleMs(runtime, intervalMs);
          const elapsed = Date.now() - (runtime._lastPersistAtMs || 0);
          if (effectiveInterval > 0 && elapsed < effectiveInterval) {
            scheduleThrottledTimer(runtime, effectiveInterval - elapsed, effectiveInterval);
            break;
          }
        }
      }
    } finally {
      runtime._persistInFlight = null;
    }
  })();
  return runtime._persistInFlight;
}

function schedulePersist(runtime, options = {}) {
  if (!runtime || runtime._evicted) {
    return runtime?._persistInFlight || Promise.resolve();
  }
  const throttled = Boolean(options?.throttled);
  const intervalMs = resolvePersistThrottleMs(runtime, options?.minIntervalMs);

  bumpRevision(runtime);
  runtime.updatedAt = new Date().toISOString();
  runtime._persistDirty = true;

  if (!throttled) {
    runtime._persistForceIndex = true;
    clearPersistTimer(runtime);
    return startPersistLoop(runtime, intervalMs);
  }

  if (runtime._persistInFlight) {
    return runtime._persistInFlight;
  }

  if (intervalMs > 0) {
    const lastAt = runtime._lastPersistAtMs || 0;
    const elapsed = Date.now() - lastAt;
    if (lastAt > 0 && elapsed < intervalMs) {
      scheduleThrottledTimer(runtime, intervalMs - elapsed, intervalMs);
      return Promise.resolve();
    }
  }

  clearPersistTimer(runtime);
  return startPersistLoop(runtime, intervalMs);
}

function appendBoardMessage(runtime, { from, to, kind, text }) {
  const knownNames = new Set(runtime.workers.map((w) => w.name));
  const recipients = normalizeRecipients(to, text, knownNames);
  const normalizedKind = normalizeKind(kind, "message");
  const entry = {
    seq: runtime.board.length + 1,
    timestamp: new Date().toISOString(),
    from: String(from || "coordinator"),
    to: recipients,
    kind: normalizedKind,
    text: String(text || "").trim(),
  };
  runtime.board.push(entry);
  schedulePersist(runtime);
  return entry;
}

function buildWorkerSystemPrompt(runtime, worker) {
  const roster = runtime.workers
    .map((w) => {
      const deps = w.dependsOn.length > 0 ? `, dependsOn:[${w.dependsOn.join(",")}]` : "";
      return `- @${w.name} (role=${w.role}, phase=${w.phase}${deps})`;
    })
    .join("\n");

  const roleRules =
    worker.role === "verifier"
      ? [
          "ROLE: VERIFIER.",
          "Inspect the workspace files and upstream work thoroughly before passing judgment.",
          "If you find a defect that an author must fix, call board_post({ to: ['@<author>'], kind: 'fix_request', text: '<exact file/line/repro and required fix>' }) and then end your turn WITHOUT calling finish_task so the author wakes up to fix it.",
          "Once everything passes verification, call finish_task({ summary: '<concise verification verdict>' }).",
        ].join(" ")
      : worker.role === "researcher"
        ? [
            "ROLE: RESEARCHER.",
            "Investigate thoroughly with exact file paths and line numbers.",
            "Optionally share key findings with peers via board_post, then call finish_task({ summary: '<concise findings>' }).",
          ].join(" ")
        : [
            "ROLE: AUTHOR.",
            "Implement your assigned task cleanly and minimally. Verify your edits when verifyCommand or shell tools are available.",
            "When finished, ALWAYS call finish_task({ summary: '<concise summary of edits & verification>' }) (set nextMention to '@<verifier>' if replying to a verifier fix_request).",
          ].join(" ");

  return [
    `## Magpie Swarm Context`,
    `Swarm: "${runtime.title}" (${runtime.swarmId})`,
    `You are worker @${worker.name} (role: ${worker.role}, phase: ${worker.phase}).`,
    `Swarm Roster:\n${roster}`,
    roleRules,
    "Board Collaboration Rules:",
    "- Use `board_post` to coordinate with peers (`@name` or `@all`) and `board_read` to check new messages.",
    "- ALWAYS call `finish_task` when your task is complete (unless you just sent a `fix_request` and are waiting for a peer to fix and reply).",
    "- Keep board messages concise and factual.",
    runtime.sharedSystem || "",
    worker.customSystem || "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function buildInitialWorkerPrompt(runtime, worker) {
  const parts = [];
  parts.push(`Assigned Task for @${worker.name} (${worker.role}, Phase ${worker.phase}):\n${worker.task}`);

  const includedDepNames = new Set();
  if (Array.isArray(worker.dependsOn) && worker.dependsOn.length > 0) {
    const depSections = worker.dependsOn.map((depName) => {
      const dep = runtime.workerMap.get(depName);
      if (!dep) return `- @${depName}: (unknown)`;
      includedDepNames.add(dep.name);
      const modStr =
        dep.filesModified.length > 0 ? `Modified files: ${dep.filesModified.join(", ")}` : "Modified files: (none)";
      const verStr = dep.verifyResult
        ? `Verify (${dep.verifyResult.command}): ${dep.verifyResult.exitCode === 0 ? "PASS" : `FAIL (exit ${dep.verifyResult.exitCode})`}`
        : "";
      const wtStr = dep.worktreePath ? `Worktree: ${dep.worktreePath}` : "";
      return [
        `### Upstream Worker @${dep.name} (${dep.role}, status=${dep.status})`,
        modStr,
        verStr,
        wtStr,
        `Summary:\n${dep.lastSummary || "(No summary provided.)"}`,
      ]
        .filter(Boolean)
        .join("\n");
    });
    parts.push(`## Upstream Completed Dependencies\n\n${depSections.join("\n\n")}`);
  }

  const boardEntries = Array.isArray(runtime.board)
    ? runtime.board.filter((entry) => !(entry?.kind === "done" && includedDepNames.has(entry.from)))
    : [];
  parts.push(`## Shared Swarm Board Transcript\n\n${formatBoardTranscript(boardEntries)}`);
  return parts.join("\n\n");
}

function buildWakeupPrompt(runtime, worker, inboxMessages) {
  const latestSeq = runtime.board.length > 0 ? runtime.board[runtime.board.length - 1].seq : 0;
  const unseen = runtime.board.filter((m) => m.seq > worker.lastSeenSeq);
  const feed = unseen.length > 0 ? unseen : inboxMessages;
  worker.lastSeenSeq = Math.max(worker.lastSeenSeq, latestSeq);

  const hasFixRequest = inboxMessages.some((m) => m.kind === "fix_request");
  const directive = hasFixRequest
    ? "You received a `fix_request` from a peer. Fix the reported issue, re-verify your changes, and call `finish_task` (with `nextMention` pointing back to the requester)."
    : "Review the new board message(s) above, take any required action, and call `finish_task` when done (or `board_post` if requesting follow-up from a peer).";

  return [
    `## Swarm Board Wakeup for @${worker.name} (wakeup #${worker.wakeups}/${worker.maxWakeups})`,
    formatBoardTranscript(feed),
    directive,
  ].join("\n\n");
}

function syncActorStatsToWorker(worker, stats) {
  worker.model = stats.resolvedModel || worker.model;
  worker.protocolsUsed = Array.isArray(stats.protocolsUsed) ? [...stats.protocolsUsed] : worker.protocolsUsed || [];
  worker.stepsExecuted = stats.stepsExecuted;
  worker.filesRead = stats.filesRead;
  worker.filesModified = stats.filesModified;
  worker.verifyResult = trimVerifyResult(stats.verifyResult);
  worker.tokens = buildWorkerTokensFromUsage(stats.usage, {
    prompt: stats.totalPromptTokens || 0,
    completion: stats.totalCompletionTokens || 0,
  });
}

function isSwarmStopped(runtime) {
  return runtime.status === "stopped" || runtime.abortController.signal.aborted;
}

function isWorkerBudgetExhausted(worker) {
  return (
    typeof worker?.maxBudgetUsd === "number" &&
    Number.isFinite(worker.maxBudgetUsd) &&
    typeof worker?.tokens?.estimatedCostUsd === "number" &&
    Number.isFinite(worker.tokens.estimatedCostUsd) &&
    worker.tokens.estimatedCostUsd >= worker.maxBudgetUsd
  );
}

function getWorkerPricingGaps(worker) {
  const tok = worker?.tokens || {};
  const missingCalls = Number(tok.missingUsageCalls || 0) + Number(tok.failedAttemptUsage?.missingUsageCalls || 0);
  const unpricedCalls = Number(tok.unpricedCalls || 0) + Number(tok.failedAttemptUsage?.unpricedCalls || 0);
  const reportedCalls = Number(tok.reportedUsageCalls || 0);
  const failedAttempts = Number(tok.failedAttemptUsage?.attempts || 0);
  const totalTokens =
    Number(tok.total || tok.totalTokens || 0) || Number(tok.prompt || 0) + Number(tok.completion || 0);
  const hasNumericCost = typeof tok.estimatedCostUsd === "number" && Number.isFinite(tok.estimatedCostUsd);
  const hasUnpriced =
    unpricedCalls > 0 || (!hasNumericCost && (reportedCalls > 0 || failedAttempts > 0 || totalTokens > 0));
  return { missingCalls, unpricedCalls, hasUnpriced, hasNumericCost };
}

function computeSwarmBudgetWarning(runtimeOrSnapshot, swarmUsage, workers = []) {
  const hasSwarmCap =
    typeof runtimeOrSnapshot?.maxBudgetUsd === "number" && Number.isFinite(runtimeOrSnapshot.maxBudgetUsd);
  const cappedWorkers = (workers || []).filter(
    (w) => typeof w?.maxBudgetUsd === "number" && Number.isFinite(w.maxBudgetUsd),
  );
  if (!hasSwarmCap && cappedWorkers.length === 0) return null;

  const missingCalls =
    Number(swarmUsage?.missingUsageCalls || 0) + Number(swarmUsage?.failedAttemptUsage?.missingUsageCalls || 0);
  const unpricedCalls =
    Number(swarmUsage?.unpricedCalls || 0) + Number(swarmUsage?.failedAttemptUsage?.unpricedCalls || 0);
  const reportedCalls = Number(swarmUsage?.reportedUsageCalls || 0);
  const failedAttempts = Number(swarmUsage?.failedAttemptUsage?.attempts || 0);
  const unpricedWorkerNames = [];
  for (const w of workers || []) {
    if (getWorkerPricingGaps(w).hasUnpriced) {
      unpricedWorkerNames.push(`@${w.name}`);
    }
  }

  if (hasSwarmCap) {
    const capLabel = formatUsd(runtimeOrSnapshot.maxBudgetUsd) || `$${runtimeOrSnapshot.maxBudgetUsd}`;
    const hasNumericSwarmCost =
      typeof swarmUsage?.estimatedCostUsd === "number" && Number.isFinite(swarmUsage.estimatedCostUsd);
    if (
      !hasNumericSwarmCost &&
      (reportedCalls > 0 || missingCalls > 0 || failedAttempts > 0 || unpricedWorkerNames.length > 0)
    ) {
      return `Swarm USD budget cap (${capLabel}) could not be enforced exactly because pricing metadata or usage cost was unavailable for model calls.`;
    }
    if (hasNumericSwarmCost && (unpricedCalls > 0 || unpricedWorkerNames.length > 0)) {
      const partialLabel = formatUsd(swarmUsage.estimatedCostUsd) || `$${swarmUsage.estimatedCostUsd}`;
      const unpricedTarget =
        unpricedWorkerNames.length > 0 ? unpricedWorkerNames.join(", ") : `${unpricedCalls} model call(s)`;
      if (missingCalls > 0) {
        return `Swarm USD budget cap (${capLabel}) only accounts for priced calls (partial total ${partialLabel}): pricing metadata was unavailable for ${unpricedTarget}, and ${missingCalls} model call(s) lacked usage metadata.`;
      }
      return `Swarm USD budget cap (${capLabel}) only accounts for priced calls (partial total ${partialLabel}): pricing metadata was unavailable for ${unpricedTarget}.`;
    }
    if (missingCalls > 0) {
      return `Swarm USD budget cap (${capLabel}) could not be enforced exactly for ${missingCalls} model call(s) with missing usage metadata.`;
    }
  }

  const unpricedCappedWorkers = [];
  for (const w of cappedWorkers) {
    const gaps = getWorkerPricingGaps(w);
    if (gaps.hasUnpriced || gaps.missingCalls > 0) {
      unpricedCappedWorkers.push(`@${w.name}`);
    }
  }
  if (unpricedCappedWorkers.length > 0) {
    return `Per-worker USD budget cap could not be enforced exactly for ${unpricedCappedWorkers.join(", ")} due to missing pricing or usage metadata.`;
  }
  return null;
}

function triggerSwarmBudgetStop(runtime, spentUsd, capUsd) {
  if (!runtime || isSwarmStopped(runtime)) return true;
  const spentLabel = formatUsd(spentUsd) || `$${spentUsd}`;
  const capLabel = formatUsd(capUsd) || `$${capUsd}`;
  const hasIsolatedWorktree = (runtime.workers || []).some((w) => Boolean(w && (w.isolatedWorktree || w.worktreePath)));
  runtime.budgetExceeded = true;
  runtime.budgetStopReason = `Swarm USD budget cap (${capLabel}) reached at ${spentLabel}.`;
  runtime.status = "stopped";
  runtime.ownerPid = null;
  runtime.ownerStartedAt = null;
  runtime.cleanupWorktreesOnStop = false;
  if (runtime.finalWallTimeMs == null) {
    runtime.finalWallTimeMs = Date.now() - runtime.startedAtMs;
  }
  runtime.queue = [];
  if (!runtime.abortController.signal.aborted) {
    runtime.abortController.abort();
  }
  for (const w of runtime.workers) {
    w.queuedInScheduler = false;
    w.inbox = [];
    if (w.status === "pending" || w.status === "waiting") {
      w.status = "stopped";
    }
  }
  appendBoardMessage(runtime, {
    from: "system",
    to: ["@all"],
    kind: "system",
    text: `Swarm stopped: USD budget cap (${capLabel}) reached (spent ${spentLabel}).${hasIsolatedWorktree ? " Isolated git worktrees were preserved for inspection or merge." : ""}`,
  });
  bumpRevision(runtime);
  schedulePersist(runtime);
  if (runtime.runningCount === 0 && (runtime.activeWorkerPromises?.size || 0) === 0) {
    void settleAndEvictTerminalRuntimeIfReady(runtime).finally(() => {
      runtime.resolveCompletion?.();
    });
  }
  return true;
}

function evaluateSwarmBudget(runtime) {
  if (!runtime) return { swarmExceeded: false, swarmUsage: null };
  const swarmUsage = aggregateUsageSummaries((runtime.workers || []).map((w) => w.tokens));
  if (
    typeof runtime.maxBudgetUsd === "number" &&
    Number.isFinite(runtime.maxBudgetUsd) &&
    typeof swarmUsage.estimatedCostUsd === "number" &&
    Number.isFinite(swarmUsage.estimatedCostUsd) &&
    swarmUsage.estimatedCostUsd >= runtime.maxBudgetUsd
  ) {
    triggerSwarmBudgetStop(runtime, swarmUsage.estimatedCostUsd, runtime.maxBudgetUsd);
    return { swarmExceeded: true, swarmUsage };
  }
  return { swarmExceeded: false, swarmUsage };
}

function ensureCompletionDeferred(runtime) {
  if (!runtime.completionPromise || runtime.completionSettled) {
    runtime.completionSettled = false;
    runtime.completionPromise = new Promise((resolve) => {
      runtime.resolveCompletion = () => {
        if (runtime.completionSettled) return;
        runtime.completionSettled = true;
        resolve(buildSnapshot(runtime));
      };
    });
  }
}

function enqueueWorkerExecution(runtime, worker, reason) {
  if (isSwarmStopped(runtime) || evaluateSwarmBudget(runtime).swarmExceeded) return false;
  if (worker.status === "stopped" || worker.exhaustedBudget || isWorkerBudgetExhausted(worker)) {
    worker.inbox = [];
    return false;
  }
  if (worker.isRunningTurn || worker.queuedInScheduler) return false;
  worker.queuedInScheduler = true;
  runtime.queue.push({ worker, reason });
  pumpScheduler(runtime);
  return true;
}

function routeBoardMessageToTargets(runtime, message, options = {}) {
  if (isSwarmStopped(runtime) || evaluateSwarmBudget(runtime).swarmExceeded) {
    return {
      awakened: [],
      skippedMaxWakeups: [],
      skippedPending: [],
      skippedFailedBroadcastDone: [],
      targetsToEnqueue: [],
    };
  }
  const fromName = message.from;
  const allowExtraWakeup = Boolean(options.allowExtraWakeup);
  const deferEnqueue = Boolean(options.deferEnqueue);
  const targetNames = new Set();
  const explicitTargetNames = new Set();

  for (const rawMention of message.to || []) {
    const clean = String(rawMention || "")
      .replace(/^@/, "")
      .trim();
    if (!clean || clean === "coordinator") continue;
    if (clean === "all") {
      for (const w of runtime.workers) {
        if (w.name !== fromName) targetNames.add(w.name);
      }
    } else if (runtime.workerMap.has(clean) && clean !== fromName) {
      explicitTargetNames.add(clean);
      targetNames.add(clean);
    }
  }

  const awakened = [];
  const skippedMaxWakeups = [];
  const skippedPending = [];
  const skippedFailedBroadcastDone = [];
  const targetsToEnqueue = [];

  for (const targetName of targetNames) {
    const target = runtime.workerMap.get(targetName);
    if (!target) continue;
    if (target.status === "stopped" || target.status === "failed") continue;
    if (target.exhaustedBudget || isWorkerBudgetExhausted(target)) continue;

    // Guard broadcast @all on a failed swarm: do not wake done workers unless explicitly mentioned
    if (runtime.status === "failed" && target.status === "done" && !explicitTargetNames.has(targetName)) {
      skippedFailedBroadcastDone.push(target.name);
      continue;
    }

    // Never wake a pending worker whose upstream DAG dependencies are not all done
    if (target.status === "pending") {
      skippedPending.push(target.name);
      continue;
    }

    if (allowExtraWakeup && target.wakeups >= target.maxWakeups) {
      target.maxWakeups = target.wakeups + 1;
    }

    if (target.wakeups >= target.maxWakeups) {
      skippedMaxWakeups.push(target.name);
      continue;
    }

    target.inbox.push(message);
    if (message.kind === "fix_request") {
      target.reworkRequester = fromName;
    }

    if (!target.isRunningTurn) {
      if (deferEnqueue) {
        targetsToEnqueue.push(target);
      } else {
        enqueueWorkerExecution(runtime, target, "wakeup");
      }
    }
    awakened.push(target.name);
  }

  return { awakened, skippedMaxWakeups, skippedPending, skippedFailedBroadcastDone, targetsToEnqueue };
}

function isCascadeFailedWorker(worker) {
  return (
    Boolean(worker?.failedByUpstreamCascade) ||
    (typeof worker?.error === "string" && worker.error.startsWith("Skipped because upstream dependency "))
  );
}

function cascadeFailedDependencies(runtime) {
  let changed = true;
  while (changed) {
    changed = false;
    for (const w of runtime.workers) {
      if (w.status !== "pending") continue;
      const failedDep = w.dependsOn.find((d) => runtime.workerMap.get(d)?.status === "failed");
      if (failedDep) {
        w.status = "failed";
        w.failedByUpstreamCascade = true;
        w.error = `Skipped because upstream dependency "${failedDep}" failed.`;
        appendBoardMessage(runtime, {
          from: "system",
          to: ["@all"],
          kind: "system",
          text: `Worker @${w.name} skipped because upstream dependency @${failedDep} failed.`,
        });
        changed = true;
      }
    }
  }
}

function scheduleReadyDagWorkers(runtime) {
  if (isSwarmStopped(runtime) || evaluateSwarmBudget(runtime).swarmExceeded) return;
  cascadeFailedDependencies(runtime);

  for (const w of runtime.workers) {
    if (w.status !== "pending" || w.isRunningTurn || w.queuedInScheduler) continue;
    if (w.exhaustedBudget || isWorkerBudgetExhausted(w)) continue;
    const allDepsDone = w.dependsOn.every((depName) => {
      const dep = runtime.workerMap.get(depName);
      return dep && dep.status === "done";
    });
    if (allDepsDone) {
      enqueueWorkerExecution(runtime, w, "initial");
    }
  }
}

function describeStrandedWaitingFailure(runtime, worker) {
  const peerName = worker.waitingOnPeer;
  const peer = peerName ? runtime.workerMap.get(peerName) : null;
  const exhaustedWakeups = worker.wakeups >= worker.maxWakeups;

  if (!peerName) {
    if (exhaustedWakeups) {
      return `Stranded in waiting state after exhausting maxWakeups (${worker.wakeups}/${worker.maxWakeups}) with no waiting peer.`;
    }
    return "Stranded in waiting state with no waiting peer.";
  }

  if (!peer) {
    return `Stranded in waiting state: peer "@${peerName}" does not exist.`;
  }

  if (peer.status === "failed") {
    const detail = peer.error ? ` (${peer.error})` : "";
    return `Stranded in waiting state because peer "@${peer.name}" failed${detail}.`;
  }

  if (peer.status === "stopped") {
    return `Stranded in waiting state because peer "@${peer.name}" was stopped.`;
  }

  if (peer.status === "waiting") {
    if (peer.waitingOnPeer === worker.name) {
      return `Stranded in waiting state due to mutual waiting deadlock with peer "@${peer.name}".`;
    }
    const peerTarget = peer.waitingOnPeer ? ` on "@${peer.waitingOnPeer}"` : "";
    return `Stranded in waiting state due to waiting deadlock: peer "@${peer.name}" is also waiting${peerTarget}.`;
  }

  if (exhaustedWakeups) {
    return `Stranded in waiting state after exhausting maxWakeups (${worker.wakeups}/${worker.maxWakeups}) while waiting on peer "@${peer.name}".`;
  }

  return `Stranded in waiting state: peer "@${peer.name}" (${peer.status}) did not produce a follow-up response.`;
}

function hasEligiblePendingInbox(worker) {
  if (!worker) return false;
  if (worker.status === "stopped" || worker.exhaustedBudget || isWorkerBudgetExhausted(worker)) {
    return false;
  }
  return (
    (worker.inbox?.length || 0) > 0 &&
    worker.status !== "pending" &&
    worker.status !== "failed" &&
    worker.wakeups < worker.maxWakeups
  );
}

function hasReadyDagWorkers(runtime) {
  for (const w of runtime?.workers || []) {
    if (w.status !== "pending" || w.isRunningTurn || w.queuedInScheduler) continue;
    if (w.exhaustedBudget || isWorkerBudgetExhausted(w)) continue;
    const deps = Array.isArray(w.dependsOn) ? w.dependsOn : [];
    const allDepsDone = deps.every((depName) => {
      const dep = runtime.workerMap?.get(depName);
      return dep && dep.status === "done";
    });
    if (allDepsDone) return true;
  }
  return false;
}

function isSwarmIdle(runtime) {
  if (!runtime) return false;
  if ((runtime.runningCount || 0) !== 0) return false;
  if ((runtime.queue?.length || 0) !== 0) return false;
  if ((runtime.activeWorkerPromises?.size || 0) !== 0) return false;
  for (const w of runtime.workers || []) {
    if (w.status === "working" || w.isRunningTurn === true) return false;
    if (hasEligiblePendingInbox(w)) return false;
  }
  return true;
}

async function runFinalizeSwarmIfIdlePass(runtime) {
  if (isSwarmStopped(runtime)) {
    return (runtime.runningCount || 0) === 0 && (runtime.activeWorkerPromises?.size || 0) === 0;
  }

  if (TERMINAL_SWARM_STATUSES.has(runtime.status)) {
    if (isSwarmIdle(runtime)) {
      evictSettledTerminalRuntime(runtime);
      return true;
    }
    return false;
  }

  // First unlock any newly ready DAG workers
  scheduleReadyDagWorkers(runtime);

  // Check if any worker is still running, queued, or has pending inbox items
  if (
    (runtime.runningCount || 0) > 0 ||
    (runtime.queue?.length || 0) > 0 ||
    (runtime.activeWorkerPromises?.size || 0) > 0
  ) {
    return false;
  }

  for (const w of runtime.workers) {
    if (w.status === "working" || w.isRunningTurn === true) return false;
    if (w.status === "stopped" || w.exhaustedBudget || isWorkerBudgetExhausted(w)) {
      w.inbox = [];
      continue;
    }
    if (hasEligiblePendingInbox(w)) {
      const enqueued = enqueueWorkerExecution(runtime, w, "wakeup");
      if (isSwarmStopped(runtime)) {
        return (runtime.runningCount || 0) === 0 && (runtime.activeWorkerPromises?.size || 0) === 0;
      }
      if (enqueued || !isSwarmIdle(runtime)) {
        return false;
      }
    }
  }

  if (!isSwarmIdle(runtime)) {
    return false;
  }

  // If any worker is stranded in `waiting` with nobody else active, try reawakening or fail it
  const strandedWaiting = runtime.workers.filter((w) => w.status === "waiting");
  if (strandedWaiting.length > 0) {
    let reawakenedAny = false;
    for (const w of strandedWaiting) {
      if (w.exhaustedBudget || isWorkerBudgetExhausted(w)) {
        w.inbox = [];
        continue;
      }
      const peer = w.waitingOnPeer ? runtime.workerMap.get(w.waitingOnPeer) : null;
      const hasUnseenDone =
        peer && peer.status === "done" && runtime.board.some((m) => m.seq > w.lastSeenSeq && m.from === peer.name);
      if (hasUnseenDone && w.wakeups < w.maxWakeups) {
        const peerMsgs = runtime.board.filter((m) => m.seq > w.lastSeenSeq && m.from === peer.name);
        w.inbox.push(...peerMsgs);
        if (enqueueWorkerExecution(runtime, w, "wakeup")) {
          reawakenedAny = true;
        }
      }
    }
    if (isSwarmStopped(runtime)) {
      return (runtime.runningCount || 0) === 0 && (runtime.activeWorkerPromises?.size || 0) === 0;
    }
    if (reawakenedAny) return false;

    // Compute failure reasons before mutating statuses so mutual waiting deadlocks are classified accurately
    const settlements = strandedWaiting.map((w) => ({
      worker: w,
      error: describeStrandedWaitingFailure(runtime, w),
    }));

    // No peer can wake them anymore -> fail stranded waiting workers so downstream DAG workers do not run on unverified work
    for (const { worker: w, error } of settlements) {
      w.status = "failed";
      w.error = error;
      w.waitingOnPeer = null;
      appendBoardMessage(runtime, {
        from: "system",
        to: ["@all"],
        kind: "system",
        text: `Worker @${w.name} failed: ${error}`,
      });
    }
    bumpRevision(runtime);
    // Cascade failures to any dependent pending DAG workers
    scheduleReadyDagWorkers(runtime);
    if (!isSwarmIdle(runtime)) {
      return false;
    }
  }

  // Also check if any isolated worktree has extra files modified via shell commands
  const getSummaryFn =
    typeof runtime._getWorktreeSummary === "function" ? runtime._getWorktreeSummary : getWorktreeSummary;
  await Promise.all(
    runtime.workers.map(async (w) => {
      if (w.isolatedWorktree && w.worktreePath && fs.existsSync(w.worktreePath)) {
        try {
          const summary = await getSummaryFn(w.worktreePath, w.baseCommit);
          const mergedSet = new Set([...(w.filesModified || []), ...(summary.modifiedFiles || [])]);
          w.filesModified = Array.from(mergedSet).sort((a, b) => a.localeCompare(b));
          if (typeof summary.diffStat === "string") {
            w.diffStat = summary.diffStat;
          }
        } catch {
          // ignore
        }
      }
    }),
  );

  // Re-verify idle state after async worktree summary collection before merging
  if (isSwarmStopped(runtime)) {
    return (runtime.runningCount || 0) === 0 && (runtime.activeWorkerPromises?.size || 0) === 0;
  }
  if (TERMINAL_SWARM_STATUSES.has(runtime.status)) {
    return false;
  }
  if (hasReadyDagWorkers(runtime)) {
    scheduleReadyDagWorkers(runtime);
    return false;
  }
  if (!isSwarmIdle(runtime) || runtime._finalizeRetryRequested) {
    return false;
  }

  // Auto-merge worktrees if requested and no worker failed
  const hasFailuresBeforeMerge = runtime.workers.some((w) => w.status === "failed");
  const hasStoppedBeforeMerge = runtime.workers.some((w) => w.status === "stopped");
  const hasIsolatedWorktrees = runtime.workers.some((w) => w.isolatedWorktree && w.worktreePath);
  const canAutoMerge =
    !runtime.worktreeMergeSummary ||
    (!runtime.worktreeMergeSummary.ok &&
      (runtime.worktreeMergeSummary.mergedWorkers || []).length === 0 &&
      (runtime.worktreeMergeSummary.conflicts || []).length === 0);
  if (
    runtime.autoMergeWorktrees &&
    hasIsolatedWorktrees &&
    !hasFailuresBeforeMerge &&
    !hasStoppedBeforeMerge &&
    canAutoMerge
  ) {
    const mergeWorktreesFn =
      typeof runtime._performWorktreeMerge === "function" ? runtime._performWorktreeMerge : performWorktreeMerge;
    try {
      await mergeWorktreesFn(runtime, runtime.env);
    } catch (err) {
      runtime.worktreeMergeSummary = {
        ok: false,
        mergedWorkers: [],
        conflicts: [{ file: "(merge)", reason: err instanceof Error ? err.message : String(err), workers: [] }],
        filesApplied: [],
        mergedAt: new Date().toISOString(),
      };
    }
  }

  // Re-verify idle state after optional worktree merge before transitioning to terminal status
  if (!isSwarmStopped(runtime)) {
    if (TERMINAL_SWARM_STATUSES.has(runtime.status)) {
      return false;
    }
    if (hasReadyDagWorkers(runtime)) {
      scheduleReadyDagWorkers(runtime);
      return false;
    }
    if (!isSwarmIdle(runtime) || runtime._finalizeRetryRequested) {
      return false;
    }
    const hasFailures = runtime.workers.some((w) => w.status === "failed");
    const budgetStoppedWorkers = runtime.workers.filter((w) => w.exhaustedBudget);
    const hasStopped = runtime.workers.some((w) => w.status === "stopped");
    if (budgetStoppedWorkers.length > 0 && !hasFailures) {
      for (const w of runtime.workers) {
        if (w.status === "pending") {
          w.status = "stopped";
        }
      }
      runtime.budgetExceeded = true;
      if (!runtime.budgetStopReason) {
        runtime.budgetStopReason = `Per-worker USD budget cap reached for ${budgetStoppedWorkers.map((w) => `@${w.name}`).join(", ")}.`;
      }
      runtime.status = "stopped";
    } else {
      runtime.status = hasFailures ? "failed" : hasStopped ? "stopped" : "completed";
    }
    runtime.finalWallTimeMs = Date.now() - runtime.startedAtMs;
    runtime.ownerPid = null;
    runtime.ownerStartedAt = null;
  }
  await schedulePersist(runtime);
  if (
    (isSwarmStopped(runtime) || TERMINAL_SWARM_STATUSES.has(runtime.status)) &&
    isSwarmIdle(runtime) &&
    !runtime._finalizeRetryRequested
  ) {
    evictSettledTerminalRuntime(runtime);
    return true;
  }
  return false;
}

async function finalizeSwarmIfIdle(runtime) {
  if (!runtime) return;
  if (runtime._finalizeInFlight) {
    runtime._finalizeRetryRequested = true;
    return;
  }

  let shouldResolveCompletion = false;
  runtime._finalizeInFlight = true;
  try {
    let shouldRun = true;
    while (shouldRun) {
      runtime._finalizeRetryRequested = false;
      shouldResolveCompletion = Boolean(await runFinalizeSwarmIfIdlePass(runtime));
      shouldRun = Boolean(runtime._finalizeRetryRequested);
    }
  } finally {
    runtime._finalizeInFlight = false;
    runtime._finalizeRetryRequested = false;
  }

  if (
    shouldResolveCompletion &&
    ((isSwarmStopped(runtime) &&
      (runtime.runningCount || 0) === 0 &&
      (runtime.activeWorkerPromises?.size || 0) === 0) ||
      (TERMINAL_SWARM_STATUSES.has(runtime.status) && isSwarmIdle(runtime)))
  ) {
    runtime.resolveCompletion?.();
  }
}

function pumpScheduler(runtime) {
  if (isSwarmStopped(runtime)) return;

  while (runtime.runningCount < runtime.concurrency && runtime.queue.length > 0) {
    const job = runtime.queue.shift();
    if (!job) break;
    const { worker, reason } = job;
    worker.queuedInScheduler = false;
    if (worker.isRunningTurn || isSwarmStopped(runtime)) continue;

    runtime.runningCount++;
    worker.isRunningTurn = true;

    let jobPromise;
    jobPromise = executeWorkerJob(runtime, worker, reason).finally(() => {
      runtime.activeWorkerPromises.delete(jobPromise);
      worker.isRunningTurn = false;
      runtime.runningCount--;
      if (isSwarmStopped(runtime)) {
        if (
          runtime._stopDrainTimedOut &&
          runtime.cleanupWorktreesOnStop &&
          worker.isolatedWorktree &&
          !worker.worktreePath
        ) {
          reconcileDeferredWorkerCleanupState(runtime, worker);
          schedulePersist(runtime);
        }
        void settleAndEvictTerminalRuntimeIfReady(runtime).finally(() => {
          if (runtime.runningCount === 0 && (runtime.activeWorkerPromises?.size || 0) === 0) {
            runtime.resolveCompletion?.();
          }
        });
        return;
      }
      if (worker.status === "stopped" || worker.exhaustedBudget || isWorkerBudgetExhausted(worker)) {
        worker.inbox = [];
      } else if (worker.inbox.length > 0 && worker.status !== "failed" && worker.wakeups < worker.maxWakeups) {
        enqueueWorkerExecution(runtime, worker, "wakeup");
      }
      scheduleReadyDagWorkers(runtime);
      pumpScheduler(runtime);
      if (runtime.runningCount === 0 && runtime.queue.length === 0) {
        void finalizeSwarmIfIdle(runtime);
      }
    });
    runtime.activeWorkerPromises.add(jobPromise);
  }
}

async function snapshotIsolatedWorker(runtime, worker) {
  if (
    isSwarmStopped(runtime) ||
    !worker ||
    !worker.isolatedWorktree ||
    !worker.worktreePath ||
    !fs.existsSync(worker.worktreePath)
  ) {
    return null;
  }
  const snap = await snapshotWorkerWorktree({
    worktreePath: worker.worktreePath,
    baseCommit: worker.baseCommit || null,
    workerName: worker.name,
    signal: runtime?.abortController?.signal,
  });
  if (isSwarmStopped(runtime)) {
    return null;
  }
  if (Array.isArray(snap.blocked) && snap.blocked.length > 0) {
    const conflicts = snap.blocked
      .map((item) => ({
        file: item.file,
        reason: item.reason,
        workers: [worker.name],
      }))
      .sort(
        (a, b) =>
          a.file.localeCompare(b.file) ||
          String(a.reason || "").localeCompare(String(b.reason || "")) ||
          a.workers.join(",").localeCompare(b.workers.join(",")),
      );
    const summary = conflicts
      .map((c) => `${c.file} (${c.reason}${c.workers?.length ? `: ${c.workers.join(", ")}` : ""})`)
      .join("; ");
    const err = new Error(`Cannot snapshot worktree for worker "${worker.name}": blocked changes on ${summary}`);
    err.code = "WORKTREE_STAGING_CONFLICT";
    err.conflicts = conflicts;
    throw err;
  }
  worker.snapshotCommit = snap.snapshotCommit;
  const mergedSet = new Set([...(worker.filesModified || []), ...(snap.modifiedFiles || [])]);
  worker.filesModified = Array.from(mergedSet).sort((a, b) => a.localeCompare(b));
  return snap;
}

function resolveTransitiveDependsOn(allWorkers, allowedNameSet) {
  const byName = new Map((allWorkers || []).map((w) => [w.name, w]));
  const memo = new Map();

  function getAncestors(name, visiting) {
    if (memo.has(name)) return memo.get(name);
    const result = new Set();
    if (visiting.has(name)) return result;
    visiting.add(name);
    const w = byName.get(name);
    for (const dep of Array.isArray(w?.dependsOn) ? w.dependsOn : []) {
      if (!dep || dep === name) continue;
      if (allowedNameSet.has(dep)) {
        result.add(dep);
      }
      for (const trans of getAncestors(dep, visiting)) {
        result.add(trans);
      }
    }
    visiting.delete(name);
    memo.set(name, result);
    return result;
  }

  const out = new Map();
  for (const name of allowedNameSet) {
    out.set(name, Array.from(getAncestors(name, new Set())));
  }
  return out;
}

function collectIsolatedUpstreamWorkers(runtime, worker) {
  if (!worker || !Array.isArray(worker.dependsOn) || worker.dependsOn.length === 0) {
    return [];
  }
  const visited = new Set();
  const isolatedSet = new Set();

  function visit(depName) {
    if (!depName || visited.has(depName)) return;
    visited.add(depName);
    const dep = runtime.workerMap.get(depName);
    if (!dep) return;
    for (const parent of dep.dependsOn || []) {
      visit(parent);
    }
    if (dep.status === "done" && dep.isolatedWorktree && dep.worktreePath && fs.existsSync(dep.worktreePath)) {
      isolatedSet.add(dep.name);
    }
  }

  for (const depName of worker.dependsOn) {
    visit(depName);
  }

  if (isolatedSet.size === 0) return [];

  const effectiveDeps = resolveTransitiveDependsOn(runtime.workers, isolatedSet);
  const upstreams = [];
  for (const w of runtime.workers) {
    if (!isolatedSet.has(w.name)) continue;
    upstreams.push({
      name: w.name,
      phase: w.phase,
      worktreePath: w.worktreePath,
      branch: w.branch,
      baseCommit: w.baseCommit,
      mainBaseCommit: w.mainBaseCommit || w.baseCommit || null,
      snapshotCommit: w.snapshotCommit || null,
      dependsOn: effectiveDeps.get(w.name) || [],
    });
  }
  upstreams.sort((a, b) => a.phase - b.phase);
  return upstreams;
}

function hasStaleUpstreamWorktreeSnapshots(runtime, worker) {
  if (!worker) return false;
  const canStageFromSwarmRepo = !worker.customWorkspaceRoot || worker.customWorkspaceRoot === runtime.workspaceRoot;
  if (!canStageFromSwarmRepo) {
    return false;
  }
  const currentUpstreams = collectIsolatedUpstreamWorkers(runtime, worker);
  const staged = worker.stagedUpstreamSnapshots;
  if (currentUpstreams.length === 0) {
    return Boolean(staged && typeof staged === "object" && Object.keys(staged).length > 0);
  }
  if (!staged || typeof staged !== "object") {
    return true;
  }
  if (Object.keys(staged).length !== currentUpstreams.length) {
    return true;
  }
  for (const upstream of currentUpstreams) {
    if (!Object.hasOwn(staged, upstream.name)) {
      return true;
    }
    if (!upstream.snapshotCommit || staged[upstream.name] !== upstream.snapshotCommit) {
      return true;
    }
  }
  return false;
}

function getDeferredCleanupErrorPrefix(workerName) {
  return `Worker @${workerName} is still active after stop drain timeout`;
}

function reconcileDeferredWorkerCleanupState(runtime, exitingWorker) {
  const prefix = getDeferredCleanupErrorPrefix(exitingWorker.name);
  runtime.worktreeCleanupErrors = (runtime.worktreeCleanupErrors || []).filter((e) => !String(e).includes(prefix));
  const anyRemainingWorktrees = runtime.workers.some((w) => w.isolatedWorktree && w.worktreePath);
  const anyOtherActiveIsolated = runtime.workers.some(
    (w) => w !== exitingWorker && w.isolatedWorktree && w.isRunningTurn,
  );
  if (!anyRemainingWorktrees && !anyOtherActiveIsolated && runtime.worktreeCleanupErrors.length === 0) {
    runtime.worktreesCleanedUp = true;
  }
}

async function cleanupWorkerWorktreeOnStop(runtime, worker) {
  if (!worker.isolatedWorktree || !worker.worktreePath) return;
  const cleanupFn = typeof runtime.stopCleanupFn === "function" ? runtime.stopCleanupFn : cleanupSwarmWorktrees;
  const absWt = path.resolve(worker.worktreePath);
  const branch = worker.branch || getWorkerWorktreeBranch(runtime.swarmId, worker.name);
  let removedOk = false;
  let errMsg = null;

  try {
    const result = await cleanupFn({
      workspaceRoot: runtime.workspaceRoot,
      worktrees: [{ worktreePath: worker.worktreePath, branch }],
    });
    const removedSet = new Set(
      (Array.isArray(result?.removed) ? result.removed : [])
        .filter((p) => typeof p === "string" && p.trim())
        .map((p) => path.resolve(p)),
    );
    const rawErrors = (Array.isArray(result?.errors) ? result.errors : [])
      .filter((e) => e != null && String(e).trim())
      .map((e) => String(e).trim());
    if (removedSet.has(absWt) && rawErrors.length === 0) {
      removedOk = true;
    } else if (rawErrors.length > 0) {
      errMsg = rawErrors.join(" | ");
    } else {
      errMsg = `Failed to remove worktree ${worker.worktreePath} (@${worker.name}): removal was not confirmed.`;
    }
  } catch (err) {
    errMsg = err instanceof Error ? err.message : String(err);
  }

  if (removedOk) {
    worker.worktreePath = null;
    if (runtime._stopDrainTimedOut) {
      reconcileDeferredWorkerCleanupState(runtime, worker);
    }
  } else if (errMsg && runtime._stopDrainTimedOut) {
    runtime.worktreesCleanedUp = false;
    const prefix = getDeferredCleanupErrorPrefix(worker.name);
    const filtered = (runtime.worktreeCleanupErrors || []).filter((e) => !String(e).includes(prefix));
    runtime.worktreeCleanupErrors = Array.from(new Set([...filtered, errMsg]));
  }
}

async function stopWorkerOnSwarmStop(runtime, worker, { requireDrainTimeout = true, persist = true } = {}) {
  const shouldCleanup = requireDrainTimeout
    ? runtime._stopDrainTimedOut && runtime.cleanupWorktreesOnStop
    : runtime.cleanupWorktreesOnStop;
  if (shouldCleanup) {
    await cleanupWorkerWorktreeOnStop(runtime, worker);
  }
  worker.inbox = [];
  worker.status = "stopped";
  if (persist) {
    schedulePersist(runtime);
  }
}

function wakeReworkRequesterIfWaiting(runtime, worker, wokePeers) {
  if (!worker.reworkRequester) return;
  const reqName = worker.reworkRequester;
  worker.reworkRequester = null;
  const requester = runtime.workerMap.get(reqName);
  if (
    requester &&
    requester.status === "waiting" &&
    !requester.exhaustedBudget &&
    !isWorkerBudgetExhausted(requester) &&
    !wokePeers.has(reqName) &&
    requester.wakeups < requester.maxWakeups
  ) {
    const latestMsg = runtime.board[runtime.board.length - 1];
    if (latestMsg) {
      requester.inbox.push(latestMsg);
      enqueueWorkerExecution(runtime, requester, "wakeup");
    }
  }
}

async function drainActiveWorkers(runtime, timeoutMs) {
  const pending = Array.from(runtime.activeWorkerPromises || []);
  if (pending.length === 0) {
    return { drained: true, remainingCount: 0 };
  }
  const allSettled = Promise.allSettled(pending).then(() => true);
  if (timeoutMs <= 0) {
    return { drained: false, remainingCount: runtime.activeWorkerPromises.size };
  }
  let timer;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
    timer.unref?.();
  });
  const drained = await Promise.race([allSettled, timeoutPromise]);
  clearTimeout(timer);
  return {
    drained: Boolean(drained),
    remainingCount: runtime.activeWorkerPromises.size,
  };
}

function clearWorkerMergeState(runtime, workerName) {
  if (!runtime || typeof runtime !== "object") return;
  if (Array.isArray(runtime.mergedWorktreeWorkers) && workerName) {
    runtime.mergedWorktreeWorkers = runtime.mergedWorktreeWorkers.filter((n) => n !== workerName);
  }
  if (runtime.worktreeMergeSummary) {
    runtime.worktreeMergeSummary = null;
  }
}

function invalidateWorkerWorktreeRuntime(w, { discarded = false, clearHistory = false } = {}) {
  if (!w) return;
  w.worktreePath = null;
  w.branch = null;
  w.baseCommit = null;
  w.mainBaseCommit = null;
  w.snapshotCommit = null;
  w.seededFiles = [];
  w.stagedUpstreamSnapshots = null;
  if ("actor" in w) {
    w.actor = null;
  }
  if (discarded) {
    w.worktreeDiscarded = true;
    w.worktreeMerged = false;
  } else {
    w.worktreeDiscarded = false;
  }
  if (clearHistory) {
    w.worktreeMerged = false;
    w.diffStat = "";
    w.filesModified = [];
  }
}

async function executeWorkerJob(runtime, worker, reason) {
  if (isSwarmStopped(runtime) || evaluateSwarmBudget(runtime).swarmExceeded) {
    if (worker.status === "pending" || worker.status === "working" || worker.status === "waiting") {
      worker.status = "stopped";
    }
    schedulePersist(runtime);
    return;
  }
  if (worker.exhaustedBudget || isWorkerBudgetExhausted(worker)) {
    worker.exhaustedBudget = true;
    worker.inbox = [];
    worker.status = "stopped";
    schedulePersist(runtime);
    return;
  }

  if (
    worker.isolatedWorktree &&
    worker.actor !== null &&
    (!worker.worktreePath ||
      !fs.existsSync(worker.worktreePath) ||
      !worker.actor.workspaceRoot ||
      !fs.existsSync(worker.actor.workspaceRoot))
  ) {
    invalidateWorkerWorktreeRuntime(worker, { discarded: false, clearHistory: true });
    clearWorkerMergeState(runtime, worker.name);
  }

  const isWakeup = reason === "wakeup" && worker.actor !== null;
  let inboxMessages = [];
  if (isWakeup) {
    if (worker.wakeups >= worker.maxWakeups) {
      worker.inbox = [];
      return;
    }
    inboxMessages = worker.inbox.splice(0, worker.inbox.length);
    worker.wakeups++;
  } else {
    worker.inbox = [];
  }

  worker.status = "working";
  worker.waitingOnPeer = null;
  worker.error = null;
  worker.stagingConflicts = null;
  worker.failedByUpstreamCascade = false;
  schedulePersist(runtime);

  try {
    // 1. Lazily create isolated git worktree on first launch if enabled or if any
    //    direct/transitive upstream dependency ran in an isolated worktree
    let effectiveWorkspace = worker.customWorkspaceRoot || runtime.workspaceRoot;
    if (!worker.actor) {
      const canStageFromSwarmRepo = !worker.customWorkspaceRoot || worker.customWorkspaceRoot === runtime.workspaceRoot;
      const upstreamWorktrees = canStageFromSwarmRepo ? collectIsolatedUpstreamWorkers(runtime, worker) : [];

      if (worker.isolatedWorktree || upstreamWorktrees.length > 0) {
        if (upstreamWorktrees.length === 0 && worker.worktreePath && fs.existsSync(worker.worktreePath)) {
          effectiveWorkspace = worker.worktreePath;
        } else {
          if (isSwarmStopped(runtime)) {
            worker.status = "stopped";
            schedulePersist(runtime);
            return;
          }
          for (const upstream of upstreamWorktrees) {
            if (isSwarmStopped(runtime)) {
              worker.status = "stopped";
              schedulePersist(runtime);
              return;
            }
            if (!upstream.snapshotCommit) {
              const upstreamWorker = runtime.workerMap.get(upstream.name);
              const snap = await snapshotIsolatedWorker(runtime, upstreamWorker);
              if (snap?.snapshotCommit) {
                upstream.snapshotCommit = snap.snapshotCommit;
              }
            }
          }
          if (isSwarmStopped(runtime)) {
            worker.status = "stopped";
            schedulePersist(runtime);
            return;
          }

          worker.isolatedWorktree = true;
          const createWorktreeFn =
            typeof runtime._createWorkerWorktree === "function" ? runtime._createWorkerWorktree : createWorkerWorktree;
          const seedFromWorkspaceFiles = Array.isArray(worker.mergedFilesApplied) ? [...worker.mergedFilesApplied] : [];
          const wt = await createWorktreeFn({
            swarmId: runtime.swarmId,
            workerName: worker.name,
            workspaceRoot: runtime.workspaceRoot,
            dataDir: runtime.cfg.dataDir,
            upstreamWorktrees,
            ...(seedFromWorkspaceFiles.length > 0 ? { seedFromWorkspaceFiles } : {}),
            ...(upstreamWorktrees.length > 0 ? { signal: runtime.abortController.signal } : {}),
          });
          worker.worktreePath = wt.worktreePath;
          worker.branch = wt.branch;
          worker.baseCommit = wt.baseCommit;
          worker.mainBaseCommit = wt.mainBaseCommit || wt.baseCommit;
          worker.snapshotCommit = wt.baseCommit;
          worker.seededFiles = Array.isArray(wt.seededFiles) ? [...wt.seededFiles] : [];
          worker.stagedUpstreamSnapshots = Object.fromEntries(
            upstreamWorktrees.map((u) => [u.name, u.snapshotCommit || null]),
          );
          worker.worktreeDiscarded = false;
          worker.worktreeMerged = false;
          clearWorkerMergeState(runtime, worker.name);
          runtime.worktreesCleanedUp = false;
          runtime.worktreeCleanupErrors = [];
          effectiveWorkspace = wt.effectiveWorkdir || wt.worktreePath;

          if (isSwarmStopped(runtime)) {
            await stopWorkerOnSwarmStop(runtime, worker, { requireDrainTimeout: false });
            return;
          }
          schedulePersist(runtime);
        }
      }

      const peerNames = runtime.workers.filter((w) => w.name !== worker.name).map((w) => w.name);
      const boardTools = buildSwarmBoardToolSpecs(peerNames);
      const usesSwarmRoot = !worker.isolatedWorktree && effectiveWorkspace === runtime.workspaceRoot;

      worker.actor = await createMagpieAgentActor(
        {
          model: worker.requestedModel || runtime.defaultModel,
          endpoint: worker.endpoint,
          inheritWorkspaceRules: worker.inheritWorkspaceRules,
          workspaceRoot: effectiveWorkspace,
          seedFiles: worker.seedFiles,
          allowWrite: worker.allowWrite,
          allowShell: worker.allowShell,
          allowedCommands: worker.allowedCommands,
          deniedCommands: worker.deniedCommands,
          verifyCommand: worker.verifyCommand,
          maxSteps: worker.maxSteps,
          reasoningEffort: worker.reasoningEffort,
          serviceTier: worker.serviceTier,
          system: buildWorkerSystemPrompt(runtime, worker),
          prelistedFiles: usesSwarmRoot ? runtime.sharedFileMap : undefined,
          preloadedModels: runtime.allowedModels,
          preloadedRules: usesSwarmRoot ? runtime.preloadedRules : undefined,
          extraTools: boardTools,
          configOverrides: runtime.configOverrides,
        },
        runtime.env,
      );
      worker.model = worker.actor.resolvedModel;
      schedulePersist(runtime);
    }

    if (isSwarmStopped(runtime)) {
      await stopWorkerOnSwarmStop(runtime, worker);
      return;
    }

    // Per-turn flags tracked by board tool hooks
    const turnFlags = {
      finishedViaTool: false,
      postedPeerRequest: false,
      requestedPeerName: null,
      postedDone: false,
      wokePeers: new Set(),
    };

    const toolExecutor = async (fnName, args, ctx) => {
      if (fnName === "board_read") {
        const since = Math.max(0, Number(args.sinceSeq) || 0);
        const msgs = runtime.board.filter((m) => m.seq > since);
        if (msgs.length > 0) {
          worker.lastSeenSeq = Math.max(worker.lastSeenSeq, msgs[msgs.length - 1].seq);
        }
        return msgs.length > 0 ? formatBoardTranscript(msgs) : `No new board messages since #${since}.`;
      }

      if (fnName === "board_post") {
        const text = String(args.text || "").trim();
        if (!text) return "Error: board_post 'text' must not be empty.";
        if (runtime.board.length >= runtime.maxBoardMessages) {
          return `Error: maxBoardMessages (${runtime.maxBoardMessages}) reached. Call finish_task now with your summary.`;
        }
        const kind = normalizeKind(args.kind, "message");
        const entry = appendBoardMessage(runtime, {
          from: worker.name,
          to: args.to,
          kind,
          text,
        });
        worker.lastSeenSeq = Math.max(worker.lastSeenSeq, entry.seq);
        if (kind === "done") turnFlags.postedDone = true;

        const routed = routeBoardMessageToTargets(runtime, entry);
        for (const a of routed.awakened) turnFlags.wokePeers.add(a);

        if (kind === "fix_request" && routed.awakened.length > 0) {
          turnFlags.postedPeerRequest = true;
          turnFlags.requestedPeerName = routed.awakened[0];
        } else if (kind === "handoff" && worker.role === "verifier" && routed.awakened.length > 0) {
          turnFlags.postedPeerRequest = true;
          turnFlags.requestedPeerName = routed.awakened[0];
        }

        const notes = [`Posted board message #${entry.seq} (${entry.kind}) to ${entry.to.join(", ")}.`];
        if (routed.awakened.length > 0) {
          notes.push(`Woke: ${routed.awakened.map((n) => `@${n}`).join(", ")}.`);
        }
        if (routed.skippedPending.length > 0) {
          notes.push(
            `Note: ${routed.skippedPending.map((n) => `@${n}`).join(", ")} is still pending upstream dependencies and will read this once unlocked.`,
          );
        }
        if (routed.skippedMaxWakeups.length > 0) {
          notes.push(`Note: ${routed.skippedMaxWakeups.map((n) => `@${n}`).join(", ")} reached maxWakeups limit.`);
        }
        return notes.join(" ");
      }

      if (fnName === "finish_task") {
        const summary = String(args.summary || "").trim() || "Task completed.";
        const nextMentionRaw = typeof args.nextMention === "string" ? args.nextMention.trim() : "";

        // Run verifyCommand if configured and dirty or not yet passing
        const workerCanRunShell =
          worker.allowShell || (Array.isArray(worker.allowedCommands) && worker.allowedCommands.length > 0);
        if (
          workerCanRunShell &&
          worker.verifyCommand &&
          (ctx.tracker.dirtySinceVerify || !ctx.tracker.verifyResult || ctx.tracker.verifyResult.exitCode !== 0)
        ) {
          const vRes = await ctx.actor.runVerification(null, ctx.signal);
          syncActorStatsToWorker(worker, ctx.actor.getStats());
          schedulePersist(runtime);
          if (vRes && vRes.exitCode !== 0) {
            return {
              output: [
                `Verification FAILED (exit code ${vRes.exitCode}) for \`${worker.verifyCommand}\`. Fix the failure and call finish_task again:`,
                vRes.stdout ? `STDOUT:\n${vRes.stdout}` : null,
                vRes.stderr ? `STDERR:\n${vRes.stderr}` : null,
              ]
                .filter(Boolean)
                .join("\n\n"),
              stopTurn: false,
            };
          }
        }

        const to = nextMentionRaw ? [normalizeMentionToken(nextMentionRaw)] : ["@coordinator"];
        const doneText = summary.startsWith("[done]") ? summary : `[done] ${summary}`;
        let seq = runtime.board.length;
        if (runtime.board.length < runtime.maxBoardMessages) {
          const entry = appendBoardMessage(runtime, {
            from: worker.name,
            to,
            kind: "done",
            text: doneText,
          });
          seq = entry.seq;
          worker.lastSeenSeq = Math.max(worker.lastSeenSeq, entry.seq);

          if (nextMentionRaw) {
            const routed = routeBoardMessageToTargets(runtime, entry);
            for (const a of routed.awakened) turnFlags.wokePeers.add(a);
          }
        }

        worker.lastSummary = summary;
        turnFlags.finishedViaTool = true;
        turnFlags.postedDone = true;

        return {
          output: `Task marked done and recorded on board as #${seq}.`,
          stopTurn: true,
          finalAnswer: summary,
        };
      }

      return undefined;
    };

    const prompt = isWakeup
      ? buildWakeupPrompt(runtime, worker, inboxMessages)
      : buildInitialWorkerPrompt(runtime, worker);

    if (!isWakeup && runtime.board.length > 0) {
      worker.lastSeenSeq = runtime.board[runtime.board.length - 1].seq;
    }

    const turnRes = await worker.actor.runTurn(prompt, {
      maxSteps: worker.maxSteps,
      maxBudgetUsd: worker.maxBudgetUsd ?? undefined,
      signal: runtime.abortController.signal,
      shouldStop: () => isSwarmStopped(runtime),
      toolExecutor,
      // When worker finishes with text without calling finish_task, still auto-verify unless it paused on a fix_request
      skipAutoVerify: () => turnFlags.postedPeerRequest,
      onProgress: (stats) => {
        syncActorStatsToWorker(worker, stats);
        if (isWorkerBudgetExhausted(worker)) {
          worker.exhaustedBudget = true;
        }
        evaluateSwarmBudget(runtime);
        schedulePersist(runtime, { throttled: true });
      },
    });

    syncActorStatsToWorker(worker, turnRes);
    evaluateSwarmBudget(runtime);

    if (turnRes.stopped || isSwarmStopped(runtime)) {
      await stopWorkerOnSwarmStop(runtime, worker);
      return;
    }

    if (turnRes.exhaustedBudget || isWorkerBudgetExhausted(worker)) {
      worker.exhaustedBudget = true;
      worker.inbox = [];
      worker.status = "stopped";
      const spentLabel = formatUsd(worker.tokens?.estimatedCostUsd) || `$${worker.tokens?.estimatedCostUsd}`;
      const capLabel = formatUsd(worker.maxBudgetUsd) || `$${worker.maxBudgetUsd}`;
      worker.error = `Worker USD budget cap (${capLabel}) reached at ${spentLabel}.`;
      if (turnRes.finalAnswer) {
        worker.lastSummary = turnRes.finalAnswer;
      }
      const hasWt = Boolean(worker.isolatedWorktree && worker.worktreePath);
      appendBoardMessage(runtime, {
        from: "system",
        to: ["@all"],
        kind: "system",
        text: `Worker @${worker.name} stopped: per-worker USD budget cap (${capLabel}) reached (spent ${spentLabel}).${hasWt ? " Isolated git worktree preserved." : ""}`,
      });
      bumpRevision(runtime);
      schedulePersist(runtime);
      return;
    }

    // Refresh worktree modified files if isolated
    if (worker.isolatedWorktree && worker.worktreePath && fs.existsSync(worker.worktreePath)) {
      try {
        const wtSum = await getWorktreeSummary(worker.worktreePath, worker.baseCommit);
        const mergedSet = new Set([...worker.filesModified, ...wtSum.modifiedFiles]);
        worker.filesModified = Array.from(mergedSet).sort((a, b) => a.localeCompare(b));
        if (typeof wtSum.diffStat === "string") {
          worker.diffStat = wtSum.diffStat;
        }
      } catch {
        // ignore
      }
    }

    if (isSwarmStopped(runtime)) {
      await stopWorkerOnSwarmStop(runtime, worker);
      return;
    }

    if (!turnFlags.postedPeerRequest && worker.verifyCommand) {
      if (!worker.verifyResult || worker.actor.tracker.dirtySinceVerify) {
        await worker.actor.runVerification(null, runtime.abortController.signal);
        syncActorStatsToWorker(worker, worker.actor.getStats());
        if (isSwarmStopped(runtime)) {
          await stopWorkerOnSwarmStop(runtime, worker);
          return;
        }
      }

      if (worker.verifyResult?.exitCode !== 0) {
        const exitCode = worker.verifyResult?.exitCode;
        const timedOut = Boolean(worker.verifyResult?.timedOut);
        const excerpt = extractVerifyOutputExcerpt(worker.verifyResult);
        worker.status = "failed";
        const baseError =
          exitCode !== undefined && exitCode !== null
            ? `Verification failed (exit code ${exitCode}${timedOut ? ", timed out" : ""}) for \`${worker.verifyCommand}\`.`
            : `Verification failed (no result) for \`${worker.verifyCommand}\`.`;
        worker.error = excerpt ? `${baseError} ${excerpt.stream}: ${excerpt.text}` : baseError;
        if (turnRes.finalAnswer) {
          worker.lastSummary = turnRes.finalAnswer;
        }
        appendBoardMessage(runtime, {
          from: "system",
          to: ["@all"],
          kind: "system",
          text: `Worker @${worker.name} failed: ${worker.error}`,
        });
        schedulePersist(runtime);
        return;
      }
    }
    if (turnFlags.finishedViaTool) {
      await snapshotIsolatedWorker(runtime, worker);
      if (isSwarmStopped(runtime)) {
        await stopWorkerOnSwarmStop(runtime, worker);
        return;
      }
      worker.status = "done";
      // If this worker was doing rework for a waiting verifier and didn't explicitly mention it, wake the verifier back up!
      wakeReworkRequesterIfWaiting(runtime, worker, turnFlags.wokePeers);
    } else if (turnFlags.postedPeerRequest) {
      // Worker intentionally paused after sending a fix_request/handoff to an active peer
      worker.status = "waiting";
      worker.waitingOnPeer = turnFlags.requestedPeerName;
      if (turnRes.finalAnswer) {
        worker.lastSummary = turnRes.finalAnswer;
      }
    } else {
      // Worker concluded via plain text without calling finish_task
      worker.lastSummary = turnRes.finalAnswer || worker.lastSummary || "Completed.";
      await snapshotIsolatedWorker(runtime, worker);
      if (isSwarmStopped(runtime)) {
        await stopWorkerOnSwarmStop(runtime, worker);
        return;
      }
      worker.status = "done";
      if (!turnFlags.postedDone && runtime.board.length < runtime.maxBoardMessages) {
        const doneText = worker.lastSummary.startsWith("[done]") ? worker.lastSummary : `[done] ${worker.lastSummary}`;
        const entry = appendBoardMessage(runtime, {
          from: worker.name,
          to: ["@coordinator"],
          kind: "done",
          text: doneText,
        });
        worker.lastSeenSeq = Math.max(worker.lastSeenSeq, entry.seq);
      }

      // Notify waiting rework requester if applicable
      wakeReworkRequesterIfWaiting(runtime, worker, turnFlags.wokePeers);
    }

    schedulePersist(runtime);
  } catch (err) {
    if (isSwarmStopped(runtime)) {
      await stopWorkerOnSwarmStop(runtime, worker, { persist: false });
    } else {
      worker.status = "failed";
      worker.error = err instanceof Error ? err.message : String(err);
      if (Array.isArray(err?.conflicts) && err.conflicts.length > 0) {
        worker.stagingConflicts = err.conflicts.map((c) => ({
          file: c.file,
          reason: c.reason,
          workers: Array.isArray(c.workers) ? [...c.workers] : [],
        }));
      }
      appendBoardMessage(runtime, {
        from: "system",
        to: ["@all"],
        kind: "system",
        text: `Worker @${worker.name} failed: ${worker.error}`,
      });
    }
    schedulePersist(runtime);
  }
}

async function recordWorktreeMergeOutcome(runtimeOrSnapshot, isLive, mergeResult, boardText, env) {
  const summaryObj = {
    ...mergeResult,
    mergedWorkers: [...(mergeResult.mergedWorkers || [])],
    conflicts: [...(mergeResult.conflicts || [])],
    filesApplied: [...(mergeResult.filesApplied || [])],
    skippedWorkers: cloneSkippedWorkers(mergeResult.skippedWorkers),
    mergedAt: new Date().toISOString(),
  };

  if (isLive) {
    runtimeOrSnapshot.worktreeMergeSummary = summaryObj;
    appendBoardMessage(runtimeOrSnapshot, {
      from: "system",
      to: ["@all"],
      kind: "system",
      text: boardText,
    });
    await schedulePersist(runtimeOrSnapshot);
  } else {
    runtimeOrSnapshot.worktreeMergeSummary = summaryObj;
    runtimeOrSnapshot.revision = (Number.isInteger(runtimeOrSnapshot.revision) ? runtimeOrSnapshot.revision : 0) + 1;
    runtimeOrSnapshot.updatedAt = new Date().toISOString();
    runtimeOrSnapshot.board = Array.isArray(runtimeOrSnapshot.board) ? runtimeOrSnapshot.board : [];
    runtimeOrSnapshot.board.push({
      seq: runtimeOrSnapshot.board.length + 1,
      timestamp: runtimeOrSnapshot.updatedAt,
      from: "system",
      to: ["@all"],
      kind: "system",
      text: boardText,
    });
    await persistSwarmSnapshot(getSwarmFilePath(runtimeOrSnapshot.swarmId, env), runtimeOrSnapshot);
    updateRecentTerminalSnapshotIfCached(resolveDataDir(env), runtimeOrSnapshot);
  }
}

function buildCachedMergeResult(cached, fallbackSkippedWorkers = []) {
  const cachedResult = {
    ok: Boolean(cached.ok),
    mergedWorkers: [...(cached.mergedWorkers || [])],
    conflicts: [...(cached.conflicts || [])],
    filesApplied: [...(cached.filesApplied || [])],
    skippedWorkers: Array.isArray(cached.skippedWorkers)
      ? cloneSkippedWorkers(cached.skippedWorkers)
      : cloneSkippedWorkers(fallbackSkippedWorkers),
  };
  if (typeof cached.reason === "string" && cached.reason) {
    cachedResult.reason = cached.reason;
  }
  return cachedResult;
}

function normalizeWorkerNameFilter(rawWorkers) {
  if (rawWorkers === undefined) return null;
  if (!Array.isArray(rawWorkers)) {
    throw new Error("'workers' must be a non-empty array of worker names (omit 'workers' to target all workers).");
  }
  if (rawWorkers.length === 0) {
    throw new Error("'workers' cannot be empty; omit 'workers' to target all workers.");
  }
  const seen = new Set();
  const names = [];
  for (const raw of rawWorkers) {
    if (typeof raw !== "string") {
      throw new Error("'workers' must contain only non-empty worker name strings.");
    }
    const cleaned = raw.trim().replace(/^@/, "").trim();
    if (!cleaned) {
      throw new Error("'workers' must contain only non-empty worker name strings.");
    }
    if (seen.has(cleaned)) continue;
    seen.add(cleaned);
    names.push(cleaned);
  }
  return names;
}

function normalizeAllowPartialFinalizeOption(rawValue) {
  if (rawValue === undefined) return false;
  if (typeof rawValue !== "boolean") {
    throw new Error("'allowPartialFinalize' must be a boolean (true or false).");
  }
  return rawValue === true;
}

function getMergedWorkerNameSet(runtimeOrSnapshot) {
  const merged = new Set();
  for (const w of runtimeOrSnapshot?.workers || []) {
    if (w?.worktreeMerged === true && typeof w.name === "string" && w.name) {
      merged.add(w.name);
    }
  }
  for (const name of runtimeOrSnapshot?.mergedWorktreeWorkers || []) {
    if (typeof name === "string" && name) {
      merged.add(name);
    }
  }
  if (
    runtimeOrSnapshot?.worktreeMergeSummary?.ok === true &&
    Array.isArray(runtimeOrSnapshot.worktreeMergeSummary.mergedWorkers)
  ) {
    for (const name of runtimeOrSnapshot.worktreeMergeSummary.mergedWorkers) {
      if (typeof name === "string" && name) {
        merged.add(name);
      }
    }
  }
  return merged;
}

function assertSwarmNotRunningForWorktreeMutation(target, safeId, actionLabel) {
  if (!target || typeof target !== "object") return;
  if (target._retryInProgress) {
    throw new Error(
      `Cannot ${actionLabel} worktrees while swarm "${safeId}" has a retry in progress. Stop the swarm first.`,
    );
  }
  if (target._mergeInProgress && actionLabel !== "merge") {
    throw new Error(`Cannot ${actionLabel} worktrees while swarm "${safeId}" has a worktree merge in progress.`);
  }
  if (target.status === "running") {
    const ownerPid = target.ownerPid;
    const foreignAlive =
      Number.isInteger(ownerPid) && ownerPid > 0 && ownerPid !== process.pid && isProcessAlive(ownerPid);
    const ownerNote = foreignAlive ? ` (owned by active process PID ${ownerPid})` : "";
    throw new Error(
      `Cannot ${actionLabel} worktrees while swarm "${safeId}" is still running${ownerNote}. Stop the swarm first.`,
    );
  }
  const allWorkers = Array.isArray(target.workers) ? target.workers : [];
  const activeWorkers = allWorkers.filter(
    (w) => w && (w.isRunningTurn || w.queuedInScheduler || w.status === "working" || w.status === "waiting"),
  );
  if (
    activeWorkers.length > 0 ||
    (target.runningCount || 0) > 0 ||
    (Array.isArray(target.queue) && target.queue.length > 0)
  ) {
    const activeNames = activeWorkers.map((w) => `@${w.name}`).join(", ");
    const detail = activeNames ? ` (${activeNames})` : "";
    throw new Error(
      `Cannot ${actionLabel} worktrees while worker(s) in swarm "${safeId}" are still active${detail}. Stop the swarm first.`,
    );
  }
}

function findUnmergedAncestorConflicts(allWorkers, selectedNameSet, mergedNameSet = new Set()) {
  const byName = new Map((allWorkers || []).map((w) => [w.name, w]));
  const allNameSet = new Set(byName.keys());
  const transitiveDeps = resolveTransitiveDependsOn(allWorkers || [], allNameSet);
  const conflicts = [];

  for (const name of selectedNameSet) {
    const ancestors = transitiveDeps.get(name) || [];
    const missingUnmerged = [];
    for (const ancName of ancestors) {
      const anc = byName.get(ancName);
      if (!anc?.isolatedWorktree) continue;
      if (selectedNameSet.has(ancName) && anc.status === "done") continue;
      if (mergedNameSet.has(ancName) || anc.worktreeMerged === true) continue;
      missingUnmerged.push(ancName);
    }
    if (missingUnmerged.length > 0) {
      missingUnmerged.sort((a, b) => a.localeCompare(b));
      conflicts.push({
        file: "*",
        reason: "unmerged-dependency",
        workers: [name],
        missingDependencies: missingUnmerged,
      });
    }
  }
  return conflicts;
}

function findIncompleteRetryableWorkers(runtimeOrSnapshot) {
  if (!runtimeOrSnapshot || typeof runtimeOrSnapshot !== "object") return [];
  if (runtimeOrSnapshot.status === "stopped" || runtimeOrSnapshot.partialMergeFinalized === true) {
    return [];
  }
  const allWorkers = Array.isArray(runtimeOrSnapshot.workers) ? runtimeOrSnapshot.workers : [];
  return allWorkers.filter((w) => w && w.status !== "done" && w.status !== "stopped");
}

function getSwarmWorktreeMergeLockPath(swarmFilePath) {
  return `${swarmFilePath}.worktree-merge`;
}

function getWorktreeMergeSelectionKey(requestedNames, allowPartialFinalize = false) {
  const normalizedAllowPartialFinalize = normalizeAllowPartialFinalizeOption(allowPartialFinalize);
  const workersPart =
    !Array.isArray(requestedNames) || requestedNames.length === 0
      ? "*"
      : [...requestedNames].sort((a, b) => a.localeCompare(b)).join("\0");
  return `${normalizedAllowPartialFinalize ? "partial=1" : "partial=0"}\0${workersPart}`;
}

function cloneMergeResult(result) {
  if (!result || typeof result !== "object") return result;
  return {
    ...result,
    mergedWorkers: Array.isArray(result.mergedWorkers) ? [...result.mergedWorkers] : [],
    conflicts: Array.isArray(result.conflicts)
      ? result.conflicts.map((c) => ({
          ...c,
          ...(Array.isArray(c?.workers) ? { workers: [...c.workers] } : {}),
          ...(Array.isArray(c?.missingDependencies) ? { missingDependencies: [...c.missingDependencies] } : {}),
        }))
      : [],
    filesApplied: Array.isArray(result.filesApplied) ? [...result.filesApplied] : [],
    skippedWorkers: cloneSkippedWorkers(result.skippedWorkers),
    ...(Array.isArray(result.incompleteWorkers)
      ? {
          incompleteWorkers: result.incompleteWorkers.map((item) =>
            item && typeof item === "object" ? { ...item } : item,
          ),
        }
      : {}),
  };
}

async function runSerializedWorktreeMerge({ dataDir, swarmId, swarmFilePath, workersKey, execute }) {
  const mergeKey = getTerminalCacheKey(dataDir, swarmId);

  while (true) {
    const existing = worktreeMergeInFlight.get(mergeKey);
    if (existing) {
      if (existing.workersKey === workersKey) {
        const res = await existing.promise;
        return {
          mergeResult: cloneMergeResult(res.mergeResult),
          snapshot: res.snapshot ?? null,
          coalesced: true,
        };
      }
      await existing.promise.catch(() => {});
      continue;
    }

    const entry = { workersKey, promise: null };
    const lockTarget = getSwarmWorktreeMergeLockPath(swarmFilePath);
    entry.promise = withJsonFileLock(lockTarget, execute).finally(() => {
      if (worktreeMergeInFlight.get(mergeKey) === entry) {
        worktreeMergeInFlight.delete(mergeKey);
      }
    });
    worktreeMergeInFlight.set(mergeKey, entry);

    const res = await entry.promise;
    return {
      mergeResult: cloneMergeResult(res.mergeResult),
      snapshot: res.snapshot ?? null,
      coalesced: false,
    };
  }
}

async function performWorktreeMerge(runtimeOrSnapshot, env = process.env, options = {}) {
  const safeId = sanitizeSwarmId(runtimeOrSnapshot?.swarmId);
  const dataDir = runtimeOrSnapshot?.dataDir || resolveDataDir(env);
  const swarmFilePath = runtimeOrSnapshot?.filePath || getSwarmFilePath(safeId, env);
  const requestedNames = normalizeWorkerNameFilter(options?.workers);
  const allowPartialFinalize = normalizeAllowPartialFinalizeOption(options?.allowPartialFinalize);
  const normalizedOptions = { ...options, allowPartialFinalize };
  const workersKey = getWorktreeMergeSelectionKey(requestedNames, allowPartialFinalize);

  const { mergeResult } = await runSerializedWorktreeMerge({
    dataDir,
    swarmId: safeId,
    swarmFilePath,
    workersKey,
    execute: async () => {
      const result = await performWorktreeMergeUnlocked(runtimeOrSnapshot, env, normalizedOptions);
      return { mergeResult: result };
    },
  });
  return mergeResult;
}

async function performWorktreeMergeUnlocked(runtimeOrSnapshot, env = process.env, options = {}) {
  const isLive = Boolean(runtimeOrSnapshot?.workerMap);
  const workspaceRoot = runtimeOrSnapshot.workspaceRoot;
  const allWorkers = Array.isArray(runtimeOrSnapshot.workers) ? runtimeOrSnapshot.workers : [];
  const allWorkerByName = new Map(allWorkers.map((w) => [w.name, w]));
  const requestedNames = normalizeWorkerNameFilter(options?.workers);
  const allowPartialFinalize = normalizeAllowPartialFinalizeOption(options?.allowPartialFinalize);

  if (requestedNames) {
    const unknown = requestedNames.filter((name) => !allWorkerByName.has(name));
    if (unknown.length > 0) {
      throw new Error(`Unknown worker(s) requested for merge: ${unknown.map((n) => `@${n}`).join(", ")}.`);
    }
  }

  const requestedSet = requestedNames ? new Set(requestedNames) : null;
  const isolatedWorkers = allWorkers.filter((w) => w.isolatedWorktree && w.worktreePath);

  if (isolatedWorkers.length === 0) {
    if (!requestedSet && runtimeOrSnapshot.worktreeMergeSummary?.ok === true) {
      return buildCachedMergeResult(runtimeOrSnapshot.worktreeMergeSummary, []);
    }
    return {
      ok: true,
      mergedWorkers: [],
      conflicts: [],
      filesApplied: [],
      skippedWorkers: [],
    };
  }

  const eligibleWorkers = [];
  const skippedWorkers = [];
  for (const w of isolatedWorkers) {
    if (requestedSet && !requestedSet.has(w.name)) {
      skippedWorkers.push({
        name: w.name,
        status: w.status || "unknown",
        reason: "not selected for merge",
      });
      continue;
    }
    if (w.status === "done") {
      eligibleWorkers.push(w);
    } else {
      const status = w.status || "unknown";
      skippedWorkers.push({
        name: w.name,
        status,
        reason: `worker status is "${status}" (only "done" workers can be merged)`,
      });
    }
  }

  const skippedListText = skippedWorkers.map((w) => `${w.name} (${w.status})`).join(", ");

  if (eligibleWorkers.length === 0) {
    if (!requestedSet && runtimeOrSnapshot.worktreeMergeSummary?.ok === true) {
      return buildCachedMergeResult(runtimeOrSnapshot.worktreeMergeSummary, skippedWorkers);
    }
    const reason = requestedNames
      ? `No selected completed isolated workers eligible for merge (requested: ${requestedNames.join(", ")}); skipped: ${skippedListText || "none"}.`
      : `No completed isolated workers eligible for merge; skipped: ${skippedListText}.`;
    const noEligibleResult = {
      ok: false,
      mergedWorkers: [],
      conflicts: [],
      filesApplied: [],
      skippedWorkers: cloneSkippedWorkers(skippedWorkers),
      reason,
    };
    await recordWorktreeMergeOutcome(
      runtimeOrSnapshot,
      isLive,
      noEligibleResult,
      `Worktree merge skipped: ${reason}`,
      env,
    );
    return noEligibleResult;
  }

  // Filter eligible worktrees to those that still exist on disk
  const existingWorktrees = eligibleWorkers.filter((w) => fs.existsSync(w.worktreePath));
  if (existingWorktrees.length === 0 && !requestedSet && runtimeOrSnapshot.worktreeMergeSummary) {
    return buildCachedMergeResult(runtimeOrSnapshot.worktreeMergeSummary, skippedWorkers);
  }
  if (existingWorktrees.length === 0) {
    const reason = `Selected worker worktree(s) no longer exist on disk.`;
    return {
      ok: false,
      mergedWorkers: [],
      conflicts: [],
      filesApplied: [],
      skippedWorkers: cloneSkippedWorkers(skippedWorkers),
      reason,
    };
  }

  const existingNameSet = new Set(existingWorktrees.map((w) => w.name));

  // Block partial merges while incomplete/failed retryable workers remain unless caller explicitly finalizes.
  // Do not mutate worktreeMergeSummary so autoMergeWorktrees remains eligible after retryFailedWorkers.
  const incompleteRetryableWorkers = findIncompleteRetryableWorkers(runtimeOrSnapshot);
  if (incompleteRetryableWorkers.length > 0 && !allowPartialFinalize) {
    const incompleteWorkers = incompleteRetryableWorkers.map((w) => ({
      name: w.name,
      status: w.status || "unknown",
    }));
    const incompleteText = incompleteWorkers.map((w) => `@${w.name} (${w.status})`).join(", ");
    const reason = `Partial worktree merge blocked while retryable incomplete/failed worker(s) remain: ${incompleteText}. Call retryFailedWorkers first to finish the DAG, or re-run merge with allowPartialFinalize: true to merge completed worktrees and permanently disable retries.`;
    return {
      ok: false,
      mergedWorkers: [],
      conflicts: [],
      filesApplied: [],
      skippedWorkers: cloneSkippedWorkers(skippedWorkers),
      incompleteWorkers,
      partialMergeBlocked: true,
      reason,
    };
  }

  // Enforce DAG dependency ordering for both selective and unfiltered merges:
  // refuse to merge a downstream worker unless every isolated upstream ancestor has already been
  // merged cleanly or is included in this merge batch (missing, failed, or discarded ancestors block merge).
  const mergedNameSet = getMergedWorkerNameSet(runtimeOrSnapshot);
  const depConflicts = findUnmergedAncestorConflicts(allWorkers, existingNameSet, mergedNameSet);
  if (depConflicts.length > 0) {
    const depDetails = depConflicts
      .map(
        (c) =>
          `@${c.workers[0]} requires unmerged ancestor(s): ${c.missingDependencies.map((d) => `@${d}`).join(", ")}`,
      )
      .join("; ");
    const depResult = {
      ok: false,
      mergedWorkers: [],
      conflicts: depConflicts,
      filesApplied: [],
      skippedWorkers: cloneSkippedWorkers(skippedWorkers),
      reason: `Worktree merge blocked by unmerged DAG dependencies: ${depDetails}.`,
    };
    await recordWorktreeMergeOutcome(
      runtimeOrSnapshot,
      isLive,
      depResult,
      `Worktree merge aborted: ${depResult.reason}`,
      env,
    );
    return depResult;
  }

  const effectiveDeps = resolveTransitiveDependsOn(allWorkers, existingNameSet);
  const mergeWorktreesFn =
    typeof options?._mergeWorktrees === "function" ? options._mergeWorktrees : mergeSwarmWorktrees;
  const cleanupWorktreesFn =
    typeof options?._cleanupWorktrees === "function" ? options._cleanupWorktrees : cleanupSwarmWorktrees;

  const rawMergeResult = await mergeWorktreesFn({
    workspaceRoot,
    workers: existingWorktrees.map((w) => ({
      name: w.name,
      worktreePath: w.worktreePath,
      branch: w.branch || getWorkerWorktreeBranch(runtimeOrSnapshot.swarmId, w.name),
      baseCommit: w.baseCommit || null,
      mainBaseCommit: w.mainBaseCommit || null,
      dependsOn: effectiveDeps.get(w.name) || [],
      seededFiles: Array.isArray(w.seededFiles) ? [...w.seededFiles] : [],
    })),
  });

  const { appliedFilesByWorker: rawAppliedByWorker, ...mergeResultCore } = rawMergeResult;
  const mergeResult = {
    ...mergeResultCore,
    skippedWorkers: cloneSkippedWorkers(skippedWorkers),
  };

  // Clean up eligible worker worktrees only when the entire merge succeeded (keep all worktrees intact on conflict for retry, and preserve skipped/unselected worktrees).
  const mergedSet = new Set(mergeResult.mergedWorkers);
  const mergedWorktreeWorkers = mergeResult.ok ? existingWorktrees.filter((w) => mergedSet.has(w.name)) : [];
  if (mergeResult.ok && mergedWorktreeWorkers.length > 0) {
    for (const w of mergedWorktreeWorkers) {
      w.worktreeMerged = true;
      w.worktreeDiscarded = false;
      const newlyApplied = Array.isArray(rawAppliedByWorker?.[w.name]) ? rawAppliedByWorker[w.name] : [];
      w.mergedFilesApplied = Array.from(
        new Set([...(Array.isArray(w.mergedFilesApplied) ? w.mergedFilesApplied : []), ...newlyApplied]),
      ).sort((a, b) => a.localeCompare(b));
      w.seededFiles = [];
    }
    runtimeOrSnapshot.mergedWorktreeWorkers = Array.from(new Set([...mergedNameSet, ...mergeResult.mergedWorkers]));
  }
  const toCleanup = mergedWorktreeWorkers.map((w) => ({
    worktreePath: w.worktreePath,
    branch: w.branch || getWorkerWorktreeBranch(runtimeOrSnapshot.swarmId, w.name),
  }));

  if (toCleanup.length > 0) {
    const cleanupResult = await cleanupWorktreesFn({ workspaceRoot, worktrees: toCleanup });
    const removedSet = new Set(
      (Array.isArray(cleanupResult?.removed) ? cleanupResult.removed : [])
        .filter((p) => typeof p === "string" && p.trim())
        .map((p) => path.resolve(p)),
    );
    for (const w of mergedWorktreeWorkers) {
      const absWt = w.worktreePath ? path.resolve(w.worktreePath) : "";
      if (!absWt || removedSet.has(absWt) || !fs.existsSync(absWt)) {
        w.worktreePath = null;
        w.branch = null;
        if ("actor" in w) {
          w.actor = null;
        }
      }
    }
    const anyRemaining = allWorkers.some((w) => w?.isolatedWorktree && w.worktreePath);
    if (!anyRemaining) {
      runtimeOrSnapshot.worktreesCleanedUp = true;
      runtimeOrSnapshot.worktreeCleanupErrors = [];
    }
  }

  // Accumulate previously merged workers/files on the persisted summary across sequential selective merges
  const prevSummary = runtimeOrSnapshot.worktreeMergeSummary;
  const persistedSummaryInput = mergeResult.ok
    ? {
        ...mergeResult,
        mergedWorkers: Array.from(
          new Set([...getMergedWorkerNameSet(runtimeOrSnapshot), ...mergeResult.mergedWorkers]),
        ),
        filesApplied: Array.from(
          new Set([
            ...(prevSummary?.ok === true && Array.isArray(prevSummary.filesApplied) ? prevSummary.filesApplied : []),
            ...mergeResult.filesApplied,
          ]),
        ),
        skippedWorkers: cloneSkippedWorkers(
          skippedWorkers.filter((sw) => {
            const wObj = allWorkerByName.get(sw.name);
            return Boolean(wObj?.worktreePath);
          }),
        ),
      }
    : mergeResult;

  const finalizedPartialMerge = Boolean(
    allowPartialFinalize && incompleteRetryableWorkers.length > 0 && mergeResult.ok,
  );
  if (finalizedPartialMerge) {
    runtimeOrSnapshot.partialMergeFinalized = true;
    if (!isLive) {
      runtimeOrSnapshot.canRetryLive = false;
    }
  }

  const skippedSuffix =
    skippedWorkers.length > 0
      ? requestedSet
        ? ` Preserved/skipped worker(s): ${skippedListText}.`
        : ` Skipped non-completed worker(s): ${skippedListText}.`
      : "";
  const finalizedSuffix = finalizedPartialMerge ? " Partial merge finalized; retries disabled." : "";
  const boardText = mergeResult.ok
    ? `Merged isolated worktrees cleanly: ${mergeResult.filesApplied.length} file(s) applied from [${mergeResult.mergedWorkers.join(", ")}].${skippedSuffix}${finalizedSuffix}`
    : `Worktree merge aborted with ${mergeResult.conflicts.length} conflict(s); no files were applied and all worktrees were preserved for retry.${skippedSuffix}`;

  await recordWorktreeMergeOutcome(runtimeOrSnapshot, isLive, persistedSummaryInput, boardText, env);

  return finalizedPartialMerge ? { ...mergeResult, partialMergeFinalized: true } : mergeResult;
}

async function readSnapshotFromDisk(swarmId, env = process.env) {
  let filePath;
  try {
    filePath = getSwarmFilePath(swarmId, env);
  } catch {
    return null;
  }
  try {
    const raw = await fsp.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Checks whether a disk-only `"running"` snapshot is owned by a dead or missing process
 * and, if so, reconciles it to `"stopped"` while preserving isolated worktrees on disk.
 */
async function reconcileDiskSnapshotIfDead(snap, swarmId, env = process.env) {
  if (!snap || typeof snap !== "object" || snap.status !== "running") {
    return { snapshot: snap, reconciled: false };
  }

  const ownerPid = snap.ownerPid;
  // A disk-only swarm (absent from activeSwarms) whose ownerPid equals our own PID
  // cannot actually be running in this process; treat missing, self, or dead PIDs as dead.
  const ownerAlive = Number.isInteger(ownerPid) && ownerPid > 0 && ownerPid !== process.pid && isProcessAlive(ownerPid);

  if (ownerAlive) {
    return { snapshot: snap, reconciled: false };
  }

  const filePath = getSwarmFilePath(swarmId, env);
  if (reconcileInFlight.has(filePath)) {
    const existing = await reconcileInFlight.get(filePath);
    return { snapshot: existing || snap, reconciled: Boolean(existing) };
  }

  const runPromise = (async () => {
    // Re-read latest on-disk state inside serialized critical section
    const latest = (await readSnapshotFromDisk(swarmId, env)) || snap;
    if (latest.status !== "running") {
      return latest;
    }

    const prevOwnerPid = Number.isInteger(latest.ownerPid) && latest.ownerPid > 0 ? latest.ownerPid : null;
    const nowIso = new Date().toISOString();
    latest.status = "stopped";
    latest.ownerPid = null;
    latest.ownerStartedAt = null;
    latest.revision = (Number.isInteger(latest.revision) ? latest.revision : 1) + 1;
    latest.updatedAt = nowIso;

    let preservedWorktreeCount = 0;
    for (const w of latest.workers || []) {
      if (!w || typeof w !== "object") continue;
      if (w.status === "pending" || w.status === "working" || w.status === "waiting") {
        w.status = "stopped";
      }
      if (w.isolatedWorktree && w.worktreePath) {
        preservedWorktreeCount++;
      }
    }
    if (preservedWorktreeCount > 0 && latest.worktreesCleanedUp !== true) {
      latest.worktreesCleanedUp = false;
    }

    const ownerDesc = prevOwnerPid
      ? `owner process (PID ${prevOwnerPid}) is no longer running`
      : "owning process metadata (ownerPid) is missing";
    const wtNote =
      preservedWorktreeCount > 0
        ? ` Preserved ${preservedWorktreeCount} isolated worktree(s) on disk for inspection or merge.`
        : "";
    const recoveryText = `Swarm reconciled to stopped because ${ownerDesc}.${wtNote} No live workers are active to process new messages.`;

    latest.board = Array.isArray(latest.board) ? latest.board : [];
    latest.board.push({
      seq: latest.board.length + 1,
      timestamp: nowIso,
      from: "system",
      to: ["@all"],
      kind: "system",
      text: recoveryText,
    });

    try {
      await persistSwarmSnapshot(filePath, latest);
    } catch {
      // Non-fatal persistence error; still return reconciled snapshot in memory
    }
    updateRecentTerminalSnapshotIfCached(resolveDataDir(env), latest);
    return latest;
  })().finally(() => {
    reconcileInFlight.delete(filePath);
  });

  reconcileInFlight.set(filePath, runPromise);
  const reconciledSnap = await runPromise;
  return { snapshot: reconciledSnap, reconciled: true };
}

/**
 * Starts a persistent DAG + Actor-Model Magpie Swarm.
 * - `background: true` -> launches asynchronously and returns `{ swarmId, snapshot }` immediately.
 * - `background: false` (default) -> waits up to `waitTimeoutSec` (default 480s) and returns
 *   `{ swarmId, snapshot, timedOutWaiting }`.
 */
export async function startMagpieSwarm(params = {}, env = process.env) {
  const rawWorkers = Array.isArray(params.workers) ? params.workers.slice(0, 12) : [];
  if (rawWorkers.length === 0) {
    throw new Error("'workers' must be a non-empty array of worker specs.");
  }

  const topAllowWrite = assertOptionalBoolean(params.allowWrite, "allowWrite") ?? false;
  const topAllowShell = assertOptionalBoolean(params.allowShell, "allowShell") ?? false;
  const topAllowedCommands = assertOptionalCommandList(params.allowedCommands, "allowedCommands");
  const topDeniedCommands = assertOptionalCommandList(params.deniedCommands, "deniedCommands");
  const topMaxBudgetUsd = assertOptionalMaxBudgetUsd(params.maxBudgetUsd, "maxBudgetUsd") ?? null;
  const topVerifyCommand = typeof params.verifyCommand === "string" ? params.verifyCommand.trim() : "";

  const cfg = resolveRuntimeConfig(params.configOverrides || {}, env);
  const topShellPolicy = resolveShellPolicy({
    allowShell: topAllowShell,
    allowedCommands: topAllowedCommands,
    deniedCommands: topDeniedCommands,
    config: cfg,
  });
  if (topVerifyCommand) {
    assertVerifyCommandAllowed(topVerifyCommand, topShellPolicy);
  }
  const workspaceRoot = canonicalizeExistingPath(params.workspaceRoot || process.cwd());
  const background = Boolean(params.background);
  const waitTimeoutSec = Math.max(1, Math.min(3600, Number(params.waitTimeoutSec) || DEFAULT_WAIT_TIMEOUT_SEC));
  const maxBoardMessages = Math.max(10, Math.min(500, Number(params.maxBoardMessages) || DEFAULT_MAX_BOARD_MESSAGES));
  const autoMergeWorktrees = Boolean(params.autoMergeWorktrees);
  const persistThrottleMs =
    params.persistThrottleMs !== undefined &&
    Number.isFinite(Number(params.persistThrottleMs)) &&
    Number(params.persistThrottleMs) >= 0
      ? Number(params.persistThrottleMs)
      : DEFAULT_PROGRESS_PERSIST_INTERVAL_MS;

  // Normalize worker definitions and validate DAG upfront
  const workerStates = rawWorkers.map((spec, idx) => {
    const rawName = String(spec?.name || `worker-${idx + 1}`).trim();
    if (!rawName) {
      throw new Error(`Worker at index ${idx} has an empty name.`);
    }
    const task = String(spec?.task || "").trim();
    if (!task) {
      throw new Error(`Worker "${rawName}" requires a non-empty 'task'.`);
    }
    const dependsOn = Array.isArray(spec?.dependsOn)
      ? Array.from(
          new Set(
            spec.dependsOn
              .map((d) =>
                String(d || "")
                  .trim()
                  .replace(/^@/, ""),
              )
              .filter(Boolean),
          ),
        )
      : [];

    const specAllowWrite = assertOptionalBoolean(spec?.allowWrite, "allowWrite", `Worker "${rawName}"`);
    const specAllowShell = assertOptionalBoolean(spec?.allowShell, "allowShell", `Worker "${rawName}"`);
    const specAllowedCommands = assertOptionalCommandList(
      spec?.allowedCommands,
      "allowedCommands",
      `Worker "${rawName}"`,
    );
    const specDeniedCommands = assertOptionalCommandList(spec?.deniedCommands, "deniedCommands", `Worker "${rawName}"`);
    const workerMaxBudgetUsd =
      assertOptionalMaxBudgetUsd(spec?.maxBudgetUsd, "maxBudgetUsd", `Worker "${rawName}"`) ?? null;
    const workerAllowWrite = specAllowWrite !== undefined ? specAllowWrite : topAllowWrite;
    const workerAllowShell = specAllowShell !== undefined ? specAllowShell : topAllowShell;
    const workerShellPolicy = resolveShellPolicy({
      allowShell: workerAllowShell,
      allowedCommands: specAllowedCommands !== undefined ? specAllowedCommands : topShellPolicy.allowedCommands,
      deniedCommands: specDeniedCommands !== undefined ? specDeniedCommands : topShellPolicy.deniedCommands,
      config: cfg,
    });
    const rawVerifyCommand =
      spec?.verifyCommand !== undefined
        ? spec.verifyCommand
        : workerAllowWrite && workerShellPolicy.canRunCommand
          ? topVerifyCommand
          : "";
    const verifyCommand = typeof rawVerifyCommand === "string" ? rawVerifyCommand.trim() : "";
    if (verifyCommand) {
      assertVerifyCommandAllowed(verifyCommand, workerShellPolicy, `Worker "${rawName}"`);
    }

    return {
      name: rawName,
      task,
      role: normalizeRole(spec?.role),
      requestedModel: spec?.model || params.model || undefined,
      model: spec?.model || params.model || cfg.defaultModel,
      dependsOn,
      phase: 0,
      status: "pending",
      seedFiles: Array.isArray(spec?.seedFiles) ? [...spec.seedFiles] : [],
      customWorkspaceRoot: spec?.workspaceRoot ? canonicalizeExistingPath(spec.workspaceRoot) : null,
      allowWrite: workerAllowWrite,
      allowShell: workerAllowShell,
      allowedCommands: [...workerShellPolicy.allowedCommands],
      deniedCommands: [...workerShellPolicy.deniedCommands],
      isolatedWorktree: Boolean(
        spec?.isolatedWorktree !== undefined
          ? spec.isolatedWorktree
          : workerAllowWrite
            ? params.isolatedWorktree
            : false,
      ),
      worktreePath: null,
      branch: null,
      baseCommit: null,
      mainBaseCommit: null,
      snapshotCommit: null,
      stagedUpstreamSnapshots: null,
      stagingConflicts: null,
      verifyCommand,
      maxSteps: Math.max(1, Math.min(50, Number(spec?.maxSteps ?? params.maxSteps) || 16)),
      maxWakeups: Math.max(1, Math.min(20, Number(spec?.maxWakeups) || DEFAULT_MAX_WAKEUPS)),
      maxBudgetUsd: workerMaxBudgetUsd,
      exhaustedBudget: false,
      endpoint: spec?.endpoint ?? params.endpoint,
      inheritWorkspaceRules: spec?.inheritWorkspaceRules ?? params.inheritWorkspaceRules,
      // Strictly preserve native defaults: NEVER inject reasoningEffort or serviceTier unless explicitly passed!
      reasoningEffort: spec?.reasoningEffort ?? params.reasoningEffort,
      serviceTier: spec?.serviceTier ?? params.serviceTier,
      customSystem: typeof spec?.system === "string" ? spec.system.trim() : "",
      protocolsUsed: [],
      stepsExecuted: 0,
      wakeups: 0,
      filesRead: [],
      filesModified: [],
      diffStat: "",
      worktreeMerged: false,
      worktreeDiscarded: false,
      mergedFilesApplied: [],
      seededFiles: [],
      verifyResult: null,
      tokens: buildWorkerTokensFromUsage(),
      lastSummary: "",
      error: null,
      // Internal runtime-only actor fields (never serialized to snapshot)
      actor: null,
      inbox: [],
      lastSeenSeq: 0,
      isRunningTurn: false,
      queuedInScheduler: false,
      waitingOnPeer: null,
      reworkRequester: null,
      failedByUpstreamCascade: false,
    };
  });

  validateAndPhaseDag(workerStates);

  // Verify Git repository upfront if any worker uses isolatedWorktree
  const needsWorktree = workerStates.some((w) => w.isolatedWorktree);
  if (needsWorktree) {
    const gitInfo = await detectGitRepo(workspaceRoot);
    if (!gitInfo.isGitRepo) {
      throw new Error(
        `isolatedWorktree=true requires workspaceRoot ("${workspaceRoot}") to be inside a Git repository.`,
      );
    }
  }

  // Pre-fetch allowed models, workspace file map, and workspace rules ONCE across all workers
  const sharedFileMap = [];
  const shouldPreloadRules = workerStates.some(
    (w) =>
      w.inheritWorkspaceRules !== false &&
      !w.isolatedWorktree &&
      (!w.customWorkspaceRoot || w.customWorkspaceRoot === workspaceRoot),
  );
  const [{ allowedModels }, , preloadedRules] = await Promise.all([
    fetchMagpieModels({ config: cfg }),
    walkWorkspaceFiles(workspaceRoot, workspaceRoot, sharedFileMap, 100),
    shouldPreloadRules ? loadWorkspaceRules(workspaceRoot) : Promise.resolve(null),
  ]);

  // Upfront model & ToS validation for every worker (blocks agy/* immediately before starting!)
  for (const w of workerStates) {
    const resolved = resolveModelSelection(w.requestedModel, allowedModels, cfg);
    if (resolved.meta && resolved.meta.tool_call === false) {
      throw new Error(`Worker "${w.name}" model "${resolved.modelId}" does not advertise tool_call support.`);
    }
    w.model = resolved.modelId;
  }

  const swarmId = generateSwarmId();
  const nowIso = new Date().toISOString();
  const title =
    typeof params.title === "string" && params.title.trim()
      ? params.title.trim()
      : `Magpie Swarm (${workerStates.map((w) => w.name).join(", ")})`.slice(0, 100);
  const concurrency = Math.max(1, Math.min(12, Number(params.concurrency) || workerStates.length));

  const runtime = {
    swarmId,
    title,
    status: "running",
    revision: 1,
    ownerPid: process.pid,
    ownerStartedAt: nowIso,
    workspaceRoot,
    allowedCommands: [...topShellPolicy.allowedCommands],
    deniedCommands: [...topShellPolicy.deniedCommands],
    dataDir: cfg.dataDir,
    filePath: getSwarmFilePath(swarmId, env),
    env,
    cfg,
    configOverrides: params.configOverrides || {},
    defaultModel: params.model,
    sharedSystem: typeof params.system === "string" ? params.system.trim() : "",
    allowedModels,
    sharedFileMap,
    preloadedRules,
    concurrency,
    maxBoardMessages,
    maxBudgetUsd: topMaxBudgetUsd,
    budgetExceeded: false,
    budgetStopReason: null,
    autoMergeWorktrees,
    createdAt: nowIso,
    updatedAt: nowIso,
    startedAtMs: Date.now(),
    finalWallTimeMs: null,
    board: [],
    workers: workerStates,
    workerMap: new Map(workerStates.map((w) => [w.name, w])),
    worktreesCleanedUp: false,
    worktreeCleanupErrors: [],
    mergedWorktreeWorkers: [],
    partialMergeFinalized: false,
    worktreeMergeSummary: null,
    queue: [],
    runningCount: 0,
    activeWorkerPromises: new Set(),
    cleanupWorktreesOnStop: false,
    stopCleanupFn: null,
    _stopDrainTimedOut: false,
    _stopInProgressCount: 0,
    _retryInProgress: false,
    _mergeInProgress: false,
    _finalizeInFlight: false,
    _finalizeRetryRequested: false,
    _createWorkerWorktree: typeof params._createWorkerWorktree === "function" ? params._createWorkerWorktree : null,
    _getWorktreeSummary: typeof params._getWorktreeSummary === "function" ? params._getWorktreeSummary : null,
    _performWorktreeMerge: typeof params._performWorktreeMerge === "function" ? params._performWorktreeMerge : null,
    abortController: new AbortController(),
    completionPromise: null,
    completionSettled: false,
    resolveCompletion: null,
    persistThrottleMs,
    _persistDirty: false,
    _persistForceIndex: false,
    _persistInFlight: null,
    _persistTimer: null,
    _lastPersistAtMs: 0,
    _lastIndexedSummary: null,
    _evicted: false,
  };

  ensureCompletionDeferred(runtime);
  recentTerminalSnapshots.delete(getTerminalCacheKey(cfg.dataDir, swarmId));
  deleteRecentRecoverableRuntime(cfg.dataDir, swarmId, { release: true });
  activeSwarms.set(swarmId, runtime);
  await ensureRuntimeIpcServer(cfg.dataDir);

  // Post initial #1 coordinator brief on the shared board
  const briefLines = [
    `Swarm "${title}" started with ${workerStates.length} worker(s) in ${workspaceRoot}.`,
    ...workerStates.map((w) => {
      const deps = w.dependsOn.length > 0 ? ` (after: ${w.dependsOn.map((d) => `@${d}`).join(", ")})` : "";
      const iso = w.isolatedWorktree ? " [isolated worktree]" : "";
      return `- Phase ${w.phase} | @${w.name} (${w.role}, ${w.model})${deps}${iso}: ${w.task.slice(0, 220)}`;
    }),
  ];
  appendBoardMessage(runtime, {
    from: "coordinator",
    to: ["@all"],
    kind: "brief",
    text: briefLines.join("\n"),
  });

  // Persist initial state before launching workers
  await schedulePersist(runtime);

  // Launch Phase 0 workers
  scheduleReadyDagWorkers(runtime);

  if (background) {
    return {
      swarmId,
      snapshot: buildSnapshot(runtime),
    };
  }

  // Wait up to waitTimeoutSec for completion
  let timedOutWaiting = false;
  let timer;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => {
      timedOutWaiting = true;
      resolve(buildSnapshot(runtime));
    }, waitTimeoutSec * 1000);
    timer.unref?.();
  });

  await Promise.race([runtime.completionPromise, timeoutPromise]);
  clearTimeout(timer);

  return {
    swarmId,
    snapshot: buildSnapshot(runtime),
    timedOutWaiting,
  };
}

function resolveInMemorySwarmSource(swarmId, env = process.env) {
  if (!swarmId) return null;
  let safeId;
  try {
    safeId = sanitizeSwarmId(swarmId);
  } catch {
    return null;
  }
  const dataDir = resolveDataDir(env);
  const live = activeSwarms.get(safeId);
  if (live && live.dataDir === dataDir) {
    const isRunning = live.status === "running";
    const wallTimeMs = isRunning
      ? Date.now() - live.startedAtMs
      : (live.finalWallTimeMs ?? Date.now() - live.startedAtMs);
    return {
      source: live,
      board: Array.isArray(live.board) ? live.board : [],
      canRetryLive:
        live.status === "failed" &&
        !live._evicted &&
        !live._retryInProgress &&
        !live._mergeInProgress &&
        !live.partialMergeFinalized &&
        !isSwarmStopped(live),
      wallTimeMs,
    };
  }
  const recent = getRecentTerminalSnapshot(dataDir, safeId);
  if (recent) {
    return {
      source: recent,
      board: Array.isArray(recent.board) ? recent.board : [],
      canRetryLive:
        recent.status === "failed" && !recent.partialMergeFinalized && isRuntimeRetryableLive(dataDir, safeId),
      wallTimeMs: recent.wallTimeMs ?? 0,
    };
  }
  return null;
}

function computeBoardBounds(board) {
  const boardLen = board.length;
  return {
    boardLen,
    firstBoardSeq: boardLen > 0 ? board[0].seq : 0,
    lastBoardSeq: boardLen > 0 ? board[boardLen - 1].seq : 0,
  };
}

function getBoardDeltaBounds(board, sinceSeq) {
  const bounds = computeBoardBounds(board);
  // Reject invalid/out-of-range cursors or sequence gaps caused by trimming
  if (sinceSeq > bounds.lastBoardSeq) return null;
  if (bounds.boardLen > 0 && sinceSeq > 0 && bounds.firstBoardSeq > sinceSeq + 1) return null;
  return bounds;
}

function buildSwarmLiveMeta(resolved) {
  const { source, board, canRetryLive } = resolved;
  const { boardLen, firstBoardSeq, lastBoardSeq } = computeBoardBounds(board);
  return {
    swarmId: source.swarmId,
    revision: Number.isInteger(source.revision) ? source.revision : 1,
    updatedAt: source.updatedAt,
    status: source.status,
    canRetryLive,
    boardLength: boardLen,
    firstBoardSeq,
    lastBoardSeq,
  };
}

function buildSwarmDeltaPayload(resolved, sinceSeq) {
  const { source, board, canRetryLive, wallTimeMs } = resolved;
  const bounds = getBoardDeltaBounds(board, sinceSeq);
  if (!bounds) return null;

  const { boardLen, firstBoardSeq, lastBoardSeq } = bounds;
  const revision = Number.isInteger(source.revision) ? source.revision : 1;
  const newEntries = board.filter((m) => m.seq > sinceSeq);
  const workers = buildWorkerSnapshots(source);
  const swarmUsage = source.usage ?? aggregateUsageSummaries(workers.map((w) => w.tokens));

  return {
    revision,
    firstBoardSeq,
    lastBoardSeq,
    boardTotalCount: boardLen,
    delta: {
      swarmId: source.swarmId,
      title: source.title,
      status: source.status,
      canRetryLive,
      revision,
      workspaceRoot: source.workspaceRoot,
      createdAt: source.createdAt,
      updatedAt: source.updatedAt,
      wallTimeMs,
      usage: swarmUsage,
      estimatedCostUsd: source.estimatedCostUsd ?? swarmUsage.estimatedCostUsd ?? null,
      maxBudgetUsd: source.maxBudgetUsd ?? null,
      budgetExceeded: Boolean(source.budgetExceeded),
      budgetStopReason: source.budgetStopReason || null,
      budgetWarning: source.budgetWarning || computeSwarmBudgetWarning(source, swarmUsage, workers),
      boardDelta: cloneBoardEntries(newEntries),
      boardTotalCount: boardLen,
      workers,
      overlappingFiles: computeOverlappingFiles(workers),
      worktreesCleanedUp: Boolean(source.worktreesCleanedUp),
      worktreeCleanupErrors: [...(source.worktreeCleanupErrors || [])],
      partialMergeFinalized: Boolean(source.partialMergeFinalized),
      worktreeMergeSummary: buildMergeSummarySnapshot(source.worktreeMergeSummary),
    },
  };
}

/**
 * Returns lightweight live metadata (revision, updatedAt, status, board bounds) for an active
 * in-memory swarm without cloning workers or board entries, or null if not live in memory.
 */
export function getMagpieSwarmLiveMeta(swarmId, env = process.env) {
  const resolved = resolveInMemorySwarmSource(swarmId, env);
  return resolved ? buildSwarmLiveMeta(resolved) : null;
}

/**
 * Builds an incremental delta payload for a live or recently settled swarm containing updated
 * swarm fields, worker records, and only board entries with `seq > sinceSeq`.
 * Returns null if the swarm is not in memory/recent cache or if `sinceSeq` cannot be merged cleanly.
 */
export function getMagpieSwarmDeltaSnapshot(swarmId, sinceSeq, env = process.env) {
  if (!swarmId) return null;
  if (!Number.isInteger(sinceSeq) || sinceSeq < 0) return null;
  const resolved = resolveInMemorySwarmSource(swarmId, env);
  return resolved ? buildSwarmDeltaPayload(resolved, sinceSeq) : null;
}

/**
 * Returns the exact SwarmSnapshot object (memory first, falls back to disk JSON), or null if not found.
 * Disk-only `"running"` swarms whose owning process is dead or missing are reconciled to `"stopped"`.
 */
export async function getMagpieSwarmSnapshot(swarmId, env = process.env) {
  if (!swarmId) return null;
  const safeId = sanitizeSwarmId(swarmId);
  const dataDir = resolveDataDir(env);
  const live = activeSwarms.get(safeId);
  if (live && live.dataDir === dataDir) {
    return buildSnapshot(live);
  }
  const diskSnap = await readSnapshotFromDisk(safeId, env);
  if (!diskSnap) return null;
  const { snapshot } = await reconcileDiskSnapshotIfDead(diskSnap, safeId, env);
  let canRetryLive = false;
  if (snapshot.status === "failed" && !snapshot.partialMergeFinalized) {
    canRetryLive = isRuntimeRetryableLive(dataDir, safeId);
    if (!canRetryLive) {
      canRetryLive = await hasRemoteLiveRecoverableRuntime(dataDir, safeId);
    }
  }
  snapshot.canRetryLive = canRetryLive;
  return snapshot;
}

/**
 * Returns summaries of all persisted and active swarms for the resolved dataDir, sorted newest first.
 * Reconciles any disk-only `"running"` swarms whose owning process is dead or missing.
 */
export async function listMagpieSwarms(env = process.env, options = {}) {
  const dataDir = resolveDataDir(env);
  const dir = getSwarmsDir(env);
  const byId = new Map();

  // Prepare live overlays so any index rebuild skips reading active swarm files from disk
  const liveIdsForDir = new Set();
  const liveOverrides = new Map();
  for (const runtime of activeSwarms.values()) {
    if (runtime.dataDir !== dataDir) continue;
    liveIdsForDir.add(runtime.swarmId);
    const summary = buildSwarmSummaryFromRuntime(runtime);
    try {
      liveOverrides.set(`${sanitizeSwarmId(runtime.swarmId)}.json`, summary);
    } catch {
      // ignore invalid id
    }
  }

  // Load persisted swarm summaries from atomic index (self-heals if missing/corrupt/stale)
  const indexed = await swarmIndex.list(dir, { liveOverrides });
  const staleRunningIds = [];
  for (const entry of indexed) {
    if (!entry || typeof entry !== "object" || !entry.swarmId) continue;
    byId.set(entry.swarmId, { ...entry });
    if (entry.status === "running" && !liveIdsForDir.has(entry.swarmId)) {
      staleRunningIds.push(entry.swarmId);
    }
  }

  // Check owner liveness for any disk-only "running" swarms and reconcile dead owners
  if (staleRunningIds.length > 0) {
    await Promise.all(
      staleRunningIds.map(async (id) => {
        try {
          const safeId = sanitizeSwarmId(id);
          const diskSnap = await readSnapshotFromDisk(safeId, env);
          if (!diskSnap) return;
          const { snapshot, reconciled } = await reconcileDiskSnapshotIfDead(diskSnap, safeId, env);
          if (reconciled && snapshot) {
            const summary = extractSwarmSummary(snapshot);
            if (summary) byId.set(summary.swarmId, summary);
          }
        } catch {
          // ignore unreadable/invalid swarm file
        }
      }),
    );
  }

  // Overlay fresher in-memory state matching this dataDir
  for (const runtime of activeSwarms.values()) {
    if (runtime.dataDir !== dataDir) continue;
    byId.set(runtime.swarmId, buildSwarmSummaryFromRuntime(runtime));
  }

  const sorted = Array.from(byId.values()).sort((a, b) =>
    String(b.createdAt || b.updatedAt || "").localeCompare(String(a.createdAt || a.updatedAt || "")),
  );

  const rawLimit = options?.limit;
  if (rawLimit !== undefined && rawLimit !== null) {
    const parsedLimit = Number(rawLimit);
    if (Number.isFinite(parsedLimit) && parsedLimit > 0) {
      return sorted.slice(0, Math.floor(parsedLimit));
    }
  }
  return sorted;
}

/**
 * Posts a `#seq` message to a swarm's shared board, waking targeted waiting/done workers
 * (unless the swarm is stopped), and returns the updated SwarmSnapshot.
 * Reconciles dead-owner disk-only `"running"` swarms before posting so callers never observe `"running"`.
 */
export async function postToMagpieSwarm(
  swarmId,
  { from = "coordinator", to = ["@all"], kind = "message", text } = {},
  env = process.env,
) {
  const safeId = sanitizeSwarmId(swarmId);
  const cleanText = String(text || "").trim();
  if (!cleanText) {
    throw new Error("'text' must be a non-empty string.");
  }

  const dataDir = resolveDataDir(env);
  const active = activeSwarms.get(safeId);
  const live = active && active.dataDir === dataDir ? active : getRecentRecoverableRuntime(dataDir, safeId);

  if (live) {
    if (live._mergeInProgress) {
      throw new Error(`Cannot post or wake workers in swarm "${safeId}" while a worktree merge is in progress.`);
    }
    const entry = appendBoardMessage(live, { from, to, kind, text: cleanText });

    if (live.status !== "stopped") {
      // Allow re-opening a completed/failed live swarm when coordinator/UI sends a follow-up wakeup
      const wasTerminal = live.status === "completed" || live.status === "failed";
      const routed = routeBoardMessageToTargets(live, entry, {
        allowExtraWakeup: true,
        deferEnqueue: wasTerminal,
      });
      if (wasTerminal && routed.awakened.length > 0) {
        deleteRecentRecoverableRuntime(dataDir, safeId);
        recentTerminalSnapshots.delete(getTerminalCacheKey(dataDir, safeId));
        activeSwarms.set(safeId, live);
        live.status = "running";
        live.ownerPid = process.pid;
        live.ownerStartedAt = new Date().toISOString();
        live.finalWallTimeMs = null;
        ensureCompletionDeferred(live);
        for (const target of routed.targetsToEnqueue) {
          if (target.isolatedWorktree && (target.worktreeMerged || !target.worktreePath)) {
            target.worktreeMerged = false;
            clearWorkerMergeState(live, target.name);
          }
          enqueueWorkerExecution(live, target, "wakeup");
        }
        pumpScheduler(live);
      }
    }

    await schedulePersist(live);
    const snap = buildSnapshot(live);
    if (live.status !== "running") {
      updateRecentTerminalSnapshotIfCached(dataDir, snap);
    }
    return snap;
  }

  // Fallback: swarm exists only on disk (e.g., separate CLI invocation or post-crash)
  const rawDiskSnap = await readSnapshotFromDisk(safeId, env);
  if (!rawDiskSnap) {
    throw new Error(`Swarm "${safeId}" not found.`);
  }
  const { snapshot: diskSnap } = await reconcileDiskSnapshotIfDead(rawDiskSnap, safeId, env);
  const knownNames = new Set((diskSnap.workers || []).map((w) => w.name));
  diskSnap.board = Array.isArray(diskSnap.board) ? diskSnap.board : [];
  diskSnap.board.push({
    seq: diskSnap.board.length + 1,
    timestamp: new Date().toISOString(),
    from: String(from || "coordinator"),
    to: normalizeRecipients(to, cleanText, knownNames),
    kind: normalizeKind(kind, "message"),
    text: cleanText,
  });
  diskSnap.revision = (Number.isInteger(diskSnap.revision) ? diskSnap.revision : 0) + 1;
  diskSnap.updatedAt = new Date().toISOString();
  diskSnap.canRetryLive = false;
  await persistSwarmSnapshot(getSwarmFilePath(safeId, env), diskSnap);
  updateRecentTerminalSnapshotIfCached(dataDir, diskSnap);
  return diskSnap;
}

function normalizeRetryWorkerNames(rawWorkers) {
  if (rawWorkers === undefined || rawWorkers === null) return null;
  const list = [];
  if (Array.isArray(rawWorkers)) {
    for (const item of rawWorkers) {
      const clean = String(item || "")
        .replace(/^@/, "")
        .trim();
      if (clean) list.push(clean);
    }
  } else if (typeof rawWorkers === "string") {
    for (const part of rawWorkers.split(/[\r\n,]+/)) {
      const clean = part.replace(/^@/, "").trim();
      if (clean) list.push(clean);
    }
  } else {
    throw new Error("'workers' must be an array of worker names or a comma-separated string.");
  }
  const deduped = Array.from(new Set(list));
  return deduped.length > 0 ? deduped : null;
}

/**
 * Recovers a live swarm in `failed` state by retrying failed workers (all by default or an explicit
 * subset via `options.workers`), resetting blocked cascade-failed downstream DAG dependents to
 * `pending`, reopening the swarm to `running`, and pumping the scheduler without re-running `done` workers.
 */
export async function retryFailedWorkers(swarmId, options = {}, env = process.env) {
  const safeId = sanitizeSwarmId(swarmId);
  const dataDir = resolveDataDir(env);
  const active = activeSwarms.get(safeId);
  const live = active && active.dataDir === dataDir ? active : getRecentRecoverableRuntime(dataDir, safeId);

  if (!live) {
    // Honor persisted partialMergeFinalized marker on disk before remote or disk-only retry.
    const persistedSnap = await readSnapshotFromDisk(safeId, env);
    if (persistedSnap?.partialMergeFinalized === true) {
      throw new Error(
        `Cannot retry swarm "${safeId}" because a finalized partial merge already merged and cleaned up upstream worktrees.`,
      );
    }
    if (!options?._localOnly) {
      const remote = await tryRemoteRetryFailedWorkers(dataDir, safeId, options);
      if (remote.handled) {
        if (remote.error) {
          throw new Error(remote.error);
        }
        return remote.snapshot;
      }
    }
    const diskSnap = persistedSnap || (await readSnapshotFromDisk(safeId, env));
    if (diskSnap) {
      if (diskSnap.status === "stopped") {
        throw new Error(`Cannot retry stopped swarm "${safeId}".`);
      }
      if (diskSnap.partialMergeFinalized) {
        throw new Error(
          `Cannot retry swarm "${safeId}" because a finalized partial merge already merged and cleaned up upstream worktrees.`,
        );
      }
      throw new Error(
        `Swarm "${safeId}" exists only on disk without a live runtime; live retry requires an active swarm runtime.`,
      );
    }
    throw new Error(`Swarm "${safeId}" not found.`);
  }

  if (isSwarmStopped(live)) {
    throw new Error(`Cannot retry stopped swarm "${safeId}".`);
  }

  if (live.partialMergeFinalized) {
    throw new Error(
      `Cannot retry swarm "${safeId}" because a finalized partial merge already merged and cleaned up upstream worktrees.`,
    );
  }

  if (live._retryInProgress) {
    throw new Error(`Swarm "${safeId}" already has a retry in progress.`);
  }

  if (live._mergeInProgress) {
    throw new Error(`Cannot retry swarm "${safeId}" while a worktree merge is in progress.`);
  }

  if (live.status !== "failed") {
    throw new Error(`Swarm "${safeId}" is in "${live.status}" state; retryFailedWorkers only recovers failed swarms.`);
  }

  const requestedNames = normalizeRetryWorkerNames(options?.workers);
  const candidateWorkers = [];

  if (requestedNames) {
    for (const name of requestedNames) {
      const w = live.workerMap.get(name);
      if (!w) {
        throw new Error(`Unknown worker "${name}" in swarm "${safeId}".`);
      }
      if (w.status !== "failed") {
        throw new Error(
          `Worker "@${w.name}" is in "${w.status}" state and cannot be retried; only failed workers can be retried.`,
        );
      }
      candidateWorkers.push(w);
    }
  } else {
    for (const w of live.workers) {
      if (w.status === "failed") {
        candidateWorkers.push(w);
      }
    }
  }

  if (candidateWorkers.length === 0) {
    throw new Error(`Swarm "${safeId}" has no failed workers to retry.`);
  }

  const candidateNameSet = new Set(candidateWorkers.map((w) => w.name));
  const retriedWorkers = [];
  const retriedNameSet = new Set();

  // Only enqueue workers whose upstream DAG dependencies are already all `done`
  for (const w of candidateWorkers) {
    const allDepsDone = w.dependsOn.every((depName) => {
      const dep = live.workerMap.get(depName);
      return dep && dep.status === "done";
    });
    if (allDepsDone) {
      retriedWorkers.push(w);
      retriedNameSet.add(w.name);
    }
  }

  // Iteratively identify downstream failed workers that should be reset to `pending`
  // so `scheduleReadyDagWorkers` unlocks them only after upstream dependencies reach `done`.
  const resetDownstreamWorkers = [];
  const resetDownstreamNameSet = new Set();
  const willBecomeReady = (depName) => {
    const dep = live.workerMap.get(depName);
    if (!dep) return false;
    return dep.status === "done" || retriedNameSet.has(depName) || resetDownstreamNameSet.has(depName);
  };

  let changed = true;
  while (changed) {
    changed = false;
    for (const w of live.workers) {
      if (w.status !== "failed") continue;
      if (retriedNameSet.has(w.name) || resetDownstreamNameSet.has(w.name)) continue;
      if (w.dependsOn.length === 0) continue;

      const eligible = isCascadeFailedWorker(w) || candidateNameSet.has(w.name);
      if (!eligible) continue;

      const dependsOnRecoveredUpstream = w.dependsOn.some(
        (depName) => retriedNameSet.has(depName) || resetDownstreamNameSet.has(depName),
      );
      if (!dependsOnRecoveredUpstream) continue;

      if (w.dependsOn.every(willBecomeReady)) {
        resetDownstreamWorkers.push(w);
        resetDownstreamNameSet.add(w.name);
        changed = true;
      }
    }
  }

  // Reject if an explicitly requested worker still has an unretried non-done upstream dependency
  if (requestedNames) {
    for (const w of candidateWorkers) {
      if (!retriedNameSet.has(w.name) && !resetDownstreamNameSet.has(w.name)) {
        const blockingDepName = w.dependsOn.find((depName) => !willBecomeReady(depName));
        const blockingDep = blockingDepName ? live.workerMap.get(blockingDepName) : null;
        throw new Error(
          `Cannot retry worker "@${w.name}" while upstream dependency "@${blockingDepName || "unknown"}" is "${blockingDep?.status || "unknown"}". Retry the failed upstream worker first or include it in workers.`,
        );
      }
    }
  }

  if (retriedWorkers.length === 0) {
    throw new Error(`No failed workers in swarm "${safeId}" have satisfied upstream dependencies ready to retry.`);
  }

  const cleanupFn =
    typeof options?._cleanupWorktrees === "function" ? options._cleanupWorktrees : cleanupSwarmWorktrees;

  // Reserve retry ownership synchronously before the first async yield so concurrent
  // retryFailedWorkers / mergeMagpieSwarmWorktrees calls are rejected immediately,
  // canRetryLive flips to false synchronously, and stopMagpieSwarm can observe live.
  live._retryInProgress = true;
  deleteRecentRecoverableRuntime(dataDir, safeId);
  recentTerminalSnapshots.delete(getTerminalCacheKey(dataDir, safeId));
  activeSwarms.set(safeId, live);

  try {
    // Honor persisted partialMergeFinalized marker on disk after synchronous reservation
    // so canRetryLive is already false immediately and concurrent retry/merge calls cannot race.
    const persistedSnap = await readSnapshotFromDisk(safeId, env);
    if (persistedSnap?.partialMergeFinalized === true || live.partialMergeFinalized) {
      live.partialMergeFinalized = true;
      const cachedSnap = getRecentTerminalSnapshot(dataDir, safeId);
      if (cachedSnap) {
        cachedSnap.partialMergeFinalized = true;
        cachedSnap.canRetryLive = false;
      }
      throw new Error(
        `Cannot retry swarm "${safeId}" because a finalized partial merge already merged and cleaned up upstream worktrees.`,
      );
    }

    // Revalidate runtime state immediately after async disk read resolves.
    if (isSwarmStopped(live) || live._evicted) {
      throw new Error(`Cannot retry stopped swarm "${safeId}".`);
    }

    // Collect stale worktrees (cascade-failed downstream dependents plus directly retried
    // workers whose worktree is missing or pinned to stale upstream snapshots) before
    // mutating worker statuses so a concurrent stop or cleanup failure leaves state consistent.
    const staleWorktrees = [];
    const staleWorktreePathSet = new Set();
    const addStaleWorktree = (w) => {
      if (!w?.worktreePath) return;
      const absWt = path.resolve(w.worktreePath);
      if (staleWorktreePathSet.has(absWt)) return;
      staleWorktreePathSet.add(absWt);
      staleWorktrees.push({
        worker: w,
        worktreePath: w.worktreePath,
        branch: w.branch || getWorkerWorktreeBranch(live.swarmId, w.name),
      });
    };

    for (const w of resetDownstreamWorkers) {
      addStaleWorktree(w);
    }

    const staleRetriedWorkerSet = new Set();
    for (const w of retriedWorkers) {
      const missingWorktree = w.isolatedWorktree && (!w.worktreePath || !fs.existsSync(w.worktreePath));
      const staleUpstreams = hasStaleUpstreamWorktreeSnapshots(live, w);
      if (missingWorktree || staleUpstreams) {
        staleRetriedWorkerSet.add(w.name);
        addStaleWorktree(w);
      }
    }

    if (staleWorktrees.length > 0) {
      const cleanupResult = await cleanupFn({
        workspaceRoot: live.workspaceRoot,
        worktrees: staleWorktrees.map(({ worktreePath, branch }) => ({ worktreePath, branch })),
      });

      // Revalidate runtime state immediately after async worktree cleanup resolves.
      if (isSwarmStopped(live) || live._evicted) {
        throw new Error(`Cannot retry stopped swarm "${safeId}".`);
      }
      if (live.partialMergeFinalized) {
        throw new Error(
          `Cannot retry swarm "${safeId}" because a finalized partial merge already merged and cleaned up upstream worktrees.`,
        );
      }

      const removedPaths = Array.isArray(cleanupResult?.removed) ? cleanupResult.removed : [];
      const rawErrors = Array.isArray(cleanupResult?.errors) ? cleanupResult.errors : [];
      const removedSet = new Set(
        removedPaths.filter((p) => typeof p === "string" && p.trim()).map((p) => path.resolve(p)),
      );

      const unremovedEntries = [];
      let clearedRemovedWorktreePath = false;
      for (const entry of staleWorktrees) {
        const absWt = path.resolve(entry.worktreePath);
        if (removedSet.has(absWt)) {
          if (entry.worker.worktreePath && path.resolve(entry.worker.worktreePath) === absWt) {
            entry.worker.worktreePath = null;
            clearedRemovedWorktreePath = true;
          }
        } else {
          unremovedEntries.push(entry);
        }
      }

      const cleanupErrors = rawErrors.filter((e) => e != null && String(e).trim()).map((e) => String(e).trim());
      if (unremovedEntries.length > 0 && cleanupErrors.length === 0) {
        for (const entry of unremovedEntries) {
          cleanupErrors.push(
            `Failed to remove worktree ${entry.worktreePath} (@${entry.worker.name}): removal was not confirmed.`,
          );
        }
      }

      if (cleanupErrors.length > 0 || unremovedEntries.length > 0) {
        if (clearedRemovedWorktreePath) {
          await schedulePersist(live);
        }
        const unremovedDesc =
          unremovedEntries.length > 0
            ? ` Unremoved worktree(s): ${unremovedEntries.map((e) => `@${e.worker.name} (${e.worktreePath})`).join(", ")}.`
            : "";
        throw new Error(
          `Failed to clean up stale worktree(s) before retry for swarm "${safeId}": ${cleanupErrors.join(" | ")}.${unremovedDesc}`,
        );
      }
    }

    // Revalidate runtime state before mutating board/workers or dispatching.
    if (isSwarmStopped(live) || live._evicted) {
      throw new Error(`Cannot retry stopped swarm "${safeId}".`);
    }
    if (live.partialMergeFinalized) {
      throw new Error(
        `Cannot retry swarm "${safeId}" because a finalized partial merge already merged and cleaned up upstream worktrees.`,
      );
    }

    const retriedMentions = retriedWorkers.map((w) => `@${w.name}`);
    const retryBoardEntries = [];
    const cleanNote = typeof options?.text === "string" ? options.text.trim() : "";
    if (cleanNote) {
      retryBoardEntries.push(
        appendBoardMessage(live, {
          from: "coordinator",
          to: retriedMentions,
          kind: "message",
          text: cleanNote,
        }),
      );
    }

    const resetMentions = resetDownstreamWorkers.map((w) => `@${w.name}`);
    const systemText =
      resetMentions.length > 0
        ? `Retrying failed worker(s): ${retriedMentions.join(", ")}. Reset downstream dependent(s) to pending: ${resetMentions.join(", ")}.`
        : `Retrying failed worker(s): ${retriedMentions.join(", ")}.`;
    retryBoardEntries.push(
      appendBoardMessage(live, {
        from: "system",
        to: retriedMentions,
        kind: "system",
        text: systemText,
      }),
    );

    // Reset cascade-failed downstream dependents back to `pending`
    for (const w of resetDownstreamWorkers) {
      w.status = "pending";
      w.error = null;
      w.stagingConflicts = null;
      w.verifyResult = null;
      w.worktreeMerged = false;
      w.worktreeDiscarded = false;
      w.failedByUpstreamCascade = false;
      w.waitingOnPeer = null;
      w.inbox = [];
      w.stagedUpstreamSnapshots = null;
      if (w.worktreePath || w.isolatedWorktree) {
        invalidateWorkerWorktreeRuntime(w, { discarded: false, clearHistory: true });
      }
    }

    // Prepare retried workers (preserving `done` workers untouched)
    for (const w of retriedWorkers) {
      w.status = "pending";
      w.error = null;
      w.stagingConflicts = null;
      w.verifyResult = null;
      w.failedByUpstreamCascade = false;
      w.waitingOnPeer = null;
      if (staleRetriedWorkerSet.has(w.name)) {
        invalidateWorkerWorktreeRuntime(w, { discarded: false, clearHistory: true });
      }
      if (w.actor !== null) {
        if (w.actor.tracker) {
          w.actor.tracker.verifyResult = null;
        }
        if (w.wakeups >= w.maxWakeups) {
          w.maxWakeups = w.wakeups + 1;
        }
        w.inbox.push(...retryBoardEntries);
      } else {
        w.inbox = [];
      }
    }

    activeSwarms.set(safeId, live);
    live.status = "running";
    live.ownerPid = process.pid;
    live.ownerStartedAt = new Date().toISOString();
    live.finalWallTimeMs = null;
    ensureCompletionDeferred(live);

    for (const w of retriedWorkers) {
      enqueueWorkerExecution(live, w, w.actor !== null ? "wakeup" : "initial");
    }
    pumpScheduler(live);

    await schedulePersist(live);
    return buildSnapshot(live);
  } finally {
    live._retryInProgress = false;
    if (!live._evicted && TERMINAL_SWARM_STATUSES.has(live.status)) {
      if (!evictSettledTerminalRuntime(live)) {
        await settleAndEvictTerminalRuntimeIfReady(live);
      }
    }
  }
}

async function applyWorktreeCleanupOnStop({
  workspaceRoot,
  swarmId,
  workers,
  cleanupWorktrees,
  wasAlreadyStopped,
  cleanupFn = cleanupSwarmWorktrees,
  drainTimeoutMs = DEFAULT_STOP_DRAIN_TIMEOUT_MS,
}) {
  const allWorkers = Array.isArray(workers) ? workers : [];
  const activeIsolatedWorkers = allWorkers.filter((w) => w?.isolatedWorktree && w.isRunningTurn);
  const worktreeWorkers = allWorkers.filter((w) => w?.isolatedWorktree && w.worktreePath);
  const inactiveWorktreeWorkers = worktreeWorkers.filter((w) => !w.isRunningTurn);
  const hadIsolated = allWorkers.some((w) => w?.isolatedWorktree);

  if (worktreeWorkers.length === 0 && activeIsolatedWorkers.length === 0) {
    return {
      worktreesCleanedUp: cleanupWorktrees && hadIsolated ? true : undefined,
      worktreeCleanupErrors: cleanupWorktrees ? [] : undefined,
      boardText: wasAlreadyStopped ? "No remaining isolated worktrees to clean up." : "Swarm stopped.",
    };
  }

  if (!cleanupWorktrees) {
    return {
      worktreesCleanedUp: false,
      worktreeCleanupErrors: [],
      boardText: "Swarm stopped; isolated worktrees preserved on disk for inspection or merge.",
    };
  }

  let removed = [];
  let rawErrors = [];
  if (inactiveWorktreeWorkers.length > 0) {
    const worktrees = inactiveWorktreeWorkers.map((w) => ({
      worktreePath: w.worktreePath,
      branch: w.branch || getWorkerWorktreeBranch(swarmId, w.name),
    }));

    try {
      const result = await cleanupFn({ workspaceRoot, worktrees });
      removed = Array.isArray(result?.removed) ? result.removed : [];
      rawErrors = Array.isArray(result?.errors) ? result.errors : [];
    } catch (err) {
      rawErrors = [err instanceof Error ? err.message : String(err)];
    }
  }

  const removedSet = new Set(removed.filter((p) => typeof p === "string" && p.trim()).map((p) => path.resolve(p)));

  const cleanedWorkers = [];
  const failedWorkers = [];
  for (const w of inactiveWorktreeWorkers) {
    const absWt = path.resolve(w.worktreePath);
    if (removedSet.has(absWt)) {
      w.worktreePath = null;
      cleanedWorkers.push(w);
    } else {
      failedWorkers.push(w);
    }
  }

  const cleanupErrors = rawErrors.filter((e) => e != null && String(e).trim()).map((e) => String(e).trim());
  if (failedWorkers.length > 0 && cleanupErrors.length === 0) {
    for (const w of failedWorkers) {
      cleanupErrors.push(`Failed to remove worktree ${w.worktreePath} (@${w.name}): removal was not confirmed.`);
    }
  }

  const stillActiveIsolatedWorkers = activeIsolatedWorkers.filter((w) => w.isRunningTurn || Boolean(w.worktreePath));
  for (const w of stillActiveIsolatedWorkers) {
    cleanupErrors.push(
      `${getDeferredCleanupErrorPrefix(w.name)} (${drainTimeoutMs}ms); worktree cleanup deferred until worker exits.`,
    );
  }

  if (failedWorkers.length === 0 && stillActiveIsolatedWorkers.length === 0 && cleanupErrors.length === 0) {
    return {
      worktreesCleanedUp: true,
      worktreeCleanupErrors: [],
      boardText: wasAlreadyStopped
        ? "Temporary isolated worktrees discarded and cleaned up."
        : "Swarm stopped and temporary worktrees cleaned up.",
    };
  }

  const remainingParts = [];
  if (failedWorkers.length > 0) {
    const remainingDesc = failedWorkers.map((w) => `@${w.name} (${w.worktreePath})`).join(", ");
    remainingParts.push(`${failedWorkers.length} worktree(s) remain on disk (${remainingDesc})`);
  }
  if (stillActiveIsolatedWorkers.length > 0) {
    const activeDesc = stillActiveIsolatedWorkers.map((w) => `@${w.name}`).join(", ");
    remainingParts.push(
      `${stillActiveIsolatedWorkers.length} isolated worker(s) still active after drain timeout (${activeDesc})`,
    );
  }
  const cleanedPrefix = cleanedWorkers.length > 0 ? `Cleaned ${cleanedWorkers.length} worktree(s); ` : "";
  const actionLabel = wasAlreadyStopped ? "Worktree cleanup" : "Swarm stopped; worktree cleanup";
  const remainingClause = remainingParts.length > 0 ? `${remainingParts.join("; ")}.` : "cleanup reported errors.";
  return {
    worktreesCleanedUp: false,
    worktreeCleanupErrors: cleanupErrors,
    boardText: `${actionLabel} incomplete: ${cleanedPrefix}${remainingClause} Errors: ${cleanupErrors.join(" | ")}`,
  };
}

/**
 * Stops an active swarm cleanly, cancels running workers, optionally cleans up temporary worktrees,
 * persists `status: "stopped"`, and returns the updated SwarmSnapshot.
 *
 * `options.cleanupWorktrees` defaults to `true` when omitted so CLI / non-UI callers remain
 * backward-compatible, while UI safe-stop passes `false` to preserve unmerged worktrees on disk.
 */
export async function stopMagpieSwarm(swarmId, env = process.env, options = {}) {
  const safeId = sanitizeSwarmId(swarmId);
  const dataDir = resolveDataDir(env);
  const cleanupWorktrees = options?.cleanupWorktrees !== false;
  const cleanupFn =
    typeof options?._cleanupWorktrees === "function" ? options._cleanupWorktrees : cleanupSwarmWorktrees;
  const rawDrainTimeout = options?.drainTimeoutMs;
  const drainTimeoutMs =
    rawDrainTimeout !== undefined &&
    rawDrainTimeout !== null &&
    Number.isFinite(Number(rawDrainTimeout)) &&
    Number(rawDrainTimeout) >= 0
      ? Math.floor(Number(rawDrainTimeout))
      : DEFAULT_STOP_DRAIN_TIMEOUT_MS;
  const live = activeSwarms.get(safeId);
  if (!live || live.dataDir !== dataDir) {
    deleteRecentRecoverableRuntime(dataDir, safeId, { release: true });
  }

  if (live && live.dataDir === dataDir) {
    const wasAlreadyTerminal = live.status === "stopped" || live.status === "completed" || live.status === "failed";
    const hasIsolatedWorktree = (live.workers || []).some((w) => Boolean(w && (w.isolatedWorktree || w.worktreePath)));
    const preserveTerminalStatus =
      !live._retryInProgress &&
      options?.cleanupWorktrees === true &&
      hasIsolatedWorktree &&
      (live.status === "completed" || live.status === "failed");
    live._stopInProgressCount = (live._stopInProgressCount || 0) + 1;
    let finalSnap;
    try {
      if (!preserveTerminalStatus) {
        live.status = "stopped";
      }
      live.ownerPid = null;
      live.ownerStartedAt = null;
      live.cleanupWorktreesOnStop = cleanupWorktrees;
      live.stopCleanupFn = cleanupFn;
      live._stopDrainTimedOut = false;
      if (live.finalWallTimeMs == null) {
        live.finalWallTimeMs = Date.now() - live.startedAtMs;
      }
      live.queue = [];
      if (!preserveTerminalStatus) {
        if (!live.abortController.signal.aborted) {
          live.abortController.abort();
        }
        for (const w of live.workers) {
          w.queuedInScheduler = false;
          w.inbox = [];
          if (w.status === "pending" || w.status === "working" || w.status === "waiting") {
            w.status = "stopped";
          }
        }
      }

      const drainResult = await drainActiveWorkers(live, drainTimeoutMs);
      if (!drainResult.drained) {
        live._stopDrainTimedOut = true;
      }

      const cleanupOutcome = await applyWorktreeCleanupOnStop({
        workspaceRoot: live.workspaceRoot,
        swarmId: safeId,
        workers: live.workers,
        cleanupWorktrees,
        wasAlreadyStopped: wasAlreadyTerminal,
        cleanupFn,
        drainTimeoutMs,
      });
      if (cleanupOutcome.worktreesCleanedUp !== undefined) {
        live.worktreesCleanedUp = cleanupOutcome.worktreesCleanedUp;
      }
      if (cleanupOutcome.worktreeCleanupErrors !== undefined) {
        live.worktreeCleanupErrors = cleanupOutcome.worktreeCleanupErrors;
      }

      appendBoardMessage(live, {
        from: "system",
        to: ["@all"],
        kind: "system",
        text: cleanupOutcome.boardText,
      });

      await schedulePersist(live);
      finalSnap = buildSnapshot(live);
    } finally {
      live._stopInProgressCount = Math.max(0, (live._stopInProgressCount || 1) - 1);
    }
    evictSettledTerminalRuntime(live, finalSnap);
    live.resolveCompletion?.();
    return finalSnap;
  }

  const diskSnap = await readSnapshotFromDisk(safeId, env);
  if (!diskSnap) {
    throw new Error(`Swarm "${safeId}" not found.`);
  }
  const wasAlreadyTerminal =
    diskSnap.status === "stopped" || diskSnap.status === "completed" || diskSnap.status === "failed";
  const hasIsolatedWorktree = (diskSnap.workers || []).some((w) =>
    Boolean(w && (w.isolatedWorktree || w.worktreePath)),
  );
  const preserveTerminalStatus =
    options?.cleanupWorktrees === true &&
    hasIsolatedWorktree &&
    (diskSnap.status === "completed" || diskSnap.status === "failed");
  if (!preserveTerminalStatus) {
    diskSnap.status = "stopped";
  }
  diskSnap.ownerPid = null;
  diskSnap.ownerStartedAt = null;
  diskSnap.revision = (Number.isInteger(diskSnap.revision) ? diskSnap.revision : 0) + 1;
  diskSnap.updatedAt = new Date().toISOString();
  if (!preserveTerminalStatus) {
    for (const w of diskSnap.workers || []) {
      if (w.status === "pending" || w.status === "working" || w.status === "waiting") {
        w.status = "stopped";
      }
    }
  }

  const cleanupOutcome = await applyWorktreeCleanupOnStop({
    workspaceRoot: diskSnap.workspaceRoot,
    swarmId: safeId,
    workers: diskSnap.workers,
    cleanupWorktrees,
    wasAlreadyStopped: wasAlreadyTerminal,
    cleanupFn,
  });
  if (cleanupOutcome.worktreesCleanedUp !== undefined) {
    diskSnap.worktreesCleanedUp = cleanupOutcome.worktreesCleanedUp;
  }
  if (cleanupOutcome.worktreeCleanupErrors !== undefined) {
    diskSnap.worktreeCleanupErrors = cleanupOutcome.worktreeCleanupErrors;
  }

  diskSnap.board = Array.isArray(diskSnap.board) ? diskSnap.board : [];
  diskSnap.board.push({
    seq: diskSnap.board.length + 1,
    timestamp: diskSnap.updatedAt,
    from: "system",
    to: ["@all"],
    kind: "system",
    text: cleanupOutcome.boardText,
  });
  await persistSwarmSnapshot(getSwarmFilePath(safeId, env), diskSnap);
  updateRecentTerminalSnapshotIfCached(dataDir, diskSnap);
  return diskSnap;
}

/**
 * Stops every active in-memory swarm (preserving isolated worktrees by default)
 * so graceful server shutdown persists terminal state before exiting.
 */
export async function stopAllActiveMagpieSwarms(options = {}) {
  const cleanupWorktrees = options?.cleanupWorktrees === true;
  const drainTimeoutMs =
    options?.drainTimeoutMs !== undefined &&
    options?.drainTimeoutMs !== null &&
    Number.isFinite(Number(options.drainTimeoutMs)) &&
    Number(options.drainTimeoutMs) >= 0
      ? Math.floor(Number(options.drainTimeoutMs))
      : undefined;
  const runtimes = Array.from(activeSwarms.values());
  const stoppedIds = [];
  const errors = [];

  await Promise.allSettled(
    runtimes.map(async (runtime) => {
      try {
        if (runtime.status === "running" || runtime._retryInProgress) {
          await stopMagpieSwarm(runtime.swarmId, runtime.env || process.env, {
            cleanupWorktrees,
            ...(drainTimeoutMs !== undefined ? { drainTimeoutMs } : {}),
          });
          stoppedIds.push(runtime.swarmId);
        } else {
          if ((runtime.activeWorkerPromises?.size || 0) > 0) {
            await drainActiveWorkers(
              runtime,
              drainTimeoutMs !== undefined ? drainTimeoutMs : DEFAULT_STOP_DRAIN_TIMEOUT_MS,
            );
          }
          if (runtime._persistInFlight) {
            await runtime._persistInFlight;
          } else if (runtime._persistDirty) {
            await schedulePersist(runtime);
          }
          evictSettledTerminalRuntime(runtime);
        }
      } catch (err) {
        errors.push({
          swarmId: runtime.swarmId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }),
  );

  clearRecentRecoverableRuntimes();
  await closeRuntimeIpcServer();
  return { stoppedIds, errors };
}

/**
 * Read-only preview of preserved isolated worker worktrees: returns per-worker `diffStat`,
 * preflight conflicts (including DAG unmerged-dependency checks when `workers` is filtered),
 * file lists, and bounded unified diffs without mutating `repoRoot` or removing worktrees.
 */
export async function previewMagpieSwarmWorktrees(swarmId, env = process.env, options = {}) {
  const safeId = sanitizeSwarmId(swarmId);
  const dataDir = resolveDataDir(env);
  const active = activeSwarms.get(safeId);
  const live = active && active.dataDir === dataDir ? active : getRecentRecoverableRuntime(dataDir, safeId);
  const target = live || (await readSnapshotFromDisk(safeId, env));
  if (!target) {
    throw new Error(`Swarm "${safeId}" not found.`);
  }

  const allWorkers = Array.isArray(target.workers) ? target.workers : [];
  const allWorkerByName = new Map(allWorkers.map((w) => [w.name, w]));
  const requestedNames = normalizeWorkerNameFilter(options?.workers);
  if (requestedNames) {
    const unknown = requestedNames.filter((name) => !allWorkerByName.has(name));
    if (unknown.length > 0) {
      throw new Error(`Unknown worker(s) requested for diff preview: ${unknown.map((n) => `@${n}`).join(", ")}.`);
    }
  }

  const requestedSet = requestedNames ? new Set(requestedNames) : null;
  const candidateWorkers = allWorkers.filter((w) => {
    if (!w?.isolatedWorktree || !w.worktreePath) return false;
    if (requestedSet && !requestedSet.has(w.name)) return false;
    return fs.existsSync(w.worktreePath);
  });

  const preflightOnly = Boolean(options?.preflightOnly);
  const snapshot = live ? buildSnapshot(live) : target;

  if (candidateWorkers.length === 0) {
    return {
      snapshot,
      diffPreview: {
        ok: true,
        ...(preflightOnly ? { preflightOnly: true } : {}),
        repoRoot: target.workspaceRoot || null,
        mainHead: null,
        conflicts: [],
        workers: [],
        totalFiles: 0,
        truncated: false,
        maxBytes: Number(options?.maxBytes) || 48 * 1024,
        maxLines: Number(options?.maxLines) || 500,
        ...(typeof options?.file === "string" && options.file.trim() ? { file: options.file.trim() } : {}),
      },
    };
  }

  const candidateNameSet = new Set(candidateWorkers.map((w) => w.name));
  const effectiveDeps = resolveTransitiveDependsOn(allWorkers, candidateNameSet);
  const preview = await previewSwarmWorktrees({
    workspaceRoot: target.workspaceRoot,
    workers: candidateWorkers.map((w) => ({
      name: w.name,
      worktreePath: w.worktreePath,
      branch: w.branch || getWorkerWorktreeBranch(safeId, w.name),
      baseCommit: w.baseCommit || null,
      mainBaseCommit: w.mainBaseCommit || null,
      dependsOn: effectiveDeps.get(w.name) || [],
      seededFiles: Array.isArray(w.seededFiles) ? [...w.seededFiles] : [],
    })),
    file: options?.file || null,
    maxBytes: options?.maxBytes,
    maxLines: options?.maxLines,
    preflightOnly,
  });

  // Attach worker status metadata and any DAG unmerged-dependency conflicts (for both filtered and unfiltered previews)
  const mergedNameSet = getMergedWorkerNameSet(target);
  const depConflicts = findUnmergedAncestorConflicts(allWorkers, candidateNameSet, mergedNameSet);
  if (depConflicts.length > 0) {
    preview.conflicts = [...preview.conflicts, ...depConflicts];
    preview.ok = false;
  }
  for (const pw of preview.workers) {
    const wObj = allWorkerByName.get(pw.name);
    pw.status = wObj?.status || "unknown";
    pw.role = wObj?.role || "author";
    pw.phase = wObj?.phase ?? 0;
    const workerDepConflicts = depConflicts.filter((c) => Array.isArray(c.workers) && c.workers.includes(pw.name));
    if (workerDepConflicts.length > 0) {
      pw.conflicts = [...(pw.conflicts || []), ...workerDepConflicts];
    }
  }

  return {
    snapshot,
    diffPreview: preview,
  };
}

/**
 * Merges completed isolated worker worktrees back into workspaceRoot, updates
 * `snapshot.worktreeMergeSummary`, cleans up merged worktrees, and returns `{ snapshot, mergeResult }`.
 * Supports optional `options.workers` to selectively merge a subset of `"done"` workers.
 */
export async function mergeMagpieSwarmWorktrees(swarmId, env = process.env, options = {}) {
  const safeId = sanitizeSwarmId(swarmId);
  const dataDir = resolveDataDir(env);
  const allowPartialFinalize = normalizeAllowPartialFinalizeOption(options?.allowPartialFinalize);
  const normalizedOptions = { ...options, allowPartialFinalize };
  const requestedNames = normalizeWorkerNameFilter(options?.workers);
  const workersKey = getWorktreeMergeSelectionKey(requestedNames, allowPartialFinalize);
  const active = activeSwarms.get(safeId);
  const live = active && active.dataDir === dataDir ? active : getRecentRecoverableRuntime(dataDir, safeId);

  if (live) {
    assertSwarmNotRunningForWorktreeMutation(live, safeId, "merge");
    const liveDataDir = live.dataDir || dataDir;
    const liveSwarmFilePath = live.filePath || getSwarmFilePath(safeId, env);
    const { mergeResult } = await runSerializedWorktreeMerge({
      dataDir: liveDataDir,
      swarmId: safeId,
      swarmFilePath: liveSwarmFilePath,
      workersKey,
      execute: async () => {
        assertSwarmNotRunningForWorktreeMutation(live, safeId, "merge");
        live._mergeInProgress = true;
        try {
          const result = await performWorktreeMergeUnlocked(live, env, normalizedOptions);
          return { mergeResult: result };
        } finally {
          live._mergeInProgress = false;
          if (!live._evicted && TERMINAL_SWARM_STATUSES.has(live.status) && activeSwarms.get(safeId) === live) {
            if (!evictSettledTerminalRuntime(live)) {
              await settleAndEvictTerminalRuntimeIfReady(live);
            }
          }
        }
      },
    });
    const snap = buildSnapshot(live);
    if (live.status !== "running") {
      updateRecentTerminalSnapshotIfCached(dataDir, snap);
    }
    return {
      snapshot: snap,
      mergeResult,
    };
  }

  if (!options?._localOnly) {
    const remote = await tryRemoteMergeSwarmWorktrees(dataDir, safeId, normalizedOptions);
    if (remote.handled) {
      if (remote.error) {
        throw new Error(remote.error);
      }
      return {
        snapshot: remote.snapshot,
        mergeResult: remote.mergeResult,
      };
    }
  }

  const initialDiskSnap = await readSnapshotFromDisk(safeId, env);
  if (!initialDiskSnap) {
    throw new Error(`Swarm "${safeId}" not found.`);
  }
  assertSwarmNotRunningForWorktreeMutation(initialDiskSnap, safeId, "merge");

  const swarmFilePath = getSwarmFilePath(safeId, env);
  const {
    mergeResult,
    snapshot: lockedSnap,
    coalesced,
  } = await runSerializedWorktreeMerge({
    dataDir,
    swarmId: safeId,
    swarmFilePath,
    workersKey,
    execute: async () => {
      const currentActive = activeSwarms.get(safeId);
      const currentLive =
        currentActive && currentActive.dataDir === dataDir
          ? currentActive
          : getRecentRecoverableRuntime(dataDir, safeId);
      if (currentLive) {
        assertSwarmNotRunningForWorktreeMutation(currentLive, safeId, "merge");
      }
      const freshDiskSnap = await readSnapshotFromDisk(safeId, env);
      if (!freshDiskSnap) {
        throw new Error(`Swarm "${safeId}" not found.`);
      }
      assertSwarmNotRunningForWorktreeMutation(freshDiskSnap, safeId, "merge");
      const result = await performWorktreeMergeUnlocked(freshDiskSnap, env, normalizedOptions);
      return {
        mergeResult: result,
        snapshot: freshDiskSnap,
      };
    },
  });

  const postMergeSnap = coalesced
    ? (await readSnapshotFromDisk(safeId, env)) || structuredClone(lockedSnap || initialDiskSnap)
    : lockedSnap || (await readSnapshotFromDisk(safeId, env)) || initialDiskSnap;
  return {
    snapshot: postMergeSnap,
    mergeResult,
  };
}

/**
 * Discards selected (or all remaining) preserved isolated worktrees via `cleanupSwarmWorktrees`
 * without stopping or mutating the swarm's terminal status. Returns `{ snapshot, discardResult }`.
 */
export async function discardMagpieSwarmWorktrees(swarmId, env = process.env, options = {}) {
  const safeId = sanitizeSwarmId(swarmId);
  const dataDir = resolveDataDir(env);
  const cleanupFn =
    typeof options?._cleanupWorktrees === "function" ? options._cleanupWorktrees : cleanupSwarmWorktrees;
  const active = activeSwarms.get(safeId);
  const live = active && active.dataDir === dataDir ? active : getRecentRecoverableRuntime(dataDir, safeId);
  const isLive = Boolean(live);
  const target = live || (await readSnapshotFromDisk(safeId, env));

  if (!target) {
    throw new Error(`Swarm "${safeId}" not found.`);
  }

  assertSwarmNotRunningForWorktreeMutation(target, safeId, "discard");

  const allWorkers = Array.isArray(target.workers) ? target.workers : [];
  const allWorkerByName = new Map(allWorkers.map((w) => [w.name, w]));
  const requestedNames = normalizeWorkerNameFilter(options?.workers);

  if (requestedNames) {
    const unknown = requestedNames.filter((name) => !allWorkerByName.has(name));
    if (unknown.length > 0) {
      throw new Error(`Unknown worker(s) requested for discard: ${unknown.map((n) => `@${n}`).join(", ")}.`);
    }
  }

  const requestedSet = requestedNames ? new Set(requestedNames) : null;
  const targetWorkers = allWorkers.filter((w) => {
    if (!w?.isolatedWorktree || !w.worktreePath) return false;
    if (requestedSet && !requestedSet.has(w.name)) return false;
    return true;
  });

  const activeTargets = targetWorkers.filter((w) => w.isRunningTurn);
  if (activeTargets.length > 0) {
    throw new Error(
      `Cannot discard worktree(s) for currently running worker(s): ${activeTargets.map((w) => `@${w.name}`).join(", ")}. Stop the swarm first.`,
    );
  }

  if (targetWorkers.length === 0) {
    const remainingWorkers = allWorkers.filter((w) => w?.isolatedWorktree && w.worktreePath).map((w) => w.name);
    const snap = isLive ? buildSnapshot(target) : target;
    return {
      snapshot: snap,
      discardResult: {
        ok: true,
        discardedWorkers: [],
        remainingWorkers,
        removed: [],
        errors: [],
      },
    };
  }

  const worktreesToRemove = targetWorkers.map((w) => ({
    worktreePath: w.worktreePath,
    branch: w.branch || getWorkerWorktreeBranch(safeId, w.name),
  }));

  let removed = [];
  let rawErrors = [];
  try {
    const res = await cleanupFn({
      workspaceRoot: target.workspaceRoot,
      worktrees: worktreesToRemove,
    });
    removed = Array.isArray(res?.removed) ? res.removed : [];
    rawErrors = Array.isArray(res?.errors) ? res.errors : [];
  } catch (err) {
    rawErrors = [err instanceof Error ? err.message : String(err)];
  }

  const removedSet = new Set(removed.filter((p) => typeof p === "string" && p.trim()).map((p) => path.resolve(p)));
  const discardedWorkers = [];
  const failedWorkers = [];

  for (const w of targetWorkers) {
    const absWt = path.resolve(w.worktreePath);
    if (removedSet.has(absWt) || !fs.existsSync(absWt)) {
      invalidateWorkerWorktreeRuntime(w, { discarded: true });
      discardedWorkers.push(w.name);
    } else {
      failedWorkers.push(w);
    }
  }

  const errors = rawErrors.filter((e) => e != null && String(e).trim()).map((e) => String(e).trim());
  if (failedWorkers.length > 0 && errors.length === 0) {
    for (const w of failedWorkers) {
      errors.push(`Failed to remove worktree ${w.worktreePath} (@${w.name}): removal was not confirmed.`);
    }
  }

  const remainingWorkers = allWorkers.filter((w) => w?.isolatedWorktree && w.worktreePath).map((w) => w.name);
  const allCleaned = remainingWorkers.length === 0 && errors.length === 0;
  target.worktreesCleanedUp = allCleaned;
  target.worktreeCleanupErrors = errors;

  // Update skippedWorkers in worktreeMergeSummary if present so discarded workers are no longer listed as preserved
  if (target.worktreeMergeSummary && Array.isArray(target.worktreeMergeSummary.skippedWorkers)) {
    const discardedSet = new Set(discardedWorkers);
    target.worktreeMergeSummary.skippedWorkers = target.worktreeMergeSummary.skippedWorkers.filter((sw) => {
      const name = typeof sw === "string" ? sw : sw?.name;
      return !discardedSet.has(name);
    });
  }

  const discardedLabel = discardedWorkers.map((n) => `@${n}`).join(", ");
  const remainingNote =
    remainingWorkers.length > 0
      ? ` Remaining preserved worktrees: ${remainingWorkers.map((n) => `@${n}`).join(", ")}.`
      : "";
  const boardText =
    errors.length === 0
      ? `Discarded isolated worktree(s) for ${discardedLabel}.${remainingNote}`
      : `Worktree discard incomplete for ${failedWorkers.map((w) => `@${w.name}`).join(", ")} (errors: ${errors.join(" | ")}).${remainingNote}`;

  if (isLive) {
    appendBoardMessage(target, {
      from: "system",
      to: ["@all"],
      kind: "system",
      text: boardText,
    });
    await schedulePersist(target);
    const snap = buildSnapshot(target);
    if (target.status !== "running") {
      updateRecentTerminalSnapshotIfCached(dataDir, snap);
    }
    return {
      snapshot: snap,
      discardResult: {
        ok: errors.length === 0,
        discardedWorkers,
        remainingWorkers,
        removed,
        errors,
      },
    };
  }

  target.revision = (Number.isInteger(target.revision) ? target.revision : 0) + 1;
  target.updatedAt = new Date().toISOString();
  target.board = Array.isArray(target.board) ? target.board : [];
  target.board.push({
    seq: target.board.length + 1,
    timestamp: target.updatedAt,
    from: "system",
    to: ["@all"],
    kind: "system",
    text: boardText,
  });
  await persistSwarmSnapshot(getSwarmFilePath(safeId, env), target);
  updateRecentTerminalSnapshotIfCached(dataDir, target);

  return {
    snapshot: target,
    discardResult: {
      ok: errors.length === 0,
      discardedWorkers,
      remainingWorkers,
      removed,
      errors,
    },
  };
}

export const _swarmPersistInternals = Object.freeze({
  DEFAULT_PROGRESS_PERSIST_INTERVAL_MS,
  hasSameStructuralSummary,
  persistSwarmSnapshot,
  schedulePersist,
  isSwarmIdle,
  finalizeSwarmIfIdle,
  activeSwarms,
});

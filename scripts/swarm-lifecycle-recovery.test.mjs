import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { MagpieMcpServer } from "./mcp-server.mjs";
import {
  getActiveSwarmCount,
  getActiveSwarmIds,
  getMagpieSwarmSnapshot,
  isProcessAlive,
  listMagpieSwarms,
  mergeMagpieSwarmWorktrees,
  postToMagpieSwarm,
  retryFailedWorkers,
  startMagpieSwarm,
  stopMagpieSwarm,
} from "./swarm-engine.mjs";
import { createWorkerWorktree } from "./worktree-manager.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SWARM_ENGINE_PATH = path.join(__dirname, "swarm-engine.mjs");
const MCP_SERVER_PATH = path.join(__dirname, "mcp-server.mjs");

function runGit(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

async function initTempGitRepo(tmpRoot) {
  const repoDir = path.join(tmpRoot, "repo");
  const dataDir = path.join(tmpRoot, "data");
  await fsp.mkdir(repoDir, { recursive: true });
  await fsp.mkdir(dataDir, { recursive: true });
  runGit(["init"], repoDir);
  runGit(["config", "user.email", "test@magpie.local"], repoDir);
  runGit(["config", "user.name", "Magpie Test"], repoDir);
  runGit(["config", "core.autocrlf", "false"], repoDir);
  await fsp.writeFile(path.join(repoDir, "README.md"), "# recovery test\n", "utf8");
  runGit(["add", "."], repoDir);
  runGit(["commit", "-m", "init"], repoDir);
  return { repoDir, dataDir };
}

async function createMockGateway({ mode = "hang" } = {}) {
  const server = http.createServer((req, res) => {
    if (req.url?.includes("/v1/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            {
              id: "codex/gpt-6.2-astra",
              owned_by: "codex",
              display_name: "GPT-6.2 Astra",
              tool_call: true,
            },
          ],
        }),
      );
      return;
    }

    if (mode === "fail") {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Simulated gateway failure" } }));
      return;
    }

    if (mode === "complete") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: "All done." }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }),
      );
      return;
    }

    // Default: hang until aborted
    res.writeHead(200, { "Content-Type": "application/json" });
    const timer = setTimeout(() => {
      if (!res.writableEnded) {
        res.end(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: "done" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }),
        );
      }
    }, 30_000);
    timer.unref?.();
    req.on("close", () => clearTimeout(timer));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections?.();
      }),
  };
}

function createMcpChildClient(env) {
  const child = spawn(process.execPath, [MCP_SERVER_PATH], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let nextId = 1;
  let buffer = "";
  const pending = new Map();

  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    for (let idx = buffer.indexOf("\n"); idx !== -1; idx = buffer.indexOf("\n")) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.id != null && pending.has(msg.id)) {
          const { resolve, reject } = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          else resolve(msg.result);
        }
      } catch {
        // ignore non-JSON output
      }
    }
  });

  function request(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  function notify(method, params = {}) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  function waitForExit(timeoutMs = 5000) {
    if (child.exitCode !== null || child.signalCode !== null) {
      return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for MCP server child (pid ${child.pid}) to exit`));
      }, timeoutMs);
      timer.unref?.();
      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
    });
  }

  return { child, request, notify, waitForExit };
}

async function waitForRawDiskCondition(filePath, predicate, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const raw = await fsp.readFile(filePath, "utf8");
      const parsed = JSON.parse(raw);
      if (predicate(parsed)) return parsed;
    } catch {
      // retry until persisted
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for disk snapshot condition at ${filePath}`);
}

test("isProcessAlive follows process.kill(pid, 0) semantics (EPERM alive, ESRCH dead)", () => {
  assert.equal(isProcessAlive(process.pid), true);
  assert.equal(isProcessAlive(0), false);
  assert.equal(isProcessAlive(-1), false);
  assert.equal(isProcessAlive(null), false);
  assert.equal(isProcessAlive("12345"), false);

  assert.equal(
    isProcessAlive(999999, () => {
      const err = new Error("Operation not permitted");
      err.code = "EPERM";
      throw err;
    }),
    true,
  );

  assert.equal(
    isProcessAlive(999999, () => {
      const err = new Error("No such process");
      err.code = "ESRCH";
      throw err;
    }),
    false,
  );
});

const SUPPORTS_POSIX_SIGNALS = process.platform !== "win32";

for (const trigger of ["SIGTERM", "SIGINT", "stdin:end"]) {
  const isPosixSignalTrigger = trigger !== "stdin:end";
  test(`MagpieMcpServer graceful shutdown on ${trigger} stops active swarms and preserves worktrees`, {
    skip:
      isPosixSignalTrigger && !SUPPORTS_POSIX_SIGNALS
        ? `Windows child.kill(${trigger}) terminates the process without invoking JS signal handlers`
        : false,
  }, async () => {
    const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-graceful-shutdown-"));
    const gateway = await createMockGateway({ mode: "hang" });
    let client = null;

    try {
      const { repoDir, dataDir } = await initTempGitRepo(tmpRoot);
      const env = {
        ...process.env,
        PLUGIN_DATA: dataDir,
        MAGPIE_BASE_URL: gateway.baseUrl,
        MAGPIE_API_KEY: "test-key",
      };

      client = createMcpChildClient(env);
      await client.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "1.0.0" },
      });
      client.notify("notifications/initialized", {});

      const launchRes = await client.request("tools/call", {
        name: "magpie_swarm",
        arguments: {
          title: `Graceful ${trigger} Test`,
          workspaceRoot: repoDir,
          model: "codex/gpt-6.2-astra",
          background: true,
          allowWrite: true,
          isolatedWorktree: true,
          workers: [{ name: "author", task: "Edit file", isolatedWorktree: true }],
        },
      });

      const swarmId = launchRes?.structuredContent?.swarm?.swarmId;
      assert.ok(swarmId, "Expected swarmId from magpie_swarm");
      const snapPath = path.join(dataDir, "swarms", `${swarmId}.json`);

      const runningOnDisk = await waitForRawDiskCondition(
        snapPath,
        (s) =>
          s.status === "running" &&
          s.ownerPid === client.child.pid &&
          typeof s.ownerStartedAt === "string" &&
          Boolean(s.workers?.[0]?.worktreePath),
      );
      const wtPath = runningOnDisk.workers[0].worktreePath;
      assert.ok(fs.existsSync(wtPath), "Worktree should exist while running");

      if (trigger === "stdin:end") {
        client.child.stdin.end();
      } else {
        client.child.kill(trigger);
      }

      const exit = await client.waitForExit(5000);
      assert.equal(exit.code, 0, `Expected clean exit code 0 on ${trigger}, got ${JSON.stringify(exit)}`);

      // Read raw JSON directly from disk (proving shutdown persisted terminal state before exit)
      const rawAfterExit = JSON.parse(await fsp.readFile(snapPath, "utf8"));
      assert.equal(rawAfterExit.status, "stopped");
      assert.equal(rawAfterExit.ownerPid, null);
      assert.equal(rawAfterExit.ownerStartedAt, null);
      assert.equal(rawAfterExit.workers[0].status, "stopped");
      assert.equal(rawAfterExit.workers[0].worktreePath, wtPath);
      assert.equal(rawAfterExit.worktreesCleanedUp, false);
      assert.equal(fs.existsSync(wtPath), true, "Worktree must be preserved on disk after graceful shutdown");
    } finally {
      if (client && client.child.exitCode === null && client.child.signalCode === null) {
        client.child.kill("SIGKILL");
      }
      await gateway.close().catch(() => {});
      await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
    }
  });
}

test("abrupt SIGKILL crash leaves dead ownerPid that getMagpieSwarmSnapshot and listMagpieSwarms reconcile while preserving worktrees", async () => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-sigkill-reconcile-"));
  const gateway = await createMockGateway({ mode: "hang" });
  const clientA = null;
  const clientB = null;

  try {
    const { repoDir, dataDir } = await initTempGitRepo(tmpRoot);
    const env = {
      ...process.env,
      PLUGIN_DATA: dataDir,
      MAGPIE_BASE_URL: gateway.baseUrl,
      MAGPIE_API_KEY: "test-key",
    };

    const launchAndSigkill = async (title) => {
      const client = createMcpChildClient(env);
      await client.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "1.0.0" },
      });
      client.notify("notifications/initialized", {});
      const res = await client.request("tools/call", {
        name: "magpie_swarm",
        arguments: {
          title,
          workspaceRoot: repoDir,
          model: "codex/gpt-6.2-astra",
          background: true,
          allowWrite: true,
          isolatedWorktree: true,
          workers: [{ name: "author", task: "Edit file", isolatedWorktree: true }],
        },
      });
      const swarmId = res?.structuredContent?.swarm?.swarmId;
      const snapPath = path.join(dataDir, "swarms", `${swarmId}.json`);
      const running = await waitForRawDiskCondition(
        snapPath,
        (s) => s.status === "running" && s.ownerPid === client.child.pid && Boolean(s.workers?.[0]?.worktreePath),
      );
      const deadPid = client.child.pid;
      client.child.kill("SIGKILL");
      await client.waitForExit(5000);
      return { swarmId, snapPath, deadPid, runningRevision: running.revision, wtPath: running.workers[0].worktreePath };
    };

    // Swarm A: reconciled via getMagpieSwarmSnapshot
    const swarmA = await launchAndSigkill("Crash Snapshot Reconcile");
    const rawBeforeA = JSON.parse(await fsp.readFile(swarmA.snapPath, "utf8"));
    assert.equal(rawBeforeA.status, "running");
    assert.equal(rawBeforeA.ownerPid, swarmA.deadPid);

    const reconciledA = await getMagpieSwarmSnapshot(swarmA.swarmId, env);
    assert.equal(reconciledA.status, "stopped");
    assert.equal(reconciledA.ownerPid, null);
    assert.equal(reconciledA.ownerStartedAt, null);
    assert.ok(reconciledA.revision > swarmA.runningRevision);
    assert.equal(reconciledA.workers[0].status, "stopped");
    assert.equal(reconciledA.workers[0].worktreePath, swarmA.wtPath);
    assert.equal(reconciledA.worktreesCleanedUp, false);
    assert.equal(fs.existsSync(swarmA.wtPath), true);
    assert.ok(
      reconciledA.board.some((m) => m.kind === "system" && m.text.includes(`PID ${swarmA.deadPid}`)),
      "Expected system board recovery note mentioning dead PID",
    );

    // Swarm B: reconciled via listMagpieSwarms
    const swarmB = await launchAndSigkill("Crash List Reconcile");
    const list = await listMagpieSwarms(env);
    const entryB = list.find((s) => s.swarmId === swarmB.swarmId);
    assert.ok(entryB);
    assert.equal(entryB.status, "stopped");
    assert.equal(fs.existsSync(swarmB.wtPath), true);
    const persistedB = JSON.parse(await fsp.readFile(swarmB.snapPath, "utf8"));
    assert.equal(persistedB.status, "stopped");
    assert.equal(persistedB.ownerPid, null);
  } finally {
    if (clientA && clientA.child.exitCode === null) clientA.child.kill("SIGKILL");
    if (clientB && clientB.child.exitCode === null) clientB.child.kill("SIGKILL");
    await gateway.close().catch(() => {});
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("reconciliation handles legacy snapshots without ownerPid, respects live external ownerPid, and surfaces dead-board posts + UI poll transitions", async () => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-dead-board-poll-"));
  const dataDir = path.join(tmpRoot, "data");
  const swarmsDir = path.join(dataDir, "swarms");
  await fsp.mkdir(swarmsDir, { recursive: true });
  const env = { ...process.env, PLUGIN_DATA: dataDir };

  // Spawn a real external live process to verify live ownerPid is NOT falsely reconciled
  const liveOwner = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
    stdio: "ignore",
  });

  const prevPluginData = process.env.PLUGIN_DATA;
  process.env.PLUGIN_DATA = dataDir;

  try {
    // 1. Live external ownerPid must remain "running"
    const liveExternalId = "swarm_live_external_owner";
    await fsp.writeFile(
      path.join(swarmsDir, `${liveExternalId}.json`),
      JSON.stringify({
        swarmId: liveExternalId,
        title: "Live External Owner",
        status: "running",
        revision: 3,
        ownerPid: liveOwner.pid,
        ownerStartedAt: new Date().toISOString(),
        workspaceRoot: tmpRoot,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        board: [
          { seq: 1, timestamp: new Date().toISOString(), from: "coordinator", to: ["@all"], kind: "brief", text: "hi" },
        ],
        workers: [{ name: "author", status: "working" }],
      }),
      "utf8",
    );
    const liveSnap = await getMagpieSwarmSnapshot(liveExternalId, env);
    assert.equal(liveSnap.status, "running");
    assert.equal(liveSnap.ownerPid, liveOwner.pid);

    // 2. Legacy disk-only "running" snapshot without ownerPid is reconciled safely
    const legacyId = "swarm_legacy_no_owner";
    await fsp.writeFile(
      path.join(swarmsDir, `${legacyId}.json`),
      JSON.stringify({
        swarmId: legacyId,
        title: "Legacy Running Swarm",
        status: "running",
        workspaceRoot: tmpRoot,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        board: [],
        workers: [{ name: "author", status: "working" }],
      }),
      "utf8",
    );
    const legacySnap = await getMagpieSwarmSnapshot(legacyId, env);
    assert.equal(legacySnap.status, "stopped");
    assert.equal(legacySnap.ownerPid, null);
    assert.ok(Number.isInteger(legacySnap.revision) && legacySnap.revision >= 2);
    assert.ok(legacySnap.board.some((m) => m.kind === "system" && m.text.includes("ownerPid")));

    // 3. postToMagpieSwarm against a dead-owner swarm reconciles status and does not return "running"
    const deadPostId = "swarm_dead_post";
    await fsp.writeFile(
      path.join(swarmsDir, `${deadPostId}.json`),
      JSON.stringify({
        swarmId: deadPostId,
        title: "Dead Post Target",
        status: "running",
        revision: 4,
        ownerPid: 999_999_991,
        ownerStartedAt: new Date().toISOString(),
        workspaceRoot: tmpRoot,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        board: [
          {
            seq: 1,
            timestamp: new Date().toISOString(),
            from: "coordinator",
            to: ["@all"],
            kind: "brief",
            text: "init",
          },
        ],
        workers: [{ name: "author", status: "working" }],
      }),
      "utf8",
    );

    const server = new MagpieMcpServer();
    const uiPostRes = await server.handleToolCall("magpie_ui_post_message", {
      swarmId: deadPostId,
      to: ["@author"],
      text: "Please check status",
    });
    assert.equal(uiPostRes.structuredContent?.swarm?.status, "stopped");
    assert.match(uiPostRes.text, /no live worker/i);
    assert.ok(
      uiPostRes.structuredContent.swarm.board.some((m) => m.kind === "system" && /no live workers/i.test(m.text)),
    );

    // 4. magpie_ui_get_swarm returns reconciled terminal snapshot instead of unchanged: true
    const deadPollId = "swarm_dead_ui_poll";
    await fsp.writeFile(
      path.join(swarmsDir, `${deadPollId}.json`),
      JSON.stringify({
        swarmId: deadPollId,
        title: "Dead UI Poll Target",
        status: "running",
        revision: 7,
        ownerPid: 999_999_992,
        ownerStartedAt: new Date().toISOString(),
        workspaceRoot: tmpRoot,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        board: [
          {
            seq: 1,
            timestamp: new Date().toISOString(),
            from: "coordinator",
            to: ["@all"],
            kind: "brief",
            text: "init",
          },
        ],
        workers: [{ name: "author", status: "working" }],
      }),
      "utf8",
    );

    const pollRes = await server.handleToolCall("magpie_ui_get_swarm", {
      swarmId: deadPollId,
      sinceRevision: 7,
      sinceSeq: 1,
    });
    assert.notEqual(pollRes.structuredContent?.unchanged, true);
    assert.equal(pollRes.structuredContent?.swarm?.status, "stopped");
    assert.ok(pollRes.structuredContent?.swarm?.revision > 7);
    assert.equal(pollRes.structuredContent?.swarm?.ownerPid, null);

    // Direct postToMagpieSwarm also never returns "running" for a dead-owner swarm
    const directDeadId = "swarm_dead_direct_post";
    await fsp.writeFile(
      path.join(swarmsDir, `${directDeadId}.json`),
      JSON.stringify({
        swarmId: directDeadId,
        title: "Dead Direct Post",
        status: "running",
        revision: 2,
        ownerPid: 999_999_993,
        ownerStartedAt: new Date().toISOString(),
        workspaceRoot: tmpRoot,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        board: [],
        workers: [{ name: "author", status: "working" }],
      }),
      "utf8",
    );
    const directPostSnap = await postToMagpieSwarm(directDeadId, { text: "Ping" }, env);
    assert.equal(directPostSnap.status, "stopped");
    assert.equal(directPostSnap.ownerPid, null);
    assert.ok(directPostSnap.board.some((m) => m.kind === "system" && /no live workers/i.test(m.text)));
  } finally {
    liveOwner.kill("SIGKILL");
    if (prevPluginData === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = prevPluginData;
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("settled completed, failed, and stopped runtimes are evicted from activeSwarms", async () => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-evict-"));
  const repoDir = path.join(tmpRoot, "repo");
  const dataDir = path.join(tmpRoot, "data");
  await fsp.mkdir(repoDir, { recursive: true });
  await fsp.mkdir(dataDir, { recursive: true });
  await fsp.writeFile(path.join(repoDir, "README.md"), "# evict test\n", "utf8");

  const completeGw = await createMockGateway({ mode: "complete" });
  const failGw = await createMockGateway({ mode: "fail" });
  const hangGw = await createMockGateway({ mode: "hang" });

  try {
    // 1. Completed swarm
    const completeEnv = {
      ...process.env,
      PLUGIN_DATA: dataDir,
      MAGPIE_BASE_URL: completeGw.baseUrl,
      MAGPIE_API_KEY: "test-key",
    };
    const completed = await startMagpieSwarm(
      {
        title: "Completed Evict Test",
        workspaceRoot: repoDir,
        model: "codex/gpt-6.2-astra",
        background: false,
        workers: [{ name: "author", task: "Reply done" }],
      },
      completeEnv,
    );
    assert.equal(completed.snapshot.status, "completed");
    assert.equal(completed.snapshot.ownerPid, null);
    assert.equal(getActiveSwarmIds().includes(completed.swarmId), false);

    // 2. Failed swarm
    const failEnv = {
      ...process.env,
      PLUGIN_DATA: dataDir,
      MAGPIE_BASE_URL: failGw.baseUrl,
      MAGPIE_API_KEY: "test-key",
    };
    const failed = await startMagpieSwarm(
      {
        title: "Failed Evict Test",
        workspaceRoot: repoDir,
        model: "codex/gpt-6.2-astra",
        background: false,
        workers: [{ name: "author", task: "Will fail" }],
      },
      failEnv,
    );
    assert.equal(failed.snapshot.status, "failed");
    assert.equal(failed.snapshot.ownerPid, null);
    assert.equal(getActiveSwarmIds().includes(failed.swarmId), false);

    // 3. Stopped swarm
    const hangEnv = {
      ...process.env,
      PLUGIN_DATA: dataDir,
      MAGPIE_BASE_URL: hangGw.baseUrl,
      MAGPIE_API_KEY: "test-key",
    };
    const running = await startMagpieSwarm(
      {
        title: "Stopped Evict Test",
        workspaceRoot: repoDir,
        model: "codex/gpt-6.2-astra",
        background: true,
        workers: [{ name: "author", task: "Hang until stopped" }],
      },
      hangEnv,
    );
    assert.equal(getActiveSwarmIds().includes(running.swarmId), true);
    assert.equal(running.snapshot.ownerPid, process.pid);
    const stopped = await stopMagpieSwarm(running.swarmId, hangEnv, { cleanupWorktrees: false });
    assert.equal(stopped.status, "stopped");
    assert.equal(stopped.ownerPid, null);
    assert.equal(getActiveSwarmIds().includes(running.swarmId), false);
    assert.equal(getActiveSwarmCount(), 0);
  } finally {
    await completeGw.close().catch(() => {});
    await failGw.close().catch(() => {});
    await hangGw.close().catch(() => {});
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function listSwarmBranches(repoDir) {
  return runGit(["branch", "--list", "magpie-swarm/*"], repoDir)
    .split(/\r?\n/)
    .map((line) => line.replace(/^\*?\s+/, "").trim())
    .filter(Boolean);
}

function listWorktreePaths(repoDir) {
  return runGit(["worktree", "list", "--porcelain"], repoDir)
    .split(/\r?\n/)
    .filter((line) => line.startsWith("worktree "))
    .map((line) => path.resolve(line.slice("worktree ".length).trim()));
}

async function waitForCondition(checkFn, timeoutMs = 10_000, description = "condition") {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await checkFn();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${description}`);
}

test("stop drain timeout defers runtime eviction until late worker cleanup and disk snapshot settle, then restart recovers cleanly", async () => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-timeout-evict-restart-"));
  const slowWorktreeCreated = createDeferred();
  const releaseSlowWorktree = createDeferred();
  let slowWorktreePath = null;
  let fastWorktreePath = null;
  const fastWorktreeCreated = createDeferred();

  const gateway = await createMockGateway({ mode: "hang" });

  try {
    const { repoDir, dataDir } = await initTempGitRepo(tmpRoot);
    const env = {
      ...process.env,
      PLUGIN_DATA: dataDir,
      MAGPIE_BASE_URL: gateway.baseUrl,
      MAGPIE_API_KEY: "test-key",
    };

    const { swarmId } = await startMagpieSwarm(
      {
        title: "Stop Timeout Deferred Cleanup + Restart Test",
        workspaceRoot: repoDir,
        model: "codex/gpt-6.2-astra",
        allowWrite: true,
        isolatedWorktree: true,
        background: true,
        workers: [
          { name: "worker_fast", task: "Edit file A", isolatedWorktree: true },
          { name: "worker_slow", task: "Edit file B", isolatedWorktree: true },
        ],
        _createWorkerWorktree: async (args) => {
          const wt = await createWorkerWorktree(args);
          if (args.workerName === "worker_fast") {
            fastWorktreePath = wt.worktreePath;
            fastWorktreeCreated.resolve();
            return wt;
          }
          slowWorktreePath = wt.worktreePath;
          slowWorktreeCreated.resolve();
          await releaseSlowWorktree.promise;
          return wt;
        },
      },
      env,
    );

    await Promise.all([fastWorktreeCreated.promise, slowWorktreeCreated.promise]);
    assert.ok(fastWorktreePath && fs.existsSync(fastWorktreePath));
    assert.ok(slowWorktreePath && fs.existsSync(slowWorktreePath));

    const snapPath = path.join(dataDir, "swarms", `${swarmId}.json`);
    const stopped = await stopMagpieSwarm(swarmId, env, {
      cleanupWorktrees: true,
      drainTimeoutMs: 150,
    });

    assert.equal(stopped.status, "stopped");
    assert.equal(stopped.ownerPid, null);
    assert.equal(stopped.ownerStartedAt, null);
    assert.equal(stopped.worktreesCleanedUp, false);
    assert.ok(
      stopped.worktreeCleanupErrors.some((e) => e.includes("@worker_slow") && e.includes("drain timeout")),
      `Expected drain timeout error for @worker_slow, got: ${JSON.stringify(stopped.worktreeCleanupErrors)}`,
    );
    assert.equal(fs.existsSync(fastWorktreePath), false);
    assert.equal(fs.existsSync(slowWorktreePath), true);

    // Runtime must NOT be evicted while worker_slow is still active with pending deferred cleanup/persist
    assert.equal(getActiveSwarmIds().includes(swarmId), true);

    // Release the late worker and wait until the runtime is evicted from activeSwarms
    releaseSlowWorktree.resolve();
    await waitForCondition(
      () => !getActiveSwarmIds().includes(swarmId),
      10_000,
      "eviction after deferred cleanup and disk persistence",
    );

    // Immediately upon eviction, the recovered state must already be persisted on disk
    const diskSnap = JSON.parse(await fsp.readFile(snapPath, "utf8"));
    assert.equal(diskSnap.status, "stopped");
    assert.equal(diskSnap.ownerPid, null);
    assert.equal(diskSnap.ownerStartedAt, null);
    assert.equal(diskSnap.worktreesCleanedUp, true);
    assert.deepEqual(diskSnap.worktreeCleanupErrors, []);
    assert.equal(diskSnap.workers.find((w) => w.name === "worker_slow")?.worktreePath, null);
    assert.equal(fs.existsSync(slowWorktreePath), false);
    assert.deepEqual(listSwarmBranches(repoDir), []);
    assert.equal(listWorktreePaths(repoDir).length, 1);

    // Fresh process restart (empty activeSwarms) observes the clean persisted state with no re-reconciliation
    const childScript = `
      import { pathToFileURL } from "node:url";
      const mod = await import(pathToFileURL(${JSON.stringify(SWARM_ENGINE_PATH)}).href);
      const mcp = await import(pathToFileURL(${JSON.stringify(MCP_SERVER_PATH)}).href);
      const snap = await mod.getMagpieSwarmSnapshot(${JSON.stringify(swarmId)}, process.env);
      const list = await mod.listMagpieSwarms(process.env);
      const server = new mcp.MagpieMcpServer();
      const poll = await server.handleToolCall("magpie_ui_get_swarm", {
        swarmId: ${JSON.stringify(swarmId)},
        sinceRevision: ${JSON.stringify(diskSnap.revision)},
        sinceSeq: ${JSON.stringify(diskSnap.board?.at(-1)?.seq || 0)}
      });
      process.stdout.write(JSON.stringify({ snap, list, poll }));
    `;
    const childOut = execFileSync(process.execPath, ["--input-type=module", "-e", childScript], {
      env,
      encoding: "utf8",
    });
    const { snap: restartedSnap, list: restartedList, poll: restartedPoll } = JSON.parse(childOut);

    assert.equal(restartedSnap.status, "stopped");
    assert.equal(restartedSnap.ownerPid, null);
    assert.equal(restartedSnap.revision, diskSnap.revision);
    assert.equal(restartedSnap.worktreesCleanedUp, true);
    assert.deepEqual(restartedSnap.worktreeCleanupErrors, []);
    assert.equal(restartedSnap.workers.find((w) => w.name === "worker_slow")?.worktreePath, null);
    assert.equal(restartedList.find((s) => s.swarmId === swarmId)?.status, "stopped");
    assert.equal(restartedPoll.structuredContent?.unchanged, true);
  } finally {
    releaseSlowWorktree.resolve();
    await gateway.close().catch(() => {});
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("safe-stop drain timeout persists late worker worktreePath before eviction so restarted process can inspect and clean up", async () => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-safestop-timeout-restart-"));
  const slowWorktreeCreated = createDeferred();
  const releaseSlowWorktree = createDeferred();
  let slowWorktreePath = null;

  const gateway = await createMockGateway({ mode: "hang" });

  try {
    const { repoDir, dataDir } = await initTempGitRepo(tmpRoot);
    const env = {
      ...process.env,
      PLUGIN_DATA: dataDir,
      MAGPIE_BASE_URL: gateway.baseUrl,
      MAGPIE_API_KEY: "test-key",
    };

    const { swarmId } = await startMagpieSwarm(
      {
        title: "Safe-Stop Timeout Late Worktree + Restart Cleanup Test",
        workspaceRoot: repoDir,
        model: "codex/gpt-6.2-astra",
        allowWrite: true,
        isolatedWorktree: true,
        background: true,
        workers: [{ name: "worker_slow", task: "Edit file B", isolatedWorktree: true }],
        _createWorkerWorktree: async (args) => {
          const wt = await createWorkerWorktree(args);
          slowWorktreePath = wt.worktreePath;
          slowWorktreeCreated.resolve();
          await releaseSlowWorktree.promise;
          return wt;
        },
      },
      env,
    );

    await slowWorktreeCreated.promise;
    assert.ok(slowWorktreePath && fs.existsSync(slowWorktreePath));

    const snapPath = path.join(dataDir, "swarms", `${swarmId}.json`);
    const stopped = await stopMagpieSwarm(swarmId, env, {
      cleanupWorktrees: false,
      drainTimeoutMs: 150,
    });

    assert.equal(stopped.status, "stopped");
    assert.equal(stopped.ownerPid, null);
    assert.equal(stopped.worktreesCleanedUp, false);
    assert.equal(stopped.workers[0].worktreePath, null);
    // Runtime must remain in activeSwarms until worker_slow exits and persists its created worktreePath
    assert.equal(getActiveSwarmIds().includes(swarmId), true);

    releaseSlowWorktree.resolve();
    await waitForCondition(
      () => !getActiveSwarmIds().includes(swarmId),
      10_000,
      "eviction after late worker worktreePath persistence",
    );

    // Immediately upon eviction, disk snapshot must contain the preserved worktreePath
    const diskSnap = JSON.parse(await fsp.readFile(snapPath, "utf8"));
    assert.equal(diskSnap.status, "stopped");
    assert.equal(diskSnap.ownerPid, null);
    assert.equal(diskSnap.worktreesCleanedUp, false);
    assert.equal(diskSnap.workers[0].worktreePath, slowWorktreePath);
    assert.equal(fs.existsSync(slowWorktreePath), true);
    assert.equal(listSwarmBranches(repoDir).length, 1);

    // Fresh restarted process discovers the persisted worktreePath and cleans it up cleanly
    const childScript = `
      import { pathToFileURL } from "node:url";
      const mod = await import(pathToFileURL(${JSON.stringify(SWARM_ENGINE_PATH)}).href);
      const before = await mod.getMagpieSwarmSnapshot(${JSON.stringify(swarmId)}, process.env);
      const cleaned = await mod.stopMagpieSwarm(${JSON.stringify(swarmId)}, process.env, { cleanupWorktrees: true });
      process.stdout.write(JSON.stringify({ before, cleaned }));
    `;
    const childOut = execFileSync(process.execPath, ["--input-type=module", "-e", childScript], {
      env,
      encoding: "utf8",
    });
    const { before, cleaned } = JSON.parse(childOut);

    assert.equal(before.status, "stopped");
    assert.equal(before.workers[0].worktreePath, slowWorktreePath);
    assert.equal(cleaned.status, "stopped");
    assert.equal(cleaned.worktreesCleanedUp, true);
    assert.deepEqual(cleaned.worktreeCleanupErrors, []);
    assert.equal(cleaned.workers[0].worktreePath, null);
    assert.equal(fs.existsSync(slowWorktreePath), false);
    assert.deepEqual(listSwarmBranches(repoDir), []);
    assert.equal(listWorktreePaths(repoDir).length, 1);
  } finally {
    releaseSlowWorktree.resolve();
    await gateway.close().catch(() => {});
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("evicted failed swarm remains recoverable via retryFailedWorkers and re-evicts cleanly after completion", async () => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-evict-retry-"));
  const repoDir = path.join(tmpRoot, "repo");
  const dataDir = path.join(tmpRoot, "data");
  await fsp.mkdir(repoDir, { recursive: true });
  await fsp.mkdir(dataDir, { recursive: true });
  await fsp.writeFile(path.join(repoDir, "README.md"), "# retry evict test\n", "utf8");

  let shouldFail = true;
  const retryRequestStarted = createDeferred();
  const releaseRetryResponse = createDeferred();
  const server = http.createServer((req, res) => {
    if (req.url?.includes("/v1/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            {
              id: "codex/gpt-6.2-astra",
              owned_by: "codex",
              display_name: "GPT-6.2 Astra",
              tool_call: true,
            },
          ],
        }),
      );
      return;
    }

    if (shouldFail) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Simulated transient failure" } }));
      return;
    }

    retryRequestStarted.resolve();
    releaseRetryResponse.promise.then(() => {
      if (!res.writableEnded) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: "Recovered cleanly." }, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }),
        );
      }
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const env = {
      ...process.env,
      PLUGIN_DATA: dataDir,
      MAGPIE_BASE_URL: baseUrl,
      MAGPIE_API_KEY: "test-key",
    };

    const failed = await startMagpieSwarm(
      {
        title: "Evicted Failed Retry Test",
        workspaceRoot: repoDir,
        model: "codex/gpt-6.2-astra",
        background: false,
        workers: [{ name: "author", task: "Attempt work" }],
      },
      env,
    );

    assert.equal(failed.snapshot.status, "failed");
    assert.equal(failed.snapshot.ownerPid, null);
    assert.equal(getActiveSwarmIds().includes(failed.swarmId), false);
    assert.equal(getActiveSwarmCount(), 0);

    // Gateway recovers; explicit retry must succeed even though failed runtime was evicted from activeSwarms
    shouldFail = false;
    const retried = await retryFailedWorkers(failed.swarmId, { text: "Gateway restored, retry now." }, env);
    await retryRequestStarted.promise;
    assert.equal(retried.status, "running");
    assert.equal(retried.ownerPid, process.pid);
    assert.equal(getActiveSwarmIds().includes(failed.swarmId), true);

    // Release the retried turn and wait for completion and subsequent eviction back out of activeSwarms
    releaseRetryResponse.resolve();
    const completed = await waitForCondition(
      async () => {
        const snap = await getMagpieSwarmSnapshot(failed.swarmId, env);
        return snap?.status === "completed" && !getActiveSwarmIds().includes(failed.swarmId) ? snap : null;
      },
      10_000,
      "retried swarm completion and re-eviction",
    );

    assert.equal(completed.status, "completed");
    assert.equal(completed.ownerPid, null);
    assert.equal(completed.workers[0].status, "done");
    assert.equal(getActiveSwarmCount(), 0);
  } finally {
    releaseRetryResponse.resolve();
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections?.();
    }).catch(() => {});
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("post-merge wakeup preserves applied files without copying unrelated dirty files, clears stale merge state, promotes swarm before dispatch, and completes a second merge", async () => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-post-merge-wakeup-"));
  let modelCallCount = 0;
  let readFileToolOutput = null;
  let worktreeCreateCount = 0;
  let firstWorktreePath = null;
  let secondWorktreePath = null;
  let statusAtSecondWorktreeCreate = null;
  let ownerPidAtSecondWorktreeCreate = null;
  let activeAtSecondWorktreeCreate = false;
  let mergeSummaryAtSecondWorktreeCreate = "unset";
  let mergedWorkersAtSecondWorktreeCreate = null;
  let authorWorktreeMergedAtSecondCreate = null;
  let secondWorktreeHadMergedNote = false;
  let secondWorktreeHadUnrelatedDirty = true;
  let secondWorktreeReadmeContent = null;
  let swarmIdRef = null;
  let envRef = null;

  const server = http.createServer((req, res) => {
    if (req.url?.includes("/v1/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            {
              id: "codex/gpt-6.2-astra",
              owned_by: "codex",
              display_name: "GPT-6.2 Astra",
              tool_call: true,
            },
          ],
        }),
      );
      return;
    }

    let body = "";
    req.on("data", (chunk) => {
      body += chunk.toString("utf8");
    });
    req.on("end", () => {
      modelCallCount++;
      const parsed = body ? JSON.parse(body) : {};
      const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
      const toolMsgs = messages.filter((m) => m.role === "tool");

      let message;
      if (modelCallCount === 1) {
        message = {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_write_1",
              type: "function",
              function: {
                name: "write_file",
                arguments: JSON.stringify({ path: "merged-note.txt", content: "merged content ok\n" }),
              },
            },
          ],
        };
      } else if (modelCallCount === 2) {
        message = {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_finish_1",
              type: "function",
              function: {
                name: "finish_task",
                arguments: JSON.stringify({ summary: "Wrote merged-note.txt" }),
              },
            },
          ],
        };
      } else if (modelCallCount === 3) {
        message = {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_read_2",
              type: "function",
              function: {
                name: "read_file",
                arguments: JSON.stringify({ path: "merged-note.txt" }),
              },
            },
          ],
        };
      } else if (modelCallCount === 4) {
        const lastTool = toolMsgs[toolMsgs.length - 1];
        readFileToolOutput = typeof lastTool?.content === "string" ? lastTool.content : JSON.stringify(lastTool);
        message = {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_write_2",
              type: "function",
              function: {
                name: "write_file",
                arguments: JSON.stringify({
                  path: "merged-note.txt",
                  content: "merged content ok\nsecond turn edit\n",
                }),
              },
            },
          ],
        };
      } else {
        message = {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_finish_2",
              type: "function",
              function: {
                name: "finish_task",
                arguments: JSON.stringify({ summary: "Read and updated merged-note.txt after wakeup" }),
              },
            },
          ],
        };
      }

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              message,
              finish_reason: message.tool_calls ? "tool_calls" : "stop",
            },
          ],
          usage: { prompt_tokens: 20, completion_tokens: 10 },
        }),
      );
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const { repoDir, dataDir } = await initTempGitRepo(tmpRoot);
    const env = {
      ...process.env,
      PLUGIN_DATA: dataDir,
      MAGPIE_BASE_URL: baseUrl,
      MAGPIE_API_KEY: "test-key",
    };
    envRef = env;

    const { swarmId, snapshot: completed } = await startMagpieSwarm(
      {
        title: "Post-Merge Wakeup Recovery Test",
        workspaceRoot: repoDir,
        model: "codex/gpt-6.2-astra",
        endpoint: "chat",
        allowWrite: true,
        isolatedWorktree: true,
        autoMergeWorktrees: true,
        inheritWorkspaceRules: false,
        background: false,
        workers: [{ name: "author", task: "Create merged-note.txt", allowWrite: true, isolatedWorktree: true }],
        _createWorkerWorktree: async (args) => {
          worktreeCreateCount++;
          if (worktreeCreateCount === 2 && swarmIdRef) {
            activeAtSecondWorktreeCreate = getActiveSwarmIds().includes(swarmIdRef);
            const liveSnap = await getMagpieSwarmSnapshot(swarmIdRef, envRef);
            statusAtSecondWorktreeCreate = liveSnap?.status ?? null;
            ownerPidAtSecondWorktreeCreate = liveSnap?.ownerPid ?? null;
            mergeSummaryAtSecondWorktreeCreate = liveSnap?.worktreeMergeSummary ?? null;
            mergedWorkersAtSecondWorktreeCreate = liveSnap?.mergedWorktreeWorkers ?? null;
            authorWorktreeMergedAtSecondCreate =
              liveSnap?.workers?.find((w) => w.name === "author")?.worktreeMerged ?? null;
          }
          const wt = await createWorkerWorktree(args);
          if (worktreeCreateCount === 1) firstWorktreePath = wt.worktreePath;
          if (worktreeCreateCount === 2) {
            secondWorktreePath = wt.worktreePath;
            secondWorktreeHadMergedNote = fs.existsSync(path.join(wt.worktreePath, "merged-note.txt"));
            secondWorktreeHadUnrelatedDirty = fs.existsSync(path.join(wt.worktreePath, "unrelated-dirty.txt"));
            secondWorktreeReadmeContent = await fsp.readFile(path.join(wt.worktreePath, "README.md"), "utf8");
          }
          return wt;
        },
      },
      env,
    );
    swarmIdRef = swarmId;

    assert.equal(completed.status, "completed");
    assert.equal(completed.worktreeMergeSummary?.ok, true);
    assert.deepEqual(completed.mergedWorktreeWorkers, ["author"]);
    assert.equal(worktreeCreateCount, 1);
    assert.ok(firstWorktreePath && !fs.existsSync(firstWorktreePath), "Merged worktree should be deleted on disk");
    assert.equal(await fsp.readFile(path.join(repoDir, "merged-note.txt"), "utf8"), "merged content ok\n");

    const mergedWorker = completed.workers.find((w) => w.name === "author");
    assert.equal(mergedWorker.worktreePath, null);
    assert.equal(mergedWorker.branch, null);
    assert.equal(mergedWorker.worktreeMerged, true);
    assert.deepEqual(mergedWorker.mergedFilesApplied, ["merged-note.txt"]);

    // Add unrelated dirty files in the main repo before reopening @author; these must NOT be copied into the new worktree
    await fsp.writeFile(path.join(repoDir, "unrelated-dirty.txt"), "do not copy me\n", "utf8");
    await fsp.writeFile(path.join(repoDir, "README.md"), "# dirty readme in main\n", "utf8");

    // Posting to @coordinator wakes zero workers and must NOT promote completed swarm to running
    const coordPost = await postToMagpieSwarm(
      swarmId,
      { from: "coordinator", to: ["@coordinator"], text: "Status note only" },
      env,
    );
    assert.equal(coordPost.status, "completed");
    assert.equal(getActiveSwarmIds().includes(swarmId), false);

    // Waking @author must promote swarm to running before dispatch, clear stale merge state,
    // recreate the worktree with merged-note.txt (and no unrelated dirty files), and complete a second merge
    await postToMagpieSwarm(
      swarmId,
      { from: "coordinator", to: ["@author"], text: "Read merged-note.txt, append a second line, and finish." },
      env,
    );

    const reopenedFinal = await waitForCondition(
      async () => {
        const snap = await getMagpieSwarmSnapshot(swarmId, env);
        return snap?.status === "completed" && !getActiveSwarmIds().includes(swarmId) && modelCallCount >= 5
          ? snap
          : null;
      },
      10_000,
      "post-merge wakeup turn and second auto-merge completion",
    );

    assert.equal(worktreeCreateCount, 2, "Expected isolated worktree to be recreated on post-merge wakeup");
    assert.equal(activeAtSecondWorktreeCreate, true, "Swarm must be restored to activeSwarms before worker dispatch");
    assert.equal(statusAtSecondWorktreeCreate, "running", "Swarm status must be promoted to running before dispatch");
    assert.equal(ownerPidAtSecondWorktreeCreate, process.pid, "Swarm ownerPid must be restored before dispatch");
    assert.equal(mergeSummaryAtSecondWorktreeCreate, null, "Stale worktreeMergeSummary must be cleared on reopen");
    assert.deepEqual(
      mergedWorkersAtSecondWorktreeCreate,
      [],
      "Reopened author must be removed from mergedWorktreeWorkers before dispatch",
    );
    assert.equal(authorWorktreeMergedAtSecondCreate, false);
    assert.equal(secondWorktreeHadMergedNote, true, "Reopened worktree must include author's previously merged file");
    assert.equal(
      secondWorktreeHadUnrelatedDirty,
      false,
      "Reopened worktree must NOT copy unrelated dirty files from main repo",
    );
    assert.equal(
      secondWorktreeReadmeContent,
      "# recovery test\n",
      "Reopened worktree must keep HEAD content for unrelated dirty tracked files",
    );
    assert.ok(readFileToolOutput, "Expected read_file tool output on wakeup turn");
    assert.doesNotMatch(readFileToolOutput, /ENOENT/i);
    assert.match(readFileToolOutput, /merged content ok/);
    assert.equal(reopenedFinal.status, "completed");
    assert.equal(reopenedFinal.worktreeMergeSummary?.ok, true, "Second auto-merge must succeed");
    assert.deepEqual(reopenedFinal.worktreeMergeSummary?.filesApplied, ["merged-note.txt"]);
    assert.deepEqual(reopenedFinal.mergedWorktreeWorkers, ["author"]);
    assert.equal(reopenedFinal.workers[0].status, "done");
    assert.equal(reopenedFinal.workers[0].worktreeMerged, true);
    assert.equal(reopenedFinal.workers[0].worktreePath, null);
    assert.ok(secondWorktreePath && !fs.existsSync(secondWorktreePath), "Second merged worktree should be cleaned up");
    assert.equal(
      await fsp.readFile(path.join(repoDir, "merged-note.txt"), "utf8"),
      "merged content ok\nsecond turn edit\n",
    );
    assert.equal(await fsp.readFile(path.join(repoDir, "unrelated-dirty.txt"), "utf8"), "do not copy me\n");
    assert.equal(await fsp.readFile(path.join(repoDir, "README.md"), "utf8"), "# dirty readme in main\n");
  } finally {
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections?.();
    }).catch(() => {});
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("reopened merged worker without autoMerge clears stale merge summary until manual second merge and blocks concurrent main edits", async () => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-manual-remerge-"));
  let modelCallCount = 0;
  let readFileToolOutput = null;

  const server = http.createServer((req, res) => {
    if (req.url?.includes("/v1/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            {
              id: "codex/gpt-6.2-astra",
              owned_by: "codex",
              display_name: "GPT-6.2 Astra",
              tool_call: true,
            },
          ],
        }),
      );
      return;
    }

    let body = "";
    req.on("data", (chunk) => {
      body += chunk.toString("utf8");
    });
    req.on("end", () => {
      modelCallCount++;
      const parsed = body ? JSON.parse(body) : {};
      const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
      const toolMsgs = messages.filter((m) => m.role === "tool");

      let message;
      if (modelCallCount === 1) {
        message = {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_write_1",
              type: "function",
              function: {
                name: "write_file",
                arguments: JSON.stringify({ path: "merged-note.txt", content: "v1\n" }),
              },
            },
            {
              id: "call_write_readme_1",
              type: "function",
              function: {
                name: "write_file",
                arguments: JSON.stringify({ path: "README.md", content: "# recovery test\nv1\n" }),
              },
            },
          ],
        };
      } else if (modelCallCount === 2) {
        message = {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_finish_1",
              type: "function",
              function: {
                name: "finish_task",
                arguments: JSON.stringify({ summary: "Created merged-note.txt v1 and updated README.md v1" }),
              },
            },
          ],
        };
      } else if (modelCallCount === 3) {
        message = {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_read_2",
              type: "function",
              function: {
                name: "read_file",
                arguments: JSON.stringify({ path: "merged-note.txt" }),
              },
            },
          ],
        };
      } else if (modelCallCount === 4) {
        const lastTool = toolMsgs[toolMsgs.length - 1];
        readFileToolOutput = typeof lastTool?.content === "string" ? lastTool.content : JSON.stringify(lastTool);
        message = {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_write_2",
              type: "function",
              function: {
                name: "write_file",
                arguments: JSON.stringify({ path: "merged-note.txt", content: "v1\nv2\n" }),
              },
            },
            {
              id: "call_write_readme_2",
              type: "function",
              function: {
                name: "write_file",
                arguments: JSON.stringify({ path: "README.md", content: "# recovery test\nv1\nv2\n" }),
              },
            },
          ],
        };
      } else {
        message = {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_finish_2",
              type: "function",
              function: {
                name: "finish_task",
                arguments: JSON.stringify({ summary: "Updated merged-note.txt and README.md to v2" }),
              },
            },
          ],
        };
      }

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              message,
              finish_reason: message.tool_calls ? "tool_calls" : "stop",
            },
          ],
          usage: { prompt_tokens: 20, completion_tokens: 10 },
        }),
      );
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const { repoDir, dataDir } = await initTempGitRepo(tmpRoot);
    const env = {
      ...process.env,
      PLUGIN_DATA: dataDir,
      MAGPIE_BASE_URL: baseUrl,
      MAGPIE_API_KEY: "test-key",
    };

    const { swarmId } = await startMagpieSwarm(
      {
        title: "Manual Re-Merge Recovery Test",
        workspaceRoot: repoDir,
        model: "codex/gpt-6.2-astra",
        endpoint: "chat",
        allowWrite: true,
        isolatedWorktree: true,
        autoMergeWorktrees: false,
        inheritWorkspaceRules: false,
        background: false,
        workers: [{ name: "author", task: "Create merged-note.txt v1", allowWrite: true, isolatedWorktree: true }],
      },
      env,
    );

    const firstMerge = await mergeMagpieSwarmWorktrees(swarmId, env);
    assert.equal(firstMerge.mergeResult.ok, true);
    assert.deepEqual(firstMerge.snapshot.mergedWorktreeWorkers, ["author"]);
    assert.equal(firstMerge.snapshot.worktreeMergeSummary?.ok, true);
    assert.equal(await fsp.readFile(path.join(repoDir, "merged-note.txt"), "utf8"), "v1\n");
    assert.equal(await fsp.readFile(path.join(repoDir, "README.md"), "utf8"), "# recovery test\nv1\n");

    await fsp.writeFile(path.join(repoDir, "unrelated.txt"), "keep out\n", "utf8");

    await postToMagpieSwarm(
      swarmId,
      { from: "coordinator", to: ["@author"], text: "Read merged-note.txt and update it to v2." },
      env,
    );

    const unmergedReopened = await waitForCondition(
      async () => {
        const snap = await getMagpieSwarmSnapshot(swarmId, env);
        return snap?.status === "completed" && !getActiveSwarmIds().includes(swarmId) && modelCallCount >= 5
          ? snap
          : null;
      },
      10_000,
      "reopened manual-merge turn completion",
    );

    assert.match(readFileToolOutput || "", /v1/);
    assert.equal(unmergedReopened.workers[0].worktreeMerged, false);
    assert.deepEqual(
      unmergedReopened.mergedWorktreeWorkers,
      [],
      "Unmerged reopened author must not remain in mergedWorktreeWorkers",
    );
    assert.equal(
      unmergedReopened.worktreeMergeSummary,
      null,
      "Stale worktreeMergeSummary must remain cleared when worktreeMerged=false",
    );
    assert.ok(unmergedReopened.workers[0].worktreePath && fs.existsSync(unmergedReopened.workers[0].worktreePath));
    assert.equal(fs.existsSync(path.join(unmergedReopened.workers[0].worktreePath, "unrelated.txt")), false);

    // 1. Concurrent external edit in main repo must trigger dirty-main conflict
    await fsp.writeFile(path.join(repoDir, "merged-note.txt"), "human concurrent edit\n", "utf8");
    const blockedEditMerge = await mergeMagpieSwarmWorktrees(swarmId, env);
    assert.equal(blockedEditMerge.mergeResult.ok, false);
    assert.deepEqual(
      blockedEditMerge.mergeResult.conflicts.map((c) => ({ file: c.file, reason: c.reason })),
      [{ file: "merged-note.txt", reason: "dirty-main" }],
    );
    assert.equal(await fsp.readFile(path.join(repoDir, "merged-note.txt"), "utf8"), "human concurrent edit\n");

    // 2. Concurrent removal of the newly-added seeded file produces clean git status for that path,
    //    but must still fail closed with dirty-main and not recreate the deleted file
    await fsp.unlink(path.join(repoDir, "merged-note.txt"));
    assert.equal(runGit(["status", "--porcelain", "--", "merged-note.txt"], repoDir), "");
    const blockedDeleteMerge = await mergeMagpieSwarmWorktrees(swarmId, env);
    assert.equal(blockedDeleteMerge.mergeResult.ok, false);
    assert.deepEqual(
      blockedDeleteMerge.mergeResult.conflicts.map((c) => ({ file: c.file, reason: c.reason })),
      [{ file: "merged-note.txt", reason: "dirty-main" }],
    );
    assert.equal(fs.existsSync(path.join(repoDir, "merged-note.txt")), false);

    // 3. Concurrent restoration of a tracked seeded file to HEAD also produces clean git status for that path,
    //    and must still fail closed with dirty-main instead of overwriting the restored file
    await fsp.writeFile(path.join(repoDir, "merged-note.txt"), "v1\n", "utf8");
    runGit(["checkout", "--", "README.md"], repoDir);
    assert.equal(runGit(["status", "--porcelain", "--", "README.md"], repoDir), "");
    const blockedRestoreMerge = await mergeMagpieSwarmWorktrees(swarmId, env);
    assert.equal(blockedRestoreMerge.mergeResult.ok, false);
    assert.deepEqual(
      blockedRestoreMerge.mergeResult.conflicts.map((c) => ({ file: c.file, reason: c.reason })),
      [{ file: "README.md", reason: "dirty-main" }],
    );
    assert.equal(await fsp.readFile(path.join(repoDir, "README.md"), "utf8"), "# recovery test\n");

    // 4. Once main matches the seeded v1 baseline again, the second merge succeeds cleanly
    await fsp.writeFile(path.join(repoDir, "README.md"), "# recovery test\nv1\n", "utf8");
    const secondMerge = await mergeMagpieSwarmWorktrees(swarmId, env);
    assert.equal(secondMerge.mergeResult.ok, true);
    assert.deepEqual([...secondMerge.mergeResult.filesApplied].sort(), ["README.md", "merged-note.txt"]);
    assert.deepEqual(secondMerge.snapshot.mergedWorktreeWorkers, ["author"]);
    assert.equal(secondMerge.snapshot.worktreeMergeSummary?.ok, true);
    assert.equal(secondMerge.snapshot.workers[0].worktreeMerged, true);
    assert.equal(secondMerge.snapshot.workers[0].worktreePath, null);
    assert.equal(await fsp.readFile(path.join(repoDir, "merged-note.txt"), "utf8"), "v1\nv2\n");
    assert.equal(await fsp.readFile(path.join(repoDir, "README.md"), "utf8"), "# recovery test\nv1\nv2\n");
    assert.equal(await fsp.readFile(path.join(repoDir, "unrelated.txt"), "utf8"), "keep out\n");
  } finally {
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections?.();
    }).catch(() => {});
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("postToMagpieSwarm preserves @all broadcast guard on failed swarms and promotes before dispatch on explicit wakeup", async () => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-failed-broadcast-guard-"));
  const repoDir = path.join(tmpRoot, "repo");
  const dataDir = path.join(tmpRoot, "data");
  await fsp.mkdir(repoDir, { recursive: true });
  await fsp.mkdir(dataDir, { recursive: true });
  await fsp.writeFile(path.join(repoDir, "README.md"), "# broadcast guard test\n", "utf8");

  let okWorkerCalls = 0;
  let swarmIdRef = null;
  let envRef = null;
  let statusAtWakeupRequest = null;
  let ownerPidAtWakeupRequest = null;
  let activeAtWakeupRequest = false;
  const wakeupRequestStarted = createDeferred();
  const releaseWakeupResponse = createDeferred();

  const server = http.createServer((req, res) => {
    if (req.url?.includes("/v1/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            {
              id: "codex/gpt-6.2-astra",
              owned_by: "codex",
              display_name: "GPT-6.2 Astra",
              tool_call: true,
            },
          ],
        }),
      );
      return;
    }

    let body = "";
    req.on("data", (chunk) => {
      body += chunk.toString("utf8");
    });
    req.on("end", async () => {
      const parsed = body ? JSON.parse(body) : {};
      const systemText = (parsed.messages || [])
        .filter((m) => m.role === "system")
        .map((m) => String(m.content || ""))
        .join("\n");
      if (systemText.includes("You are worker @bad_worker")) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Simulated worker failure" } }));
        return;
      }

      okWorkerCalls++;
      if (okWorkerCalls === 2 && swarmIdRef && envRef) {
        activeAtWakeupRequest = getActiveSwarmIds().includes(swarmIdRef);
        const liveSnap = await getMagpieSwarmSnapshot(swarmIdRef, envRef);
        statusAtWakeupRequest = liveSnap?.status ?? null;
        ownerPidAtWakeupRequest = liveSnap?.ownerPid ?? null;
        wakeupRequestStarted.resolve();
        await releaseWakeupResponse.promise;
      }

      if (!res.writableEnded) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: "ok_worker done" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }),
        );
      }
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const env = {
      ...process.env,
      PLUGIN_DATA: dataDir,
      MAGPIE_BASE_URL: baseUrl,
      MAGPIE_API_KEY: "test-key",
    };
    envRef = env;

    const { swarmId, snapshot: failedSnap } = await startMagpieSwarm(
      {
        title: "Failed Swarm Broadcast Guard Test",
        workspaceRoot: repoDir,
        model: "codex/gpt-6.2-astra",
        endpoint: "chat",
        inheritWorkspaceRules: false,
        background: false,
        workers: [
          { name: "ok_worker", task: "Complete successfully" },
          { name: "bad_worker", task: "FAIL_THIS_WORKER" },
        ],
      },
      env,
    );
    swarmIdRef = swarmId;

    assert.equal(failedSnap.status, "failed");
    assert.equal(failedSnap.workers.find((w) => w.name === "ok_worker")?.status, "done");
    assert.equal(failedSnap.workers.find((w) => w.name === "bad_worker")?.status, "failed");
    assert.equal(okWorkerCalls, 1);

    // @all on a failed swarm must NOT wake done workers or promote the swarm to running
    const broadcastSnap = await postToMagpieSwarm(
      swarmId,
      { from: "coordinator", to: ["@all"], text: "Broadcast check on failed swarm" },
      env,
    );
    assert.equal(broadcastSnap.status, "failed");
    assert.equal(getActiveSwarmIds().includes(swarmId), false);
    assert.equal(okWorkerCalls, 1);

    // Explicit mention of @ok_worker MUST promote to running before dispatch and wake @ok_worker
    const explicitSnap = await postToMagpieSwarm(
      swarmId,
      { from: "coordinator", to: ["@ok_worker"], text: "Explicit follow-up for ok_worker" },
      env,
    );
    await wakeupRequestStarted.promise;
    assert.equal(explicitSnap.status, "running");
    assert.equal(activeAtWakeupRequest, true);
    assert.equal(statusAtWakeupRequest, "running");
    assert.equal(ownerPidAtWakeupRequest, process.pid);

    releaseWakeupResponse.resolve();
    const settled = await waitForCondition(
      async () => {
        const snap = await getMagpieSwarmSnapshot(swarmId, env);
        return snap?.status === "failed" && !getActiveSwarmIds().includes(swarmId) ? snap : null;
      },
      10_000,
      "failed swarm settlement after explicit ok_worker wakeup",
    );
    assert.equal(settled.status, "failed");
    assert.equal(okWorkerCalls, 2);
  } finally {
    releaseWakeupResponse.resolve();
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections?.();
    }).catch(() => {});
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { MagpieMcpServer } from "./mcp-server.mjs";
import {
  getMagpieSwarmDeltaSnapshot,
  getMagpieSwarmSnapshot,
  mergeMagpieSwarmWorktrees,
  startMagpieSwarm,
  stopMagpieSwarm,
} from "./swarm-engine.mjs";
import { runSwarmUiClonePermissionsRegressionTest, runSwarmUiMergeStateRegressionTest } from "./ui-a11y-test.mjs";
import { createWorkerWorktree, mergeSwarmWorktrees } from "./worktree-manager.mjs";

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

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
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

async function initTempGitRepo(prefix) {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  const repoDir = path.join(tmpRoot, "repo");
  const dataDir = path.join(tmpRoot, "data");
  await fsp.mkdir(repoDir, { recursive: true });
  await fsp.mkdir(dataDir, { recursive: true });

  runGit(["init"], repoDir);
  runGit(["config", "user.email", "test@magpie.local"], repoDir);
  runGit(["config", "user.name", "Magpie Test"], repoDir);
  runGit(["config", "core.autocrlf", "false"], repoDir);
  await fsp.writeFile(path.join(repoDir, "README.md"), "# test\n", "utf8");
  runGit(["add", "."], repoDir);
  runGit(["commit", "-m", "init"], repoDir);

  return { tmpRoot, repoDir, dataDir };
}

async function createMockGateway({ onCompletionRequest, shouldCompleteWorker } = {}) {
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
    if (typeof onCompletionRequest === "function") {
      onCompletionRequest(req);
    }
    if (typeof shouldCompleteWorker === "function") {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        let workerName = "unknown";
        try {
          const parsed = JSON.parse(body);
          const sysContent = String((parsed.messages || []).find((m) => m.role === "system")?.content || "");
          const match = sysContent.match(/You are worker @([^\s,.\n]+)/);
          if (match) workerName = match[1];
        } catch {
          // ignore malformed body
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        if (shouldCompleteWorker(workerName)) {
          res.end(
            JSON.stringify({
              choices: [{ message: { role: "assistant", content: "done" }, finish_reason: "stop" }],
              usage: { prompt_tokens: 10, completion_tokens: 5 },
            }),
          );
          return;
        }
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
      return;
    }
    // Keep completion requests open until aborted by stopMagpieSwarm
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

async function waitForWorktrees(swarmId, env, expectedCount, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snap = await getMagpieSwarmSnapshot(swarmId, env);
    const created = (snap?.workers || []).filter((w) => w.isolatedWorktree && w.worktreePath);
    if (created.length >= expectedCount) {
      return snap;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for ${expectedCount} worktrees to be created for ${swarmId}`);
}

test("live-runtime stop handles partial cleanup failure, persists remaining path, and recovers after process restart", async () => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-live-stop-partial-"));
  const repoDir = path.join(tmpRoot, "repo");
  const dataDir = path.join(tmpRoot, "data");
  await fsp.mkdir(repoDir, { recursive: true });
  await fsp.mkdir(dataDir, { recursive: true });

  const gateway = await createMockGateway();
  let lockedSubDir = null;

  try {
    runGit(["init"], repoDir);
    runGit(["config", "user.email", "test@magpie.local"], repoDir);
    runGit(["config", "user.name", "Magpie Test"], repoDir);
    runGit(["config", "core.autocrlf", "false"], repoDir);
    await fsp.writeFile(path.join(repoDir, "README.md"), "# test\n", "utf8");
    runGit(["add", "."], repoDir);
    runGit(["commit", "-m", "init"], repoDir);

    const env = {
      ...process.env,
      PLUGIN_DATA: dataDir,
      MAGPIE_BASE_URL: gateway.baseUrl,
      MAGPIE_API_KEY: "test-key",
    };

    const { swarmId } = await startMagpieSwarm(
      {
        title: "Live Partial Cleanup Test",
        workspaceRoot: repoDir,
        model: "codex/gpt-6.2-astra",
        allowWrite: true,
        isolatedWorktree: true,
        background: true,
        workers: [
          { name: "worker_ok", task: "Edit file A", isolatedWorktree: true },
          { name: "worker_busy", task: "Edit file B", isolatedWorktree: true },
        ],
      },
      env,
    );

    const runningSnap = await waitForWorktrees(swarmId, env, 2);
    const runningRevision = runningSnap.revision;
    const runningLastSeq = runningSnap.board.at(-1)?.seq || 0;
    const wtOkPath = runningSnap.workers.find((w) => w.name === "worker_ok").worktreePath;
    const wtBusyPath = runningSnap.workers.find((w) => w.name === "worker_busy").worktreePath;
    assert.ok(wtOkPath && fs.existsSync(wtOkPath));
    assert.ok(wtBusyPath && fs.existsSync(wtBusyPath));
    assert.ok(Number.isInteger(runningRevision) && runningRevision >= 1);

    // Lock worker_busy directory so real cleanupSwarmWorktrees fails on it
    const canEnforceChmod = typeof process.getuid === "function" && process.getuid() !== 0;
    if (canEnforceChmod) {
      lockedSubDir = path.join(wtBusyPath, "locked_dir");
      await fsp.mkdir(lockedSubDir, { recursive: true });
      await fsp.writeFile(path.join(lockedSubDir, "in-use.txt"), "busy\n", "utf8");
      await fsp.chmod(lockedSubDir, 0o555);
    }

    // Stop live swarm with cleanupWorktrees=true
    const stoppedLive = await stopMagpieSwarm(
      swarmId,
      env,
      canEnforceChmod
        ? { cleanupWorktrees: true }
        : {
            cleanupWorktrees: true,
            _cleanupWorktrees: async () => {
              await fsp.rm(wtOkPath, { recursive: true, force: true });
              return {
                removed: [path.resolve(wtOkPath)],
                errors: [`Failed to remove worktree ${wtBusyPath}: EBUSY: locked`],
              };
            },
          },
    );

    assert.equal(stoppedLive.status, "stopped");
    assert.ok(
      Number.isInteger(stoppedLive.revision) && stoppedLive.revision > runningRevision,
      `Expected revision to increment on stop (got ${stoppedLive.revision} vs ${runningRevision})`,
    );
    assert.equal(stoppedLive.worktreesCleanedUp, false);
    assert.ok(stoppedLive.worktreeCleanupErrors.length > 0);
    assert.equal(stoppedLive.workers.find((w) => w.name === "worker_ok")?.worktreePath, null);
    assert.equal(stoppedLive.workers.find((w) => w.name === "worker_busy")?.worktreePath, wtBusyPath);
    assert.equal(fs.existsSync(wtOkPath), false);
    assert.equal(fs.existsSync(wtBusyPath), true);

    // Live delta snapshot must expose the updated revision, cleanup failure state, and remaining worktree path
    const liveDelta = getMagpieSwarmDeltaSnapshot(swarmId, runningLastSeq, env);
    assert.ok(liveDelta?.delta, "Expected live delta snapshot after stop");
    assert.equal(liveDelta.revision, stoppedLive.revision);
    assert.equal(liveDelta.delta.revision, stoppedLive.revision);
    assert.equal(liveDelta.delta.status, "stopped");
    assert.equal(liveDelta.delta.worktreesCleanedUp, false);
    assert.ok(liveDelta.delta.worktreeCleanupErrors.length > 0);
    assert.equal(liveDelta.delta.workers.find((w) => w.name === "worker_ok")?.worktreePath, null);
    assert.equal(liveDelta.delta.workers.find((w) => w.name === "worker_busy")?.worktreePath, wtBusyPath);

    // Unlock the directory before simulating a full process restart
    if (lockedSubDir) {
      await fsp.chmod(lockedSubDir, 0o755);
      lockedSubDir = null;
    }

    // Spawn a fresh Node process (empty activeSwarms) to verify post-restart disk recovery and incremental polling
    const childScript = `
      import { pathToFileURL } from "node:url";
      const mod = await import(pathToFileURL(${JSON.stringify(SWARM_ENGINE_PATH)}).href);
      const mcp = await import(pathToFileURL(${JSON.stringify(MCP_SERVER_PATH)}).href);
      const server = new mcp.MagpieMcpServer();
      const before = await mod.getMagpieSwarmSnapshot(${JSON.stringify(swarmId)}, process.env);
      const beforeSeq = before.board?.at(-1)?.seq || 0;
      const pollBeforeRetry = await server.handleToolCall("magpie_ui_get_swarm", {
        swarmId: ${JSON.stringify(swarmId)},
        sinceRevision: before.revision,
        sinceSeq: beforeSeq
      });
      const after = await mod.stopMagpieSwarm(${JSON.stringify(swarmId)}, process.env, { cleanupWorktrees: true });
      const pollAfterRetry = await server.handleToolCall("magpie_ui_get_swarm", {
        swarmId: ${JSON.stringify(swarmId)},
        sinceRevision: before.revision,
        sinceSeq: beforeSeq
      });
      process.stdout.write(JSON.stringify({ before, after, pollBeforeRetry, pollAfterRetry }));
    `;
    const childOut = execFileSync(process.execPath, ["--input-type=module", "-e", childScript], {
      env,
      encoding: "utf8",
    });
    const { before, after, pollBeforeRetry, pollAfterRetry } = JSON.parse(childOut);

    // Before retry (immediately after restart), failed path, error, and revision are intact
    assert.equal(before.revision, stoppedLive.revision);
    assert.equal(before.worktreesCleanedUp, false);
    assert.ok(before.worktreeCleanupErrors.length > 0);
    assert.equal(before.workers.find((w) => w.name === "worker_ok")?.worktreePath, null);
    assert.equal(before.workers.find((w) => w.name === "worker_busy")?.worktreePath, wtBusyPath);
    assert.equal(pollBeforeRetry.structuredContent?.unchanged, true);
    assert.equal(pollBeforeRetry.structuredContent?.revision, before.revision);

    // After retry in the fresh process, revision increments, remaining worktree is removed, and incremental poll sees recovery
    assert.ok(
      Number.isInteger(after.revision) && after.revision > before.revision,
      `Expected post-restart retry revision to increment (got ${after.revision} vs ${before.revision})`,
    );
    assert.equal(after.worktreesCleanedUp, true);
    assert.deepEqual(after.worktreeCleanupErrors, []);
    assert.equal(after.workers.find((w) => w.name === "worker_busy")?.worktreePath, null);
    assert.equal(fs.existsSync(wtBusyPath), false);

    assert.notEqual(pollAfterRetry.structuredContent?.unchanged, true);
    assert.equal(pollAfterRetry.structuredContent?.swarm?.revision, after.revision);
    assert.equal(pollAfterRetry.structuredContent?.swarm?.worktreesCleanedUp, true);
    assert.deepEqual(pollAfterRetry.structuredContent?.swarm?.worktreeCleanupErrors, []);
    assert.equal(
      pollAfterRetry.structuredContent?.swarm?.workers?.find((w) => w.name === "worker_busy")?.worktreePath,
      null,
    );
  } finally {
    if (lockedSubDir) {
      await fsp.chmod(lockedSubDir, 0o755).catch(() => {});
    }
    await gateway.close().catch(() => {});
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("live-runtime stop does not swallow cleanupSwarmWorktrees thrown exceptions", async () => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-live-stop-throw-"));
  const repoDir = path.join(tmpRoot, "repo");
  const dataDir = path.join(tmpRoot, "data");
  await fsp.mkdir(repoDir, { recursive: true });
  await fsp.mkdir(dataDir, { recursive: true });

  const gateway = await createMockGateway();

  try {
    runGit(["init"], repoDir);
    runGit(["config", "user.email", "test@magpie.local"], repoDir);
    runGit(["config", "user.name", "Magpie Test"], repoDir);
    runGit(["config", "core.autocrlf", "false"], repoDir);
    await fsp.writeFile(path.join(repoDir, "README.md"), "# test\n", "utf8");
    runGit(["add", "."], repoDir);
    runGit(["commit", "-m", "init"], repoDir);

    const env = {
      ...process.env,
      PLUGIN_DATA: dataDir,
      MAGPIE_BASE_URL: gateway.baseUrl,
      MAGPIE_API_KEY: "test-key",
    };

    const { swarmId } = await startMagpieSwarm(
      {
        title: "Live Throw Cleanup Test",
        workspaceRoot: repoDir,
        model: "codex/gpt-6.2-astra",
        allowWrite: true,
        isolatedWorktree: true,
        background: true,
        workers: [{ name: "worker_a", task: "Edit file A", isolatedWorktree: true }],
      },
      env,
    );

    const runningSnap = await waitForWorktrees(swarmId, env, 1);
    const runningRevision = runningSnap.revision;
    const runningLastSeq = runningSnap.board.at(-1)?.seq || 0;
    const wtPath = runningSnap.workers[0].worktreePath;
    assert.ok(wtPath && fs.existsSync(wtPath));

    const stopped = await stopMagpieSwarm(swarmId, env, {
      cleanupWorktrees: true,
      _cleanupWorktrees: async () => {
        throw new Error("EPERM: simulated worktree lock");
      },
    });

    assert.equal(stopped.status, "stopped");
    assert.ok(Number.isInteger(stopped.revision) && stopped.revision > runningRevision);
    assert.equal(stopped.worktreesCleanedUp, false);
    assert.ok(stopped.worktreeCleanupErrors.some((e) => e.includes("EPERM: simulated worktree lock")));
    assert.equal(stopped.workers[0].worktreePath, wtPath);
    assert.equal(fs.existsSync(wtPath), true);

    // Verify incremental delta polling via MagpieMcpServer observes the cleanup failure
    const prevPluginData = process.env.PLUGIN_DATA;
    process.env.PLUGIN_DATA = dataDir;
    try {
      const server = new MagpieMcpServer();
      const pollFailure = await server.handleToolCall("magpie_ui_get_swarm", {
        swarmId,
        sinceRevision: runningRevision,
        sinceSeq: runningLastSeq,
      });
      assert.equal(pollFailure.structuredContent?.delta, true);
      assert.equal(pollFailure.structuredContent?.swarm?.revision, stopped.revision);
      assert.equal(pollFailure.structuredContent?.swarm?.worktreesCleanedUp, false);
      assert.ok(
        pollFailure.structuredContent?.swarm?.worktreeCleanupErrors?.some((e) =>
          e.includes("EPERM: simulated worktree lock"),
        ),
      );
      assert.equal(pollFailure.structuredContent?.swarm?.workers?.[0]?.worktreePath, wtPath);

      // Retry on the live runtime recovers cleanly and increments revision again
      const stoppedLastSeq = stopped.board.at(-1)?.seq || 0;
      const recovered = await stopMagpieSwarm(swarmId, env, { cleanupWorktrees: true });
      assert.ok(Number.isInteger(recovered.revision) && recovered.revision > stopped.revision);
      assert.equal(recovered.worktreesCleanedUp, true);
      assert.deepEqual(recovered.worktreeCleanupErrors, []);
      assert.equal(recovered.workers[0].worktreePath, null);
      assert.equal(fs.existsSync(wtPath), false);

      // Incremental delta polling sees the recovery state
      const pollRecovered = await server.handleToolCall("magpie_ui_get_swarm", {
        swarmId,
        sinceRevision: stopped.revision,
        sinceSeq: stoppedLastSeq,
      });
      assert.equal(pollRecovered.structuredContent?.delta, true);
      assert.equal(pollRecovered.structuredContent?.swarm?.revision, recovered.revision);
      assert.equal(pollRecovered.structuredContent?.swarm?.worktreesCleanedUp, true);
      assert.deepEqual(pollRecovered.structuredContent?.swarm?.worktreeCleanupErrors, []);
      assert.equal(pollRecovered.structuredContent?.swarm?.workers?.[0]?.worktreePath, null);
    } finally {
      if (prevPluginData === undefined) delete process.env.PLUGIN_DATA;
      else process.env.PLUGIN_DATA = prevPluginData;
    }
  } finally {
    await gateway.close().catch(() => {});
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("swarm snapshots and delta snapshots persist explicit per-worker allowWrite and allowShell permissions", async () => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-perm-snap-"));
  const repoDir = path.join(tmpRoot, "repo");
  const dataDir = path.join(tmpRoot, "data");
  await fsp.mkdir(repoDir, { recursive: true });
  await fsp.mkdir(dataDir, { recursive: true });

  const gateway = await createMockGateway();

  try {
    await fsp.writeFile(path.join(repoDir, "README.md"), "# perm test\n", "utf8");
    const env = {
      ...process.env,
      MAGPIE_BASE_URL: gateway.baseUrl,
      MAGPIE_DEFAULT_MODEL: "codex/gpt-6.2-astra",
      PLUGIN_DATA: dataDir,
    };

    const { swarmId, snapshot } = await startMagpieSwarm(
      {
        title: "Mixed Permission Snapshot Test",
        workspaceRoot: repoDir,
        allowWrite: false,
        allowShell: false,
        background: true,
        workers: [
          { name: "researcher", role: "researcher", task: "Read-only analysis", allowWrite: false, allowShell: false },
          { name: "author", role: "author", task: "Write code", allowWrite: true, allowShell: false },
          { name: "verifier", role: "verifier", task: "Run tests", allowWrite: false, allowShell: true },
        ],
      },
      env,
    );

    const byName = (workers) =>
      Object.fromEntries(workers.map((w) => [w.name, { allowWrite: w.allowWrite, allowShell: w.allowShell }]));

    const expectedPerms = {
      researcher: { allowWrite: false, allowShell: false },
      author: { allowWrite: true, allowShell: false },
      verifier: { allowWrite: false, allowShell: true },
    };

    assert.deepEqual(byName(snapshot.workers), expectedPerms);

    const deltaPayload = getMagpieSwarmDeltaSnapshot(swarmId, 0, env);
    assert.ok(deltaPayload?.delta);
    assert.deepEqual(byName(deltaPayload.delta.workers), expectedPerms);

    const stopped = await stopMagpieSwarm(swarmId, env, { cleanupWorktrees: false });
    assert.deepEqual(byName(stopped.workers), expectedPerms);

    const diskPath = path.join(dataDir, "swarms", `${swarmId}.json`);
    const diskSnap = JSON.parse(await fsp.readFile(diskPath, "utf8"));
    assert.deepEqual(byName(diskSnap.workers), expectedPerms);
  } finally {
    await gateway.close().catch(() => {});
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("UI clone swarm preserves explicit permissions and never escalates on read-only, mixed, legacy, or verifyResult snapshots", async () => {
  await runSwarmUiClonePermissionsRegressionTest();
});

test("immediate stop during worktree creation drains worker and leaves zero worktrees or magpie-swarm/* branches", async () => {
  const { tmpRoot, repoDir, dataDir } = await initTempGitRepo("magpie-stop-immediate-");
  const gateway = await createMockGateway();

  try {
    const env = {
      ...process.env,
      PLUGIN_DATA: dataDir,
      MAGPIE_BASE_URL: gateway.baseUrl,
      MAGPIE_API_KEY: "test-key",
    };

    const { swarmId } = await startMagpieSwarm(
      {
        title: "Immediate Stop Worktree Race Test",
        workspaceRoot: repoDir,
        model: "codex/gpt-6.2-astra",
        allowWrite: true,
        isolatedWorktree: true,
        background: true,
        workers: [{ name: "worker-a", task: "Edit file A", isolatedWorktree: true }],
      },
      env,
    );

    const stopped = await stopMagpieSwarm(swarmId, env, { cleanupWorktrees: true });

    assert.equal(stopped.status, "stopped");
    assert.equal(stopped.worktreesCleanedUp, true);
    assert.deepEqual(stopped.worktreeCleanupErrors, []);
    assert.equal(stopped.workers[0].worktreePath, null);
    assert.equal(stopped.workers[0].status, "stopped");

    const swarmWorktreeParent = path.join(dataDir, "worktrees", swarmId);
    assert.equal(fs.existsSync(swarmWorktreeParent), false);
    assert.deepEqual(listSwarmBranches(repoDir), []);
    assert.equal(listWorktreePaths(repoDir).length, 1);

    const diskSnap = JSON.parse(await fsp.readFile(path.join(dataDir, "swarms", `${swarmId}.json`), "utf8"));
    assert.equal(diskSnap.status, "stopped");
    assert.equal(diskSnap.worktreesCleanedUp, true);
    assert.deepEqual(diskSnap.worktreeCleanupErrors, []);
    assert.equal(diskSnap.workers[0].worktreePath, null);
  } finally {
    await gateway.close().catch(() => {});
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("immediate stop with cleanupWorktrees=false preserves worktree and branch, and subsequent cleanup removes them", async () => {
  const { tmpRoot, repoDir, dataDir } = await initTempGitRepo("magpie-stop-preserve-");
  const gateway = await createMockGateway();

  try {
    const env = {
      ...process.env,
      PLUGIN_DATA: dataDir,
      MAGPIE_BASE_URL: gateway.baseUrl,
      MAGPIE_API_KEY: "test-key",
    };

    const { swarmId } = await startMagpieSwarm(
      {
        title: "Immediate Safe Stop Test",
        workspaceRoot: repoDir,
        model: "codex/gpt-6.2-astra",
        allowWrite: true,
        isolatedWorktree: true,
        background: true,
        workers: [{ name: "worker-preserve", task: "Edit file A", isolatedWorktree: true }],
      },
      env,
    );

    const stopped = await stopMagpieSwarm(swarmId, env, { cleanupWorktrees: false });

    assert.equal(stopped.status, "stopped");
    assert.equal(stopped.worktreesCleanedUp, false);
    assert.deepEqual(stopped.worktreeCleanupErrors, []);
    const wtPath = stopped.workers[0].worktreePath;
    assert.ok(wtPath && fs.existsSync(wtPath), `Expected preserved worktree at ${wtPath}`);
    assert.equal(listSwarmBranches(repoDir).length, 1);

    const diskSnap = JSON.parse(await fsp.readFile(path.join(dataDir, "swarms", `${swarmId}.json`), "utf8"));
    assert.equal(diskSnap.worktreesCleanedUp, false);
    assert.equal(diskSnap.workers[0].worktreePath, wtPath);

    // Follow-up cleanup removes the preserved worktree and branch cleanly
    const cleaned = await stopMagpieSwarm(swarmId, env, { cleanupWorktrees: true });
    assert.equal(cleaned.worktreesCleanedUp, true);
    assert.deepEqual(cleaned.worktreeCleanupErrors, []);
    assert.equal(cleaned.workers[0].worktreePath, null);
    assert.equal(fs.existsSync(wtPath), false);
    assert.deepEqual(listSwarmBranches(repoDir), []);
    assert.equal(listWorktreePaths(repoDir).length, 1);
  } finally {
    await gateway.close().catch(() => {});
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("mid-turn stop aborts in-flight worker turn, drains cleanly, and removes worktree and branch", async () => {
  const { tmpRoot, repoDir, dataDir } = await initTempGitRepo("magpie-stop-midturn-");
  const completionStarted = createDeferred();
  const gateway = await createMockGateway({
    onCompletionRequest: () => completionStarted.resolve(),
  });

  try {
    const env = {
      ...process.env,
      PLUGIN_DATA: dataDir,
      MAGPIE_BASE_URL: gateway.baseUrl,
      MAGPIE_API_KEY: "test-key",
    };

    const { swarmId } = await startMagpieSwarm(
      {
        title: "Mid-Turn Stop Test",
        workspaceRoot: repoDir,
        model: "codex/gpt-6.2-astra",
        allowWrite: true,
        isolatedWorktree: true,
        background: true,
        workers: [{ name: "worker-mid", task: "Edit file A", isolatedWorktree: true }],
      },
      env,
    );

    await completionStarted.promise;
    const runningSnap = await getMagpieSwarmSnapshot(swarmId, env);
    const wtPath = runningSnap.workers[0].worktreePath;
    assert.ok(wtPath && fs.existsSync(wtPath));

    const stopped = await stopMagpieSwarm(swarmId, env, { cleanupWorktrees: true });

    assert.equal(stopped.status, "stopped");
    assert.equal(stopped.worktreesCleanedUp, true);
    assert.deepEqual(stopped.worktreeCleanupErrors, []);
    assert.equal(stopped.workers[0].worktreePath, null);
    assert.equal(fs.existsSync(wtPath), false);
    assert.deepEqual(listSwarmBranches(repoDir), []);
    assert.equal(listWorktreePaths(repoDir).length, 1);
  } finally {
    await gateway.close().catch(() => {});
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("drain timeout returns worktreesCleanedUp=false with descriptive error and late worker cleans up its own worktree on exit", async () => {
  const { tmpRoot, repoDir, dataDir } = await initTempGitRepo("magpie-stop-drain-timeout-");
  const fastCompletionStarted = createDeferred();
  const slowWorktreeCreated = createDeferred();
  const releaseSlowWorktree = createDeferred();
  let slowWorktreePath = null;
  let fastWorktreePath = null;

  const gateway = await createMockGateway({
    onCompletionRequest: () => fastCompletionStarted.resolve(),
  });

  try {
    const env = {
      ...process.env,
      PLUGIN_DATA: dataDir,
      MAGPIE_BASE_URL: gateway.baseUrl,
      MAGPIE_API_KEY: "test-key",
    };

    const { swarmId } = await startMagpieSwarm(
      {
        title: "Drain Timeout Recovery Test",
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

    await Promise.all([fastCompletionStarted.promise, slowWorktreeCreated.promise]);
    assert.ok(fastWorktreePath && fs.existsSync(fastWorktreePath));
    assert.ok(slowWorktreePath && fs.existsSync(slowWorktreePath));

    const stopped = await stopMagpieSwarm(swarmId, env, {
      cleanupWorktrees: true,
      drainTimeoutMs: 250,
    });

    assert.equal(stopped.status, "stopped");
    assert.equal(stopped.worktreesCleanedUp, false);
    assert.ok(
      stopped.worktreeCleanupErrors.some((e) => e.includes("@worker_slow") && e.includes("drain timeout")),
      `Expected descriptive drain timeout error, got: ${JSON.stringify(stopped.worktreeCleanupErrors)}`,
    );
    // Idle worker_fast worktree was cleaned up, while active worker_slow was not raced
    assert.equal(stopped.workers.find((w) => w.name === "worker_fast")?.worktreePath, null);
    assert.equal(fs.existsSync(fastWorktreePath), false);
    assert.equal(fs.existsSync(slowWorktreePath), true);

    // Unblock worker_slow and verify it cleans up its own worktree and branch upon exit
    releaseSlowWorktree.resolve();

    const recovered = await waitForCondition(
      async () => {
        const snap = await getMagpieSwarmSnapshot(swarmId, env);
        return snap && snap.worktreesCleanedUp === true ? snap : null;
      },
      10_000,
      "late worker self-cleanup",
    );

    assert.equal(recovered.worktreesCleanedUp, true);
    assert.deepEqual(recovered.worktreeCleanupErrors, []);
    assert.equal(recovered.workers.find((w) => w.name === "worker_slow")?.worktreePath, null);
    assert.equal(fs.existsSync(slowWorktreePath), false);
    assert.equal(fs.existsSync(path.join(dataDir, "worktrees", swarmId)), false);
    assert.deepEqual(listSwarmBranches(repoDir), []);
    assert.equal(listWorktreePaths(repoDir).length, 1);

    // Verify persisted disk snapshot reflects full recovery
    const diskSnap = await waitForCondition(
      async () => {
        const raw = await fsp.readFile(path.join(dataDir, "swarms", `${swarmId}.json`), "utf8");
        const parsed = JSON.parse(raw);
        return parsed.worktreesCleanedUp === true ? parsed : null;
      },
      10_000,
      "persisted recovery snapshot",
    );
    assert.deepEqual(diskSnap.worktreeCleanupErrors, []);
    assert.equal(diskSnap.workers.find((w) => w.name === "worker_slow")?.worktreePath, null);
  } finally {
    releaseSlowWorktree.resolve();
    await gateway.close().catch(() => {});
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("persisted checkpoints include branch and baseCommit and post-restart mergeMagpieSwarmWorktrees applies committed edits", async () => {
  const { tmpRoot, repoDir, dataDir } = await initTempGitRepo("magpie-checkpoint-basecommit-");
  const gateway = await createMockGateway({
    shouldCompleteWorker: (workerName) => workerName !== "interrupted",
  });

  try {
    const baseHead = runGit(["rev-parse", "HEAD"], repoDir).trim();

    const env = {
      ...process.env,
      PLUGIN_DATA: dataDir,
      MAGPIE_BASE_URL: gateway.baseUrl,
      MAGPIE_API_KEY: "test-key",
    };

    const { swarmId } = await startMagpieSwarm(
      {
        title: "Checkpoint BaseCommit Persistence Test",
        workspaceRoot: repoDir,
        model: "codex/gpt-6.2-astra",
        allowWrite: true,
        isolatedWorktree: true,
        background: true,
        workers: [
          { name: "author", role: "author", task: "Commit feature", isolatedWorktree: true, allowWrite: true },
          { name: "interrupted", role: "author", task: "In-progress work", isolatedWorktree: true, allowWrite: true },
          { name: "reader", role: "researcher", task: "Read only", isolatedWorktree: false, allowWrite: false },
        ],
      },
      env,
    );

    const runningSnap = await waitForCondition(
      async () => {
        const snap = await getMagpieSwarmSnapshot(swarmId, env);
        const author = snap?.workers?.find((w) => w.name === "author");
        const interrupted = snap?.workers?.find((w) => w.name === "interrupted");
        const reader = snap?.workers?.find((w) => w.name === "reader");
        if (
          author?.status === "done" &&
          reader?.status === "done" &&
          author?.worktreePath &&
          interrupted?.worktreePath &&
          interrupted?.status === "working"
        ) {
          return snap;
        }
        return null;
      },
      10_000,
      "author/reader completion and interrupted worktree creation",
    );

    const runningAuthor = runningSnap.workers.find((w) => w.name === "author");
    const runningInterrupted = runningSnap.workers.find((w) => w.name === "interrupted");
    const runningReader = runningSnap.workers.find((w) => w.name === "reader");
    assert.ok(runningAuthor?.worktreePath && fs.existsSync(runningAuthor.worktreePath));
    assert.match(String(runningAuthor.branch || ""), /^magpie-swarm\//);
    assert.equal(runningAuthor.baseCommit, baseHead);
    assert.ok(runningInterrupted?.worktreePath && fs.existsSync(runningInterrupted.worktreePath));
    assert.match(String(runningInterrupted.branch || ""), /^magpie-swarm\//);
    assert.equal(runningInterrupted.baseCommit, baseHead);
    assert.equal(runningReader?.branch, null);
    assert.equal(runningReader?.baseCommit, null);

    const deltaPayload = getMagpieSwarmDeltaSnapshot(swarmId, 0, env);
    const deltaAuthor = deltaPayload?.delta?.workers?.find((w) => w.name === "author");
    const deltaInterrupted = deltaPayload?.delta?.workers?.find((w) => w.name === "interrupted");
    const deltaReader = deltaPayload?.delta?.workers?.find((w) => w.name === "reader");
    assert.equal(deltaAuthor?.branch, runningAuthor.branch);
    assert.equal(deltaAuthor?.baseCommit, baseHead);
    assert.equal(deltaInterrupted?.branch, runningInterrupted.branch);
    assert.equal(deltaInterrupted?.baseCommit, baseHead);
    assert.equal(deltaReader?.branch, null);
    assert.equal(deltaReader?.baseCommit, null);

    await stopMagpieSwarm(swarmId, env, { cleanupWorktrees: false });

    const diskPath = path.join(dataDir, "swarms", `${swarmId}.json`);
    const diskSnap = JSON.parse(await fsp.readFile(diskPath, "utf8"));
    const diskAuthor = diskSnap.workers.find((w) => w.name === "author");
    const diskInterrupted = diskSnap.workers.find((w) => w.name === "interrupted");
    const diskReader = diskSnap.workers.find((w) => w.name === "reader");
    assert.equal(diskAuthor?.status, "done");
    assert.equal(diskAuthor?.branch, runningAuthor.branch);
    assert.equal(diskAuthor?.baseCommit, baseHead);
    assert.equal(diskInterrupted?.status, "stopped");
    assert.equal(diskInterrupted?.branch, runningInterrupted.branch);
    assert.equal(diskInterrupted?.baseCommit, baseHead);
    assert.equal(diskReader?.branch, null);
    assert.equal(diskReader?.baseCommit, null);

    // Commit a file inside the completed worker's isolated worktree so git status --porcelain is clean
    const wtPath = runningAuthor.worktreePath;
    await fsp.writeFile(path.join(wtPath, "feature.txt"), "committed from isolated worktree\n", "utf8");
    runGit(["add", "feature.txt"], wtPath);
    runGit(["commit", "-m", "add feature"], wtPath);
    assert.equal(runGit(["status", "--porcelain"], wtPath).trim(), "");

    // Also commit a file inside the stopped worker's worktree to verify stopped workers are skipped
    const stoppedWtPath = runningInterrupted.worktreePath;
    await fsp.writeFile(path.join(stoppedWtPath, "stopped-partial.txt"), "unfinished work\n", "utf8");
    runGit(["add", "stopped-partial.txt"], stoppedWtPath);
    runGit(["commit", "-m", "add unfinished work"], stoppedWtPath);

    // Merge from a fresh Node process (empty activeSwarms) using the persisted disk checkpoint
    const childScript = `
      import { pathToFileURL } from "node:url";
      const mod = await import(pathToFileURL(${JSON.stringify(SWARM_ENGINE_PATH)}).href);
      const res = await mod.mergeMagpieSwarmWorktrees(${JSON.stringify(swarmId)}, process.env);
      process.stdout.write(JSON.stringify(res));
    `;
    const childOut = execFileSync(process.execPath, ["--input-type=module", "-e", childScript], {
      env,
      encoding: "utf8",
    });
    const { mergeResult } = JSON.parse(childOut);

    assert.equal(mergeResult.ok, true);
    assert.deepEqual(mergeResult.mergedWorkers, ["author"]);
    assert.deepEqual(mergeResult.conflicts, []);
    assert.deepEqual(mergeResult.filesApplied, ["feature.txt"]);
    assert.equal(mergeResult.skippedWorkers.length, 1);
    assert.equal(mergeResult.skippedWorkers[0].name, "interrupted");
    assert.equal(mergeResult.skippedWorkers[0].status, "stopped");
    assert.equal(await fsp.readFile(path.join(repoDir, "feature.txt"), "utf8"), "committed from isolated worktree\n");
    assert.equal(fs.existsSync(path.join(repoDir, "stopped-partial.txt")), false);
    assert.equal(fs.existsSync(wtPath), false);
    assert.equal(fs.existsSync(stoppedWtPath), true);
  } finally {
    await gateway.close().catch(() => {});
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("legacy disk checkpoints without baseCommit still merge committed edits via git merge-base fallback", async () => {
  const { tmpRoot, repoDir, dataDir } = await initTempGitRepo("magpie-legacy-checkpoint-merge-");
  const gateway = await createMockGateway({
    shouldCompleteWorker: () => true,
  });

  try {
    const env = {
      ...process.env,
      PLUGIN_DATA: dataDir,
      MAGPIE_BASE_URL: gateway.baseUrl,
      MAGPIE_API_KEY: "test-key",
    };

    const { swarmId, snapshot: finalSnap } = await startMagpieSwarm(
      {
        title: "Legacy Checkpoint Merge-Base Fallback Test",
        workspaceRoot: repoDir,
        model: "codex/gpt-6.2-astra",
        allowWrite: true,
        isolatedWorktree: true,
        background: false,
        workers: [{ name: "author", role: "author", task: "Commit legacy feature", isolatedWorktree: true }],
      },
      env,
    );

    const author = finalSnap.workers.find((w) => w.name === "author");
    assert.equal(author?.status, "done");
    const wtPath = author.worktreePath;
    assert.ok(wtPath && fs.existsSync(wtPath));

    // Commit work in the isolated worktree and also advance main repo HEAD
    await fsp.writeFile(path.join(wtPath, "legacy-feature.txt"), "legacy committed content\n", "utf8");
    runGit(["add", "legacy-feature.txt"], wtPath);
    runGit(["commit", "-m", "add legacy feature"], wtPath);

    await fsp.writeFile(path.join(repoDir, "main-advance.txt"), "main branch commit\n", "utf8");
    runGit(["add", "main-advance.txt"], repoDir);
    runGit(["commit", "-m", "advance main"], repoDir);

    // Simulate a legacy checkpoint written before branch/baseCommit were persisted
    const diskPath = path.join(dataDir, "swarms", `${swarmId}.json`);
    const legacySnap = JSON.parse(await fsp.readFile(diskPath, "utf8"));
    for (const w of legacySnap.workers) {
      delete w.baseCommit;
      delete w.branch;
    }
    await fsp.writeFile(diskPath, JSON.stringify(legacySnap, null, 2), "utf8");

    // Merge from a fresh Node process (empty activeSwarms)
    const childScript = `
      import { pathToFileURL } from "node:url";
      const mod = await import(pathToFileURL(${JSON.stringify(SWARM_ENGINE_PATH)}).href);
      const res = await mod.mergeMagpieSwarmWorktrees(${JSON.stringify(swarmId)}, process.env);
      process.stdout.write(JSON.stringify(res));
    `;
    const childOut = execFileSync(process.execPath, ["--input-type=module", "-e", childScript], {
      env,
      encoding: "utf8",
    });
    const { mergeResult } = JSON.parse(childOut);

    assert.equal(mergeResult.ok, true);
    assert.deepEqual(mergeResult.mergedWorkers, ["author"]);
    assert.deepEqual(mergeResult.conflicts, []);
    assert.deepEqual(mergeResult.filesApplied, ["legacy-feature.txt"]);
    assert.deepEqual(mergeResult.skippedWorkers, []);
    assert.equal(await fsp.readFile(path.join(repoDir, "legacy-feature.txt"), "utf8"), "legacy committed content\n");
    assert.equal(await fsp.readFile(path.join(repoDir, "main-advance.txt"), "utf8"), "main branch commit\n");
    assert.equal(fs.existsSync(wtPath), false);
  } finally {
    await gateway.close().catch(() => {});
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("mergeSwarmWorktrees fails closed with unresolved-base-commit when git merge-base fails on unrelated history", async () => {
  const { tmpRoot, repoDir, dataDir } = await initTempGitRepo("magpie-orphan-merge-base-");

  try {
    const wt = await createWorkerWorktree({
      swarmId: "swarm-orphan-test",
      workerName: "orphan_worker",
      workspaceRoot: repoDir,
      dataDir,
    });

    // Create an orphan history in the worktree so git merge-base fails
    runGit(["checkout", "--orphan", "orphan-history"], wt.worktreePath);
    runGit(["rm", "-rf", "."], wt.worktreePath);
    await fsp.writeFile(path.join(wt.worktreePath, "orphan-committed.txt"), "orphan\n", "utf8");
    runGit(["add", "orphan-committed.txt"], wt.worktreePath);
    runGit(["commit", "-m", "orphan commit"], wt.worktreePath);

    // Leave an uncommitted file as well; fail-closed merge should not apply partial edits
    await fsp.writeFile(path.join(wt.worktreePath, "uncommitted.txt"), "uncommitted\n", "utf8");

    const mergeResult = await mergeSwarmWorktrees({
      workspaceRoot: repoDir,
      workers: [
        {
          name: "orphan_worker",
          worktreePath: wt.worktreePath,
          branch: "orphan-history",
          baseCommit: null,
        },
      ],
    });

    assert.equal(mergeResult.ok, false);
    assert.deepEqual(mergeResult.mergedWorkers, []);
    assert.deepEqual(mergeResult.filesApplied, []);
    assert.ok(
      mergeResult.conflicts.some((c) => c.reason === "unresolved-base-commit" && c.workers.includes("orphan_worker")),
    );
    assert.equal(fs.existsSync(path.join(repoDir, "uncommitted.txt")), false);
    assert.equal(fs.existsSync(path.join(repoDir, "orphan-committed.txt")), false);
    assert.equal(fs.existsSync(wt.worktreePath), true);
    assert.equal(fs.existsSync(path.join(wt.worktreePath, "orphan-committed.txt")), true);

    // Whitespace-only baseCommit should also fail closed and preserve the worktree
    const whitespaceMergeResult = await mergeSwarmWorktrees({
      workspaceRoot: repoDir,
      workers: [
        {
          name: "orphan_worker",
          worktreePath: wt.worktreePath,
          branch: "orphan-history",
          baseCommit: "   ",
        },
      ],
    });
    assert.equal(whitespaceMergeResult.ok, false);
    assert.deepEqual(whitespaceMergeResult.mergedWorkers, []);
    assert.deepEqual(whitespaceMergeResult.filesApplied, []);
    assert.ok(
      whitespaceMergeResult.conflicts.some(
        (c) => c.reason === "unresolved-base-commit" && c.workers.includes("orphan_worker"),
      ),
    );
    assert.equal(fs.existsSync(wt.worktreePath), true);
    assert.equal(fs.existsSync(path.join(wt.worktreePath, "orphan-committed.txt")), true);
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("mergeMagpieSwarmWorktrees clears worktreePath on cleanly merged workers and stopMagpieSwarm preserves completed/failed status on discard", async () => {
  const { tmpRoot, repoDir, dataDir } = await initTempGitRepo("magpie-terminal-discard-");
  const env = { ...process.env, PLUGIN_DATA: dataDir };

  try {
    // 1. Failed swarm with one done worker and one failed worker: partial merge clears done worker's worktreePath, then discard preserves status "failed"
    const failedSwarmId = "swarm_failed_partial_discard";
    const doneWt = await createWorkerWorktree({
      swarmId: failedSwarmId,
      workerName: "good",
      workspaceRoot: repoDir,
      dataDir,
    });
    const failedWt = await createWorkerWorktree({
      swarmId: failedSwarmId,
      workerName: "crasher",
      workspaceRoot: repoDir,
      dataDir,
    });
    await fsp.writeFile(path.join(doneWt.worktreePath, "good.txt"), "clean-merge\n", "utf8");
    await fsp.writeFile(path.join(failedWt.worktreePath, "crasher.txt"), "partial-work\n", "utf8");

    const failedSnapPath = path.join(dataDir, "swarms", `${failedSwarmId}.json`);
    await fsp.mkdir(path.dirname(failedSnapPath), { recursive: true });
    await fsp.writeFile(
      failedSnapPath,
      JSON.stringify(
        {
          swarmId: failedSwarmId,
          title: "Failed Partial Merge Discard",
          status: "failed",
          workspaceRoot: repoDir,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          revision: 1,
          workers: [
            {
              name: "good",
              role: "author",
              status: "done",
              isolatedWorktree: true,
              worktreePath: doneWt.worktreePath,
              branch: doneWt.branch,
              baseCommit: doneWt.baseCommit,
              phase: 0,
            },
            {
              name: "crasher",
              role: "verifier",
              status: "failed",
              isolatedWorktree: true,
              worktreePath: failedWt.worktreePath,
              branch: failedWt.branch,
              baseCommit: failedWt.baseCommit,
              phase: 1,
            },
          ],
          board: [],
        },
        null,
        2,
      ),
      "utf8",
    );

    const { snapshot: mergedSnap, mergeResult } = await mergeMagpieSwarmWorktrees(failedSwarmId, env, {
      allowPartialFinalize: true,
    });
    assert.equal(mergeResult.ok, true);
    assert.deepEqual(mergeResult.mergedWorkers, ["good"]);
    assert.equal(mergeResult.skippedWorkers.length, 1);
    assert.equal(mergeResult.skippedWorkers[0].name, "crasher");
    assert.equal(mergedSnap.workers.find((w) => w.name === "good")?.worktreePath, null);
    assert.equal(mergedSnap.workers.find((w) => w.name === "crasher")?.worktreePath, failedWt.worktreePath);
    assert.equal(fs.existsSync(doneWt.worktreePath), false);
    assert.equal(fs.existsSync(failedWt.worktreePath), true);

    // Discard leftover skipped worktree on failed swarm: must preserve status === "failed"
    const discardedFailed = await stopMagpieSwarm(failedSwarmId, env, { cleanupWorktrees: true });
    assert.equal(
      discardedFailed.status,
      "failed",
      "Discarding worktrees on a failed swarm must preserve status='failed'",
    );
    assert.equal(discardedFailed.worktreesCleanedUp, true);
    assert.equal(discardedFailed.workers.find((w) => w.name === "crasher")?.worktreePath, null);
    assert.equal(fs.existsSync(failedWt.worktreePath), false);

    // 2. Completed swarm with preserved worktree: discard removes worktree and preserves status === "completed"
    const completedSwarmId = "swarm_completed_discard";
    const completedWt = await createWorkerWorktree({
      swarmId: completedSwarmId,
      workerName: "author",
      workspaceRoot: repoDir,
      dataDir,
    });
    const completedSnapPath = path.join(dataDir, "swarms", `${completedSwarmId}.json`);
    await fsp.writeFile(
      completedSnapPath,
      JSON.stringify(
        {
          swarmId: completedSwarmId,
          title: "Completed Swarm Discard",
          status: "completed",
          workspaceRoot: repoDir,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          revision: 1,
          workers: [
            {
              name: "author",
              role: "author",
              status: "done",
              isolatedWorktree: true,
              worktreePath: completedWt.worktreePath,
              branch: completedWt.branch,
              baseCommit: completedWt.baseCommit,
              phase: 0,
            },
          ],
          board: [],
        },
        null,
        2,
      ),
      "utf8",
    );

    const discardedCompleted = await stopMagpieSwarm(completedSwarmId, env, { cleanupWorktrees: true });
    assert.equal(
      discardedCompleted.status,
      "completed",
      "Discarding worktrees on a completed swarm must preserve status='completed'",
    );
    assert.equal(discardedCompleted.worktreesCleanedUp, true);
    assert.equal(discardedCompleted.workers.find((w) => w.name === "author")?.worktreePath, null);
    assert.equal(fs.existsSync(completedWt.worktreePath), false);
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("UI aligns merge/discard gating, partial-merge telemetry badge/banner, and skipped-merge warning without retry", async () => {
  await runSwarmUiMergeStateRegressionTest();
});

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  getActiveSwarmIds,
  getMagpieSwarmLiveMeta,
  getMagpieSwarmSnapshot,
  mergeMagpieSwarmWorktrees,
  postToMagpieSwarm,
  retryFailedWorkers,
  startMagpieSwarm,
  stopMagpieSwarm,
} from "./swarm-engine.mjs";
import { cleanupSwarmWorktrees, mergeSwarmWorktrees } from "./worktree-manager.mjs";

const TEST_MODEL_ID = "openai/mock-retry-concurrency-model";

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function runGit(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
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
  await fsp.writeFile(path.join(repoDir, "README.md"), "# retry concurrency test\n", "utf8");
  runGit(["add", "."], repoDir);
  runGit(["commit", "-m", "init"], repoDir);

  return { tmpRoot, repoDir, dataDir };
}

function extractWorkerNameFromBody(body) {
  const texts = [];
  if (typeof body?.instructions === "string") texts.push(body.instructions);
  if (Array.isArray(body?.messages)) {
    for (const m of body.messages) {
      if (typeof m?.content === "string") texts.push(m.content);
    }
  }
  if (Array.isArray(body?.input)) {
    for (const item of body.input) {
      if (typeof item?.content === "string") texts.push(item.content);
    }
  }
  const combined = texts.join("\n");
  const match = combined.match(/You are worker @([a-zA-Z0-9._-]+)/);
  return match ? match[1] : "unknown";
}

async function createMockSwarmGateway(onCompletion) {
  const callsByWorker = new Map();

  const server = http.createServer((req, res) => {
    if (req.url?.includes("/v1/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            {
              id: TEST_MODEL_ID,
              owned_by: "openai",
              display_name: "Mock Retry Concurrency Model",
              tool_call: true,
            },
          ],
        }),
      );
      return;
    }

    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", async () => {
      let body = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        body = {};
      }
      const workerName = extractWorkerNameFromBody(body);
      const count = (callsByWorker.get(workerName) || 0) + 1;
      callsByWorker.set(workerName, count);

      try {
        const outcome = await onCompletion({ workerName, callNumber: count, body, req, res });
        if (res.writableEnded) return;
        if (outcome?.statusCode && outcome.statusCode >= 400) {
          res.writeHead(outcome.statusCode, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: outcome.errorMessage || "Simulated failure" } }));
          return;
        }
        const content =
          typeof outcome === "string" ? outcome : outcome?.content || `Completed turn ${count} for @${workerName}.`;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: { role: "assistant", content },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 12, completion_tokens: 6 },
          }),
        );
      } catch (err) {
        if (!res.writableEnded) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: err instanceof Error ? err.message : String(err) } }));
        }
      }
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    callsByWorker,
    getCalls: (name) => callsByWorker.get(name) || 0,
    close: () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections?.();
      }),
  };
}

const TERMINAL_SWARM_STATUSES = new Set(["completed", "failed", "stopped"]);

async function waitForSwarmStatus(swarmId, env, targetStatuses, timeoutMs = 10_000) {
  const allowed = new Set(Array.isArray(targetStatuses) ? targetStatuses : [targetStatuses]);
  const deadline = Date.now() + timeoutMs;
  let lastSnap = null;
  while (Date.now() < deadline) {
    lastSnap = await getMagpieSwarmSnapshot(swarmId, env);
    if (
      lastSnap &&
      allowed.has(lastSnap.status) &&
      (!TERMINAL_SWARM_STATUSES.has(lastSnap.status) || !getActiveSwarmIds().includes(swarmId))
    ) {
      return lastSnap;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(
    `Timed out waiting for swarm ${swarmId} to reach ${Array.from(allowed).join("|")} (last status: ${lastSnap?.status}, active: ${getActiveSwarmIds().includes(swarmId)})`,
  );
}

async function waitForSwarmInactive(swarmId, env, timeoutMs = 10_000) {
  if (!swarmId) return;
  if (getActiveSwarmIds().includes(swarmId)) {
    await stopMagpieSwarm(swarmId, env, { cleanupWorktrees: true }).catch(() => {});
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!getActiveSwarmIds().includes(swarmId)) {
      return;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

/**
 * Creates a failed two-worker DAG (`workerA` -> `workerB`, plus optional `workerDone`)
 * where `workerA` failed on turn 2 and `workerB` failed on turn 1 while holding a stale
 * isolated git worktree on disk.
 */
async function setupFailedDagWithStaleDownstreamWorktree(
  repoDir,
  dataDir,
  { includeDoneWorker = false, doneWorkerIsolatedWorktree = false, onRetryTurn } = {},
) {
  const env = { ...process.env, PLUGIN_DATA: dataDir };
  const gateway = await createMockSwarmGateway(async (ctx) => {
    const { workerName, callNumber } = ctx;
    if (workerName === "workerDone") {
      return `Done ${workerName} #${callNumber}`;
    }
    if (workerName === "workerA") {
      if (callNumber === 1) return "workerA initial output";
      if (callNumber === 2) return { statusCode: 500, errorMessage: "workerA transient wakeup failure" };
      if (typeof onRetryTurn === "function") {
        return await onRetryTurn(ctx);
      }
      return `workerA recovered on turn ${callNumber}`;
    }
    if (workerName === "workerB") {
      if (callNumber === 1) return { statusCode: 500, errorMessage: "workerB initial downstream failure" };
      if (typeof onRetryTurn === "function") {
        return await onRetryTurn(ctx);
      }
      return `workerB recovered on turn ${callNumber}`;
    }
    return `Done ${workerName} #${callNumber}`;
  });

  const workers = [
    ...(includeDoneWorker
      ? [
          {
            name: "workerDone",
            role: "author",
            allowWrite: doneWorkerIsolatedWorktree,
            ...(doneWorkerIsolatedWorktree ? { isolatedWorktree: true } : {}),
            task: "Finish immediately and stay done.",
          },
        ]
      : []),
    { name: "workerA", role: "author", allowWrite: true, isolatedWorktree: true, task: "Produce upstream artifact." },
    {
      name: "workerB",
      role: "verifier",
      dependsOn: ["workerA"],
      allowWrite: true,
      isolatedWorktree: true,
      task: "Verify upstream artifact in isolated worktree.",
    },
  ];

  const { swarmId, snapshot: snap1 } = await startMagpieSwarm(
    {
      title: "Retry Concurrency DAG",
      model: TEST_MODEL_ID,
      endpoint: "chat",
      workspaceRoot: repoDir,
      background: false,
      inheritWorkspaceRules: false,
      configOverrides: { baseUrl: gateway.baseUrl, apiKey: "test-key" },
      workers,
    },
    env,
  );

  // After initial run: workerA succeeded (1 turn), workerB created its worktree and failed (1 turn).
  assert.equal(snap1.status, "failed");
  const workerBAfterRun1 = snap1.workers.find((w) => w.name === "workerB");
  assert.equal(workerBAfterRun1.status, "failed");
  assert.ok(workerBAfterRun1.worktreePath, "Expected workerB to have a stale worktree on disk");

  // Wake workerA so it fails on turn 2; now both workerA and workerB are failed and workerB has a stale worktree.
  await postToMagpieSwarm(swarmId, { from: "coordinator", to: ["@workerA"], text: "Please re-check." }, env);
  const snap2 = await waitForSwarmStatus(swarmId, env, ["failed"]);
  assert.equal(snap2.status, "failed");
  assert.equal(snap2.workers.find((w) => w.name === "workerA").status, "failed");
  assert.equal(snap2.workers.find((w) => w.name === "workerB").status, "failed");
  assert.ok(snap2.workers.find((w) => w.name === "workerB").worktreePath);
  assert.equal(gateway.getCalls("workerA"), 2);
  assert.equal(gateway.getCalls("workerB"), 1);

  return { swarmId, env, gateway, failedSnap: snap2 };
}

test("concurrent retryFailedWorkers reserves ownership synchronously, rejects duplicate retry, and runs workerA 3 total turns", async () => {
  const { tmpRoot, repoDir, dataDir } = await initTempGitRepo("magpie-retry-double-");
  const cleanupEntered = createDeferred();
  const releaseCleanup = createDeferred();
  const workerATurn3Entered = createDeferred();
  const releaseWorkerATurn3 = createDeferred();
  let cleanupCalls = 0;

  const { swarmId, env, gateway } = await setupFailedDagWithStaleDownstreamWorktree(repoDir, dataDir, {
    includeDoneWorker: true,
    onRetryTurn: async ({ workerName, callNumber }) => {
      if (workerName === "workerA" && callNumber === 3) {
        workerATurn3Entered.resolve();
        await releaseWorkerATurn3.promise;
      }
      return `Recovered ${workerName} turn ${callNumber}`;
    },
  });

  try {
    const retry1Promise = retryFailedWorkers(
      swarmId,
      {
        text: "Primary retry",
        _cleanupWorktrees: async (args) => {
          cleanupCalls += 1;
          cleanupEntered.resolve(args);
          await releaseCleanup.promise;
          return cleanupSwarmWorktrees(args);
        },
      },
      env,
    );

    // Synchronously right after starting retry (before any await), canRetryLive must already be false
    const immediateMeta = getMagpieSwarmLiveMeta(swarmId, env);
    assert.equal(immediateMeta?.canRetryLive, false);

    await cleanupEntered.promise;
    assert.equal(cleanupCalls, 1);

    // While first retry is awaiting worktree cleanup, live meta must report canRetryLive: false
    const midMeta = getMagpieSwarmLiveMeta(swarmId, env);
    assert.equal(midMeta?.canRetryLive, false);

    // Second concurrent retry must reject immediately without mutating board or worktrees
    await assert.rejects(
      retryFailedWorkers(swarmId, { text: "Duplicate retry note" }, env),
      /already has a retry in progress/i,
    );
    assert.equal(cleanupCalls, 1, "Rejected duplicate retry must not invoke worktree cleanup");

    // Release cleanup and verify workerA enters turn 3 and is not clobbered to pending
    releaseCleanup.resolve();
    const retry1Snap = await retry1Promise;
    assert.equal(retry1Snap.status, "running");

    await workerATurn3Entered.promise;
    const runningSnap = await getMagpieSwarmSnapshot(swarmId, env);
    assert.equal(runningSnap.workers.find((w) => w.name === "workerA").status, "working");

    releaseWorkerATurn3.resolve();
    const finalSnap = await waitForSwarmStatus(swarmId, env, ["completed", "failed"]);
    assert.equal(finalSnap.status, "completed");
    assert.equal(gateway.getCalls("workerA"), 3, "workerA must run 3 total turns instead of 4");
    assert.equal(gateway.getCalls("workerB"), 2, "workerB must run 1 retry turn after workerA completes");
    assert.equal(gateway.getCalls("workerDone"), 1, "done worker must not be re-run");

    // Board must contain only the winning retry note and a single system retry message
    const dupNotes = finalSnap.board.filter((m) => m.text.includes("Duplicate retry note"));
    assert.equal(dupNotes.length, 0, "Rejected retry must not pollute swarm board");
    const retrySystemMsgs = finalSnap.board.filter(
      (m) => m.from === "system" && m.text.includes("Retrying failed worker(s):"),
    );
    assert.equal(retrySystemMsgs.length, 1, "Only winning retry should emit a system retry board entry");
  } finally {
    releaseCleanup.resolve();
    releaseWorkerATurn3.resolve();
    await waitForSwarmInactive(swarmId, env);
    await gateway.close();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("concurrent retryFailedWorkers with real git worktree cleanup accepts exactly one retry and rejects the second", async () => {
  const { tmpRoot, repoDir, dataDir } = await initTempGitRepo("magpie-retry-double-real-");
  const { swarmId, env, gateway } = await setupFailedDagWithStaleDownstreamWorktree(repoDir, dataDir);

  try {
    const results = await Promise.allSettled([
      retryFailedWorkers(swarmId, { text: "Concurrent A" }, env),
      retryFailedWorkers(swarmId, { text: "Concurrent B" }, env),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    assert.equal(fulfilled.length, 1, "Exactly one concurrent retry must succeed");
    assert.equal(rejected.length, 1, "Exactly one concurrent retry must be rejected");
    assert.match(rejected[0].reason.message, /already has a retry in progress|is in "running" state/i);

    const finalSnap = await waitForSwarmStatus(swarmId, env, ["completed", "failed"]);
    assert.equal(finalSnap.status, "completed");
    assert.equal(gateway.getCalls("workerA"), 3, "workerA must run exactly 3 turns");
    assert.equal(gateway.getCalls("workerB"), 2, "workerB must run exactly 2 turns");
  } finally {
    await waitForSwarmInactive(swarmId, env);
    await gateway.close();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("concurrent retryFailedWorkers vs stopMagpieSwarm (stop completes first) never resurrects stopped swarm", async () => {
  const { tmpRoot, repoDir, dataDir } = await initTempGitRepo("magpie-retry-stop-order-a-");
  const cleanupEntered = createDeferred();
  const releaseCleanup = createDeferred();
  const { swarmId, env, gateway } = await setupFailedDagWithStaleDownstreamWorktree(repoDir, dataDir);

  try {
    const retryPromise = retryFailedWorkers(
      swarmId,
      {
        text: "Retry before stop",
        _cleanupWorktrees: async (args) => {
          cleanupEntered.resolve();
          await releaseCleanup.promise;
          return cleanupSwarmWorktrees(args);
        },
      },
      env,
    );

    await cleanupEntered.promise;

    // Stop completes BEFORE retry's worktree cleanup finishes (even with cleanupWorktrees: true)
    const stopSnap = await stopMagpieSwarm(swarmId, env, { cleanupWorktrees: true });
    assert.equal(stopSnap.status, "stopped");
    assert.ok(!getActiveSwarmIds().includes(swarmId), "Stopped swarm must be evicted from activeSwarms");

    // Now let retry cleanup finish; retry must detect stop state and abort cleanly
    releaseCleanup.resolve();
    await assert.rejects(retryPromise, /Cannot retry stopped swarm/i);

    assert.ok(!getActiveSwarmIds().includes(swarmId), "Stopped swarm must remain absent from activeSwarms");
    const diskSnap = await getMagpieSwarmSnapshot(swarmId, env);
    assert.equal(diskSnap.status, "stopped");
    assert.equal(gateway.getCalls("workerA"), 2, "Zero workerA turns may launch after stop");
    assert.equal(gateway.getCalls("workerB"), 1, "Zero workerB turns may launch after stop");
    assert.equal(
      diskSnap.board.filter((m) => m.text.includes("Retry before stop")).length,
      0,
      "Aborted retry must not append retry board messages",
    );
  } finally {
    releaseCleanup.resolve();
    await waitForSwarmInactive(swarmId, env);
    await gateway.close();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("concurrent retryFailedWorkers vs stopMagpieSwarm (reversed order: retry cleanup finishes before stop finishes) produces identical stopped state", async () => {
  const { tmpRoot, repoDir, dataDir } = await initTempGitRepo("magpie-retry-stop-order-b-");
  const retryCleanupEntered = createDeferred();
  const releaseRetryCleanup = createDeferred();
  const stopCleanupEntered = createDeferred();
  const releaseStopCleanup = createDeferred();
  const { swarmId, env, gateway } = await setupFailedDagWithStaleDownstreamWorktree(repoDir, dataDir);

  try {
    const retryPromise = retryFailedWorkers(
      swarmId,
      {
        text: "Retry raced by stop",
        _cleanupWorktrees: async (args) => {
          retryCleanupEntered.resolve();
          await releaseRetryCleanup.promise;
          return cleanupSwarmWorktrees(args);
        },
      },
      env,
    );

    await retryCleanupEntered.promise;

    // Start stopMagpieSwarm and pause inside its own worktree cleanup
    const stopPromise = stopMagpieSwarm(swarmId, env, {
      cleanupWorktrees: true,
      _cleanupWorktrees: async (args) => {
        stopCleanupEntered.resolve();
        await releaseStopCleanup.promise;
        return cleanupSwarmWorktrees(args);
      },
    });

    await stopCleanupEntered.promise;

    // Reversed completion order: retry cleanup resolves BEFORE stop finishes
    releaseRetryCleanup.resolve();
    await assert.rejects(retryPromise, /Cannot retry stopped swarm/i);

    // Now finish stop
    releaseStopCleanup.resolve();
    const stopSnap = await stopPromise;
    assert.equal(stopSnap.status, "stopped");
    assert.ok(!getActiveSwarmIds().includes(swarmId), "Stopped swarm must be absent from activeSwarms");

    const diskSnap = await getMagpieSwarmSnapshot(swarmId, env);
    assert.equal(diskSnap.status, "stopped");
    assert.equal(gateway.getCalls("workerA"), 2, "Zero workerA turns may launch after stop");
    assert.equal(gateway.getCalls("workerB"), 1, "Zero workerB turns may launch after stop");
  } finally {
    releaseRetryCleanup.resolve();
    releaseStopCleanup.resolve();
    await waitForSwarmInactive(swarmId, env);
    await gateway.close();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("failure inside cleanupSwarmWorktrees releases retry reservation and leaves swarm inspectable and retryable", async () => {
  const { tmpRoot, repoDir, dataDir } = await initTempGitRepo("magpie-retry-cleanup-fail-");
  const { swarmId, env, gateway } = await setupFailedDagWithStaleDownstreamWorktree(repoDir, dataDir);

  try {
    await assert.rejects(
      retryFailedWorkers(
        swarmId,
        {
          text: "Failing cleanup retry",
          _cleanupWorktrees: async () => {
            throw new Error("Simulated worktree cleanup EPERM");
          },
        },
        env,
      ),
      /Simulated worktree cleanup EPERM/,
    );

    // Reservation flag must be cleared and runtime must not leak in activeSwarms
    assert.ok(
      !getActiveSwarmIds().includes(swarmId),
      "Failed retry cleanup must not leak failed swarm in activeSwarms",
    );
    const snapAfterFail = await getMagpieSwarmSnapshot(swarmId, env);
    assert.equal(snapAfterFail.status, "failed");
    assert.equal(snapAfterFail.canRetryLive, true, "Swarm must remain retryable after cleanup failure");
    assert.equal(
      snapAfterFail.workers.find((w) => w.name === "workerB").status,
      "failed",
      "Downstream worker must remain failed rather than partially reset to pending",
    );
    assert.equal(
      snapAfterFail.board.filter((m) => m.text.includes("Failing cleanup retry")).length,
      0,
      "Failed cleanup must not leave orphan retry board messages",
    );

    // Subsequent retry must succeed cleanly
    const retrySnap = await retryFailedWorkers(swarmId, { text: "Second retry after cleanup fix" }, env);
    assert.equal(retrySnap.status, "running");
    const finalSnap = await waitForSwarmStatus(swarmId, env, ["completed", "failed"]);
    assert.equal(finalSnap.status, "completed");
    assert.equal(gateway.getCalls("workerA"), 3);
    assert.equal(gateway.getCalls("workerB"), 2);
  } finally {
    await waitForSwarmInactive(swarmId, env);
    await gateway.close();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("resolved {removed, errors} and unremoved worktrees from cleanupSwarmWorktrees reject retry without dispatching and remain retryable", async () => {
  const { tmpRoot, repoDir, dataDir } = await initTempGitRepo("magpie-retry-cleanup-resolved-err-");
  const { swarmId, env, gateway, failedSnap } = await setupFailedDagWithStaleDownstreamWorktree(repoDir, dataDir);
  const originalWorkerBWorktree = failedSnap.workers.find((w) => w.name === "workerB").worktreePath;

  try {
    // 1. cleanupSwarmWorktrees resolves { removed: [], errors: [...] } (real filesystem failure contract)
    await assert.rejects(
      retryFailedWorkers(
        swarmId,
        {
          text: "Resolved error cleanup retry",
          _cleanupWorktrees: async () => ({
            removed: [],
            errors: ["Simulated worktree cleanup EPERM"],
          }),
        },
        env,
      ),
      /Simulated worktree cleanup EPERM/,
    );

    assert.ok(
      !getActiveSwarmIds().includes(swarmId),
      "Resolved cleanup error must not leak failed swarm in activeSwarms",
    );
    const snapAfterResolvedErr = await getMagpieSwarmSnapshot(swarmId, env);
    assert.equal(snapAfterResolvedErr.status, "failed");
    assert.equal(snapAfterResolvedErr.canRetryLive, true);
    assert.equal(snapAfterResolvedErr.workers.find((w) => w.name === "workerB").status, "failed");
    assert.equal(snapAfterResolvedErr.workers.find((w) => w.name === "workerB").worktreePath, originalWorkerBWorktree);
    assert.equal(gateway.getCalls("workerA"), 2, "Must not dispatch workerA when cleanup resolves errors");
    assert.equal(gateway.getCalls("workerB"), 1, "Must not dispatch workerB when cleanup resolves errors");
    assert.equal(
      snapAfterResolvedErr.board.filter((m) => m.text.includes("Resolved error cleanup retry")).length,
      0,
      "Resolved cleanup error must not append retry board messages",
    );

    // 2. cleanupSwarmWorktrees resolves { removed: [], errors: [] } without confirming removal
    await assert.rejects(
      retryFailedWorkers(
        swarmId,
        {
          text: "Unconfirmed removal retry",
          _cleanupWorktrees: async () => ({ removed: [], errors: [] }),
        },
        env,
      ),
      /removal was not confirmed/i,
    );

    assert.ok(!getActiveSwarmIds().includes(swarmId));
    const snapAfterUnconfirmed = await getMagpieSwarmSnapshot(swarmId, env);
    assert.equal(snapAfterUnconfirmed.status, "failed");
    assert.equal(snapAfterUnconfirmed.canRetryLive, true);
    assert.equal(gateway.getCalls("workerA"), 2, "Must not dispatch workerA when removal is unconfirmed");

    // 3. Subsequent retry with real cleanup succeeds cleanly
    const retrySnap = await retryFailedWorkers(swarmId, { text: "Retry after resolved error" }, env);
    assert.equal(retrySnap.status, "running");
    const finalSnap = await waitForSwarmStatus(swarmId, env, ["completed", "failed"]);
    assert.equal(finalSnap.status, "completed");
    assert.equal(gateway.getCalls("workerA"), 3);
    assert.equal(gateway.getCalls("workerB"), 2);
  } finally {
    await waitForSwarmInactive(swarmId, env);
    await gateway.close();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("partial worktree cleanup failure aborts before invalidating actors or dispatching and leaves remaining worktree retryable", async () => {
  const { tmpRoot, repoDir, dataDir } = await initTempGitRepo("magpie-retry-partial-cleanup-");
  const env = { ...process.env, PLUGIN_DATA: dataDir };
  const gateway = await createMockSwarmGateway(({ workerName, callNumber }) => {
    if (workerName === "workerA") {
      if (callNumber === 1) return "workerA initial output";
      if (callNumber === 2) return { statusCode: 500, errorMessage: "workerA wakeup failure" };
      return `workerA recovered on turn ${callNumber}`;
    }
    if (workerName === "workerB" || workerName === "workerC") {
      if (callNumber === 1) return { statusCode: 500, errorMessage: `${workerName} initial failure` };
      return `${workerName} recovered on turn ${callNumber}`;
    }
    return `Done ${workerName} #${callNumber}`;
  });

  let swarmId = null;
  try {
    const started = await startMagpieSwarm(
      {
        title: "Partial Cleanup Failure DAG",
        model: TEST_MODEL_ID,
        endpoint: "chat",
        workspaceRoot: repoDir,
        background: false,
        inheritWorkspaceRules: false,
        configOverrides: { baseUrl: gateway.baseUrl, apiKey: "test-key" },
        workers: [
          { name: "workerA", role: "author", allowWrite: true, isolatedWorktree: true, task: "Produce upstream." },
          {
            name: "workerB",
            role: "verifier",
            dependsOn: ["workerA"],
            allowWrite: true,
            isolatedWorktree: true,
            task: "Downstream B.",
          },
          {
            name: "workerC",
            role: "verifier",
            dependsOn: ["workerA"],
            allowWrite: true,
            isolatedWorktree: true,
            task: "Downstream C.",
          },
        ],
      },
      env,
    );
    swarmId = started.swarmId;
    assert.equal(started.snapshot.status, "failed");

    // Wake workerA to fail so workerA, workerB, and workerC are all failed with stale downstream worktrees
    await postToMagpieSwarm(swarmId, { from: "coordinator", to: ["@workerA"], text: "Re-check." }, env);
    const failedSnap = await waitForSwarmStatus(swarmId, env, ["failed"]);
    const wtB = failedSnap.workers.find((w) => w.name === "workerB").worktreePath;
    const wtC = failedSnap.workers.find((w) => w.name === "workerC").worktreePath;
    assert.ok(wtB && wtC, "Both downstream workers must have stale worktrees");

    // Partial failure: remove only workerB's worktree and report an error for workerC's worktree
    await assert.rejects(
      retryFailedWorkers(
        swarmId,
        {
          text: "Partial cleanup attempt",
          _cleanupWorktrees: async ({ workspaceRoot, worktrees }) => {
            const onlyB = worktrees.filter((wt) => path.resolve(wt.worktreePath) === path.resolve(wtB));
            const res = await cleanupSwarmWorktrees({ workspaceRoot, worktrees: onlyB });
            return {
              removed: res.removed,
              errors: [...res.errors, `Failed to remove worktree ${wtC}: EPERM`],
            };
          },
        },
        env,
      ),
      /EPERM/,
    );

    assert.ok(!getActiveSwarmIds().includes(swarmId), "Partial cleanup failure must not leak activeSwarms");
    const snapAfterPartial = await getMagpieSwarmSnapshot(swarmId, env);
    assert.equal(snapAfterPartial.status, "failed");
    assert.equal(snapAfterPartial.canRetryLive, true, "Swarm must remain retryable after partial cleanup failure");
    assert.equal(snapAfterPartial.workers.find((w) => w.name === "workerB").status, "failed");
    assert.equal(snapAfterPartial.workers.find((w) => w.name === "workerC").status, "failed");
    assert.equal(
      snapAfterPartial.workers.find((w) => w.name === "workerB").worktreePath,
      null,
      "Confirmed-removed worktreePath should be cleared",
    );
    assert.equal(
      snapAfterPartial.workers.find((w) => w.name === "workerC").worktreePath,
      wtC,
      "Unremoved worktreePath must be preserved for the next retry",
    );
    assert.equal(gateway.getCalls("workerA"), 2, "Must not dispatch workerA on partial cleanup failure");

    // Second retry should only need to clean up workerC's remaining worktree and then succeed
    let secondCleanupTargets = null;
    const retrySnap = await retryFailedWorkers(
      swarmId,
      {
        text: "Retry after partial failure",
        _cleanupWorktrees: async (args) => {
          secondCleanupTargets = args.worktrees.map((wt) => path.resolve(wt.worktreePath));
          return cleanupSwarmWorktrees(args);
        },
      },
      env,
    );
    assert.equal(retrySnap.status, "running");
    assert.deepEqual(secondCleanupTargets, [path.resolve(wtC)]);

    const finalSnap = await waitForSwarmStatus(swarmId, env, ["completed", "failed"]);
    assert.equal(finalSnap.status, "completed");
    assert.equal(gateway.getCalls("workerA"), 3);
    assert.equal(gateway.getCalls("workerB"), 2);
    assert.equal(gateway.getCalls("workerC"), 2);
  } finally {
    await waitForSwarmInactive(swarmId, env);
    await gateway.close();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("retryFailedWorkers reserves synchronously and blocks explicit partial merge across await points", async () => {
  const { tmpRoot, repoDir, dataDir } = await initTempGitRepo("magpie-retry-vs-merge-");
  const cleanupEntered = createDeferred();
  const releaseCleanup = createDeferred();

  const { swarmId, env, gateway, failedSnap } = await setupFailedDagWithStaleDownstreamWorktree(repoDir, dataDir, {
    includeDoneWorker: true,
    doneWorkerIsolatedWorktree: true,
  });

  const doneWorker = failedSnap.workers.find((w) => w.name === "workerDone");
  assert.ok(doneWorker?.worktreePath, "Expected workerDone to have an isolated worktree on disk");
  await fsp.writeFile(path.join(doneWorker.worktreePath, "done-artifact.txt"), "done worker output\n", "utf8");

  try {
    const retryPromise = retryFailedWorkers(
      swarmId,
      {
        text: "Retry before explicit partial merge",
        _cleanupWorktrees: async (args) => {
          cleanupEntered.resolve(args);
          await releaseCleanup.promise;
          return cleanupSwarmWorktrees(args);
        },
      },
      env,
    );

    // Synchronously after starting retry (before any await), live meta must report canRetryLive: false
    const immediateMeta = getMagpieSwarmLiveMeta(swarmId, env);
    assert.equal(immediateMeta?.canRetryLive, false, "canRetryLive must flip to false synchronously on retry start");

    // Attempting an explicit partial merge immediately (before cleanup even starts) must reject
    await assert.rejects(mergeMagpieSwarmWorktrees(swarmId, env, { allowPartialFinalize: true }), /retry in progress/i);

    await cleanupEntered.promise;

    // Attempting an explicit partial merge while retry is paused in _cleanupWorktrees must also reject
    await assert.rejects(mergeMagpieSwarmWorktrees(swarmId, env, { allowPartialFinalize: true }), /retry in progress/i);

    // Ensure the done worker's file was NOT merged and partialMergeFinalized was NOT set
    await assert.rejects(fsp.access(path.join(repoDir, "done-artifact.txt")));
    const midSnap = await getMagpieSwarmSnapshot(swarmId, env);
    assert.equal(midSnap.partialMergeFinalized, false);

    // Release cleanup and verify retry resumes cleanly as running with partialMergeFinalized: false
    releaseCleanup.resolve();
    const retrySnap = await retryPromise;
    assert.equal(retrySnap.status, "running");
    assert.equal(retrySnap.partialMergeFinalized, false);

    const finalSnap = await waitForSwarmStatus(swarmId, env, ["completed", "failed"]);
    assert.equal(finalSnap.status, "completed");
    assert.equal(finalSnap.partialMergeFinalized, false);
    assert.equal(gateway.getCalls("workerA"), 3);
    assert.equal(gateway.getCalls("workerB"), 2);
    assert.equal(gateway.getCalls("workerDone"), 1);
  } finally {
    releaseCleanup.resolve();
    await waitForSwarmInactive(swarmId, env);
    await gateway.close();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("explicit partial merge blocks concurrent retryFailedWorkers across await points and coalesces identical merge requests", async () => {
  const { tmpRoot, repoDir, dataDir } = await initTempGitRepo("magpie-merge-vs-retry-");
  const mergeEntered = createDeferred();
  const releaseMerge = createDeferred();

  const { swarmId, env, gateway, failedSnap } = await setupFailedDagWithStaleDownstreamWorktree(repoDir, dataDir, {
    includeDoneWorker: true,
    doneWorkerIsolatedWorktree: true,
  });

  const doneWorker = failedSnap.workers.find((w) => w.name === "workerDone");
  assert.ok(doneWorker?.worktreePath, "Expected workerDone to have an isolated worktree on disk");
  await fsp.writeFile(path.join(doneWorker.worktreePath, "done-artifact.txt"), "done worker output\n", "utf8");

  let mergePromise = null;
  let coalescedMergePromise = null;
  try {
    mergePromise = mergeMagpieSwarmWorktrees(swarmId, env, {
      allowPartialFinalize: true,
      _mergeWorktrees: async (args) => {
        mergeEntered.resolve(args);
        await releaseMerge.promise;
        return mergeSwarmWorktrees(args);
      },
    });

    await mergeEntered.promise;

    // While merge holds the lock and awaits _mergeWorktrees, live meta must report canRetryLive: false
    const inFlightMeta = getMagpieSwarmLiveMeta(swarmId, env);
    assert.equal(inFlightMeta?.canRetryLive, false, "canRetryLive must be false while merge is in progress");

    // Concurrent retryFailedWorkers while merge is awaiting must reject immediately
    await assert.rejects(
      retryFailedWorkers(swarmId, { text: "Concurrent retry during merge" }, env),
      /worktree merge is in progress/i,
    );

    // Concurrent second merge with identical selection and allowPartialFinalize: true coalesces per #61
    coalescedMergePromise = mergeMagpieSwarmWorktrees(swarmId, env, { allowPartialFinalize: true });

    // Release merge and verify partial finalization completes cleanly for both callers
    releaseMerge.resolve();
    const [{ snapshot: finalizedSnap, mergeResult }, coalescedRes] = await Promise.all([
      mergePromise,
      coalescedMergePromise,
    ]);
    assert.equal(mergeResult.ok, true);
    assert.equal(mergeResult.partialMergeFinalized, true);
    assert.equal(coalescedRes.mergeResult.ok, true);
    assert.equal(coalescedRes.mergeResult.partialMergeFinalized, true);
    assert.notStrictEqual(mergeResult, coalescedRes.mergeResult);
    assert.equal(finalizedSnap.partialMergeFinalized, true);
    assert.equal(finalizedSnap.canRetryLive, false);
    const mergedContent = await fsp.readFile(path.join(repoDir, "done-artifact.txt"), "utf8");
    assert.equal(mergedContent, "done worker output\n");

    // Subsequent retry must now reject due to finalized partial merge
    await assert.rejects(retryFailedWorkers(swarmId, {}, env), /finalized partial merge/i);
    assert.equal(gateway.getCalls("workerA"), 2, "workerA must not have been retried");
    assert.equal(gateway.getCalls("workerB"), 1, "workerB must not have been retried");
  } finally {
    releaseMerge.resolve();
    await mergePromise?.catch(() => {});
    await coalescedMergePromise?.catch(() => {});
    await waitForSwarmInactive(swarmId, env);
    await gateway.close();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("postToMagpieSwarm rejects waking a worker while an active manual merge holds the lock, preventing worktree loss", async () => {
  const { tmpRoot, repoDir, dataDir } = await initTempGitRepo("magpie-merge-vs-post-");
  const mergeEntered = createDeferred();
  const releaseMerge = createDeferred();

  const { swarmId, env, gateway, failedSnap } = await setupFailedDagWithStaleDownstreamWorktree(repoDir, dataDir, {
    includeDoneWorker: true,
    doneWorkerIsolatedWorktree: true,
  });

  const doneWorker = failedSnap.workers.find((w) => w.name === "workerDone");
  assert.ok(doneWorker?.worktreePath, "Expected workerDone to have an isolated worktree on disk");
  await fsp.writeFile(path.join(doneWorker.worktreePath, "done-artifact.txt"), "done worker output\n", "utf8");

  let mergePromise = null;
  try {
    mergePromise = mergeMagpieSwarmWorktrees(swarmId, env, {
      allowPartialFinalize: true,
      _mergeWorktrees: async (args) => {
        mergeEntered.resolve(args);
        await releaseMerge.promise;
        return mergeSwarmWorktrees(args);
      },
    });

    await mergeEntered.promise;

    // While the manual merge holds the lock and is in progress, waking @workerDone must reject
    await assert.rejects(
      postToMagpieSwarm(
        swarmId,
        { from: "coordinator", to: ["@workerDone"], text: "Wake workerDone during active merge" },
        env,
      ),
      /worktree merge is in progress/i,
    );

    // workerDone must not have been redispatched and its worktree must remain intact until merge completes
    assert.equal(gateway.getCalls("workerDone"), 1, "workerDone must not be redispatched while merge is in progress");
    await fsp.access(doneWorker.worktreePath);
    const midSnap = await getMagpieSwarmSnapshot(swarmId, env);
    assert.equal(midSnap.status, "failed");
    assert.equal(
      midSnap.board.filter((m) => m.text.includes("Wake workerDone during active merge")).length,
      0,
      "Rejected postToMagpieSwarm must not append board messages",
    );

    // Releasing the merge completes cleanly without deleting a worktree from under a running worker
    releaseMerge.resolve();
    const { snapshot: finalizedSnap, mergeResult } = await mergePromise;
    assert.equal(mergeResult.ok, true);
    assert.equal(mergeResult.partialMergeFinalized, true);
    assert.equal(finalizedSnap.partialMergeFinalized, true);
    assert.equal(finalizedSnap.canRetryLive, false);
    assert.equal(gateway.getCalls("workerDone"), 1, "workerDone must still have only its initial turn");
    const mergedContent = await fsp.readFile(path.join(repoDir, "done-artifact.txt"), "utf8");
    assert.equal(mergedContent, "done worker output\n");
  } finally {
    releaseMerge.resolve();
    await mergePromise?.catch(() => {});
    await waitForSwarmInactive(swarmId, env);
    await gateway.close();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

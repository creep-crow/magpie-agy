import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  _swarmPersistInternals,
  getMagpieSwarmSnapshot,
  postToMagpieSwarm,
  startMagpieSwarm,
} from "./swarm-engine.mjs";
import { getWorktreeSummary } from "./worktree-manager.mjs";

const { activeSwarms, finalizeSwarmIfIdle, isSwarmIdle } = _swarmPersistInternals;

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function runGitSync(args, cwd) {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed (exit ${res.status}): ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

async function initDisposableGitRepo(prefix = "magpie-finalize-reentrancy-") {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  const repoDir = path.join(tmpRoot, "repo");
  const dataDir = path.join(tmpRoot, "data");
  await fsp.mkdir(repoDir, { recursive: true });
  await fsp.mkdir(dataDir, { recursive: true });
  runGitSync(["init"], repoDir);
  runGitSync(["config", "user.email", "test@magpie.local"], repoDir);
  runGitSync(["config", "user.name", "Magpie Test"], repoDir);
  runGitSync(["config", "core.autocrlf", "false"], repoDir);
  await fsp.writeFile(path.join(repoDir, "README.md"), "# finalize reentrancy test\n", "utf8");
  runGitSync(["add", "."], repoDir);
  runGitSync(["commit", "-m", "init"], repoDir);
  return { tmpRoot, repoDir, dataDir };
}

function buildTextResponse(text, id = "chatcmpl-text") {
  return {
    id,
    object: "chat.completion",
    model: "mock/test-model",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: text,
        },
        finish_reason: "stop",
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  };
}

function extractWorkerName(messages = []) {
  for (const m of messages) {
    if (m.role !== "user" || typeof m.content !== "string") continue;
    const match = /Assigned Task for @([a-zA-Z0-9._-]+)/.exec(m.content);
    if (match) return match[1];
  }
  return "unknown";
}

async function createAsyncSwarmGateway(handler) {
  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: [{ id: "mock/test-model", tool_call: true }],
        }),
      );
      return;
    }

    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", async () => {
        try {
          const parsed = JSON.parse(body);
          const messages = parsed.messages || [];
          const workerName = extractWorkerName(messages);
          const lastMsg = messages[messages.length - 1] || null;
          const result = await handler({ workerName, messages, lastMsg });
          const statusCode = result.statusCode || 200;
          res.writeHead(statusCode, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result.body));
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: err instanceof Error ? err.message : String(err) } }));
        }
      });
      return;
    }

    res.writeHead(404);
    res.end("Not Found");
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

function makeSyntheticWorker(overrides = {}) {
  return {
    name: "workerA",
    role: "author",
    phase: 0,
    dependsOn: [],
    status: "done",
    model: "mock/test-model",
    allowWrite: false,
    allowShell: false,
    isolatedWorktree: false,
    worktreePath: null,
    branch: null,
    baseCommit: null,
    protocolsUsed: [],
    stepsExecuted: 1,
    wakeups: 0,
    maxWakeups: 3,
    filesRead: [],
    filesModified: [],
    verifyResult: null,
    tokens: { prompt: 0, completion: 0 },
    lastSummary: "done",
    error: null,
    inbox: [],
    queuedInScheduler: false,
    isRunningTurn: false,
    waitingOnPeer: null,
    lastSeenSeq: 1,
    ...overrides,
  };
}

function makeSyntheticRuntime({ tmpDir, env, swarmId = "swarm_reentrancy_unit", workers, ...overrides }) {
  const nowIso = new Date().toISOString();
  return {
    swarmId,
    title: "Synthetic Reentrancy Runtime",
    status: "running",
    revision: 1,
    ownerPid: process.pid,
    ownerStartedAt: nowIso,
    workspaceRoot: tmpDir,
    dataDir: tmpDir,
    filePath: path.join(tmpDir, "swarms", `${swarmId}.json`),
    env,
    createdAt: nowIso,
    updatedAt: nowIso,
    startedAtMs: Date.now(),
    finalWallTimeMs: null,
    board: [
      {
        seq: 1,
        timestamp: nowIso,
        from: "coordinator",
        to: ["@all"],
        kind: "brief",
        text: "Initial brief",
      },
    ],
    workers,
    workerMap: new Map(workers.map((w) => [w.name, w])),
    worktreesCleanedUp: false,
    worktreeCleanupErrors: [],
    worktreeMergeSummary: null,
    autoMergeWorktrees: false,
    queue: [],
    runningCount: 0,
    abortController: new AbortController(),
    completionPromise: Promise.resolve(),
    completionSettled: false,
    resolveCompletion: null,
    persistThrottleMs: 0,
    _persistDirty: false,
    _persistForceIndex: false,
    _persistInFlight: null,
    _persistTimer: null,
    _lastPersistAtMs: 0,
    _lastIndexedSummary: null,
    ...overrides,
  };
}

test("postToMagpieSwarm wakeup during getWorktreeSummary keeps swarm running until turn 2 completes", async () => {
  const { tmpRoot, repoDir, dataDir } = await initDisposableGitRepo("magpie-reentry-summary-");
  const env = { ...process.env, PLUGIN_DATA: dataDir };

  let turnCount = 0;
  const turn2Started = createDeferred();
  const releaseTurn2 = createDeferred();
  const summaryEntered = createDeferred();
  const releaseSummary1 = createDeferred();
  let summaryCalls = 0;
  let mergeCalls = 0;

  const gateway = await createAsyncSwarmGateway(async () => {
    turnCount += 1;
    if (turnCount === 1) {
      return { body: buildTextResponse("Turn 1 complete", "chatcmpl-t1") };
    }
    turn2Started.resolve();
    await releaseTurn2.promise;
    return { body: buildTextResponse("Turn 2 complete", "chatcmpl-t2") };
  });

  try {
    const started = await startMagpieSwarm(
      {
        title: "Wakeup During getWorktreeSummary",
        workspaceRoot: repoDir,
        background: true,
        autoMergeWorktrees: true,
        persistThrottleMs: 0,
        configOverrides: {
          baseUrl: gateway.baseUrl,
          apiKey: "test-key",
        },
        workers: [
          {
            name: "workerA",
            role: "author",
            model: "mock/test-model",
            task: "Finish turn 1 cleanly.",
            allowWrite: true,
            isolatedWorktree: true,
          },
        ],
        _getWorktreeSummary: async (wtPath, baseCommit) => {
          summaryCalls += 1;
          if (summaryCalls === 1) {
            summaryEntered.resolve();
            await releaseSummary1.promise;
          }
          return getWorktreeSummary(wtPath, baseCommit);
        },
        _performWorktreeMerge: async (runtime) => {
          mergeCalls += 1;
          runtime.worktreeMergeSummary = {
            ok: true,
            mergedWorkers: ["workerA"],
            conflicts: [],
            filesApplied: [],
            mergedAt: new Date().toISOString(),
          };
          return runtime.worktreeMergeSummary;
        },
      },
      env,
    );

    const { swarmId } = started;
    const runtime = activeSwarms.get(swarmId);
    assert.ok(runtime, "Expected live runtime in activeSwarms");

    // Wait until turn 1 finishes and finalizeSwarmIfIdle is suspended in getWorktreeSummary
    await summaryEntered.promise;
    assert.equal(runtime._finalizeInFlight, true);

    // Wake workerA via postToMagpieSwarm while finalizeSwarmIfIdle is awaiting getWorktreeSummary
    await postToMagpieSwarm(
      swarmId,
      {
        from: "coordinator",
        to: ["@workerA"],
        kind: "message",
        text: "Please perform turn 2 follow-up.",
      },
      env,
    );

    // Wait until turn 2 is actively executing
    await turn2Started.promise;
    assert.equal(runtime.runningCount, 1);
    assert.equal(runtime.workers[0].status, "working");

    // Release the first getWorktreeSummary call while turn 2 is still running
    releaseSummary1.resolve();
    // Flush microtasks so finalizeSwarmIfIdle resumes and exits early
    await new Promise((resolve) => setImmediate(resolve));

    // Swarm MUST remain running with valid ownerPid and MUST NOT have merged or completed
    assert.equal(runtime.status, "running");
    assert.equal(runtime.ownerPid, process.pid);
    assert.equal(runtime.completionSettled, false);
    assert.equal(activeSwarms.get(swarmId), runtime);
    assert.equal(mergeCalls, 0, "performWorktreeMerge must not run while turn 2 is active");

    const diskDuringTurn2 = JSON.parse(await fsp.readFile(runtime.filePath, "utf8"));
    assert.equal(diskDuringTurn2.status, "running");
    assert.equal(diskDuringTurn2.ownerPid, process.pid);

    // Allow turn 2 to complete and wait for final settlement
    releaseTurn2.resolve();
    const finalSnap = await runtime.completionPromise;

    assert.equal(finalSnap.status, "completed");
    assert.equal(finalSnap.ownerPid, null);
    assert.equal(finalSnap.workers[0].status, "done");
    assert.equal(turnCount, 2);
    assert.equal(mergeCalls, 1, "performWorktreeMerge must run exactly once after turn 2 finishes");
    assert.equal(summaryCalls, 2, "getWorktreeSummary should run once in aborted pass and once in final pass");

    const persistedFinal = await getMagpieSwarmSnapshot(swarmId, env);
    assert.equal(persistedFinal.status, "completed");
    assert.equal(persistedFinal.ownerPid, null);
  } finally {
    releaseTurn2.resolve();
    releaseSummary1.resolve();
    await gateway.close();
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("postToMagpieSwarm wakeup during performWorktreeMerge keeps swarm running until turn 2 completes", async () => {
  const { tmpRoot, repoDir, dataDir } = await initDisposableGitRepo("magpie-reentry-merge-");
  const env = { ...process.env, PLUGIN_DATA: dataDir };

  let turnCount = 0;
  const turn2Started = createDeferred();
  const releaseTurn2 = createDeferred();
  const mergeEntered = createDeferred();
  const releaseMerge1 = createDeferred();
  let mergeCalls = 0;

  const gateway = await createAsyncSwarmGateway(async () => {
    turnCount += 1;
    if (turnCount === 1) {
      return { body: buildTextResponse("Turn 1 complete", "chatcmpl-m1") };
    }
    turn2Started.resolve();
    await releaseTurn2.promise;
    return { body: buildTextResponse("Turn 2 complete", "chatcmpl-m2") };
  });

  try {
    const started = await startMagpieSwarm(
      {
        title: "Wakeup During performWorktreeMerge",
        workspaceRoot: repoDir,
        background: true,
        autoMergeWorktrees: true,
        persistThrottleMs: 0,
        configOverrides: {
          baseUrl: gateway.baseUrl,
          apiKey: "test-key",
        },
        workers: [
          {
            name: "workerA",
            role: "author",
            model: "mock/test-model",
            task: "Finish turn 1 cleanly.",
            allowWrite: true,
            isolatedWorktree: true,
          },
        ],
        _performWorktreeMerge: async (runtime) => {
          mergeCalls += 1;
          if (mergeCalls === 1) {
            mergeEntered.resolve();
            await releaseMerge1.promise;
          }
          runtime.worktreeMergeSummary = {
            ok: true,
            mergedWorkers: ["workerA"],
            conflicts: [],
            filesApplied: [],
            mergedAt: new Date().toISOString(),
          };
          return runtime.worktreeMergeSummary;
        },
      },
      env,
    );

    const { swarmId } = started;
    const runtime = activeSwarms.get(swarmId);
    assert.ok(runtime, "Expected live runtime in activeSwarms");

    // Wait until finalizeSwarmIfIdle is suspended in performWorktreeMerge
    await mergeEntered.promise;
    assert.equal(runtime._finalizeInFlight, true);

    // Wake workerA while performWorktreeMerge is in flight
    await postToMagpieSwarm(
      swarmId,
      {
        from: "coordinator",
        to: ["@workerA"],
        kind: "message",
        text: "Run turn 2 while merge is paused.",
      },
      env,
    );

    await turn2Started.promise;
    assert.equal(runtime.runningCount, 1);
    assert.equal(runtime.workers[0].status, "working");

    // Resume performWorktreeMerge while turn 2 is still running
    releaseMerge1.resolve();
    await new Promise((resolve) => setImmediate(resolve));

    // Must remain running, not completed, not evicted, completionPromise not resolved
    assert.equal(runtime.status, "running");
    assert.equal(runtime.ownerPid, process.pid);
    assert.equal(runtime.completionSettled, false);
    assert.equal(activeSwarms.get(swarmId), runtime);

    const diskDuringTurn2 = JSON.parse(await fsp.readFile(runtime.filePath, "utf8"));
    assert.equal(diskDuringTurn2.status, "running");
    assert.equal(diskDuringTurn2.ownerPid, process.pid);

    // Finish turn 2 and await final completion
    releaseTurn2.resolve();
    const finalSnap = await runtime.completionPromise;

    assert.equal(finalSnap.status, "completed");
    assert.equal(finalSnap.ownerPid, null);
    assert.equal(finalSnap.workers[0].status, "done");
    assert.equal(turnCount, 2);
    assert.equal(mergeCalls, 1, "Auto-merge must not be duplicated on final pass");
  } finally {
    releaseTurn2.resolve();
    releaseMerge1.resolve();
    await gateway.close();
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("reentrant finalizeSwarmIfIdle retry completes cleanly when turn 2 finishes before pass 1 getWorktreeSummary resolves", async () => {
  const { tmpRoot, repoDir, dataDir } = await initDisposableGitRepo("magpie-reentry-fast-turn2-");
  const env = { ...process.env, PLUGIN_DATA: dataDir };

  let turnCount = 0;
  const turn2Done = createDeferred();
  const summary1Entered = createDeferred();
  const releaseSummary1 = createDeferred();
  let summaryCalls = 0;
  let mergeCalls = 0;

  const gateway = await createAsyncSwarmGateway(async () => {
    turnCount += 1;
    if (turnCount === 1) {
      return { body: buildTextResponse("Turn 1 done", "chatcmpl-f1") };
    }
    const res = { body: buildTextResponse("Turn 2 fast done", "chatcmpl-f2") };
    setImmediate(() => turn2Done.resolve());
    return res;
  });

  try {
    const started = await startMagpieSwarm(
      {
        title: "Fast Turn 2 During Suspended Finalize",
        workspaceRoot: repoDir,
        background: true,
        autoMergeWorktrees: true,
        persistThrottleMs: 0,
        configOverrides: {
          baseUrl: gateway.baseUrl,
          apiKey: "test-key",
        },
        workers: [
          {
            name: "workerA",
            role: "author",
            model: "mock/test-model",
            task: "Finish turn 1.",
            allowWrite: true,
            isolatedWorktree: true,
          },
        ],
        _getWorktreeSummary: async (wtPath, baseCommit) => {
          summaryCalls += 1;
          if (summaryCalls === 1) {
            summary1Entered.resolve();
            await releaseSummary1.promise;
          }
          return getWorktreeSummary(wtPath, baseCommit);
        },
        _performWorktreeMerge: async (runtime) => {
          mergeCalls += 1;
          runtime.worktreeMergeSummary = {
            ok: true,
            mergedWorkers: ["workerA"],
            conflicts: [],
            filesApplied: [],
            mergedAt: new Date().toISOString(),
          };
          return runtime.worktreeMergeSummary;
        },
      },
      env,
    );

    const { swarmId } = started;
    const runtime = activeSwarms.get(swarmId);
    assert.ok(runtime, "Expected live runtime in activeSwarms");

    // Pause pass 1 inside getWorktreeSummary
    await summary1Entered.promise;
    assert.equal(runtime._finalizeInFlight, true);

    // Wake workerA and let turn 2 complete completely while pass 1 is still suspended
    await postToMagpieSwarm(
      swarmId,
      {
        from: "coordinator",
        to: ["@workerA"],
        kind: "message",
        text: "Fast follow-up turn 2.",
      },
      env,
    );

    await turn2Done.promise;
    // Deterministically wait for turn 2's job promise (including pumpScheduler .finally) to settle
    while ((runtime.activeWorkerPromises?.size || 0) > 0 || runtime.runningCount > 0) {
      await Promise.all(Array.from(runtime.activeWorkerPromises || []));
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(runtime._finalizeInFlight, true);
    assert.equal(runtime._finalizeRetryRequested, true);
    assert.equal(runtime.status, "running");
    assert.equal(mergeCalls, 0);

    // Release pass 1 summary -> pass 1 aborts before stale merge, loop runs pass 2 cleanly
    releaseSummary1.resolve();
    const finalSnap = await runtime.completionPromise;

    assert.equal(finalSnap.status, "completed");
    assert.equal(finalSnap.ownerPid, null);
    assert.equal(turnCount, 2);
    assert.equal(summaryCalls, 2, "Expected fresh getWorktreeSummary on retry pass");
    assert.equal(mergeCalls, 1, "Expected performWorktreeMerge to run once on retry pass");
    assert.equal(runtime._finalizeInFlight, false);
    assert.equal(runtime._finalizeRetryRequested, false);
  } finally {
    releaseSummary1.resolve();
    await gateway.close();
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("isSwarmIdle and single-flight finalizeSwarmIfIdle handle synthetic runtimes safely without duplicate finalization", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-reentry-unit-"));
  const env = { ...process.env, PLUGIN_DATA: tmpDir };
  const fakeWorktreeDir = path.join(tmpDir, "wt-a");
  await fsp.mkdir(fakeWorktreeDir, { recursive: true });

  const summaryEntered = createDeferred();
  const releaseSummary = createDeferred();
  let summaryCalls = 0;
  let mergeCalls = 0;
  let completionResolvedCount = 0;

  try {
    const worker = makeSyntheticWorker({
      isolatedWorktree: true,
      worktreePath: fakeWorktreeDir,
      baseCommit: "HEAD",
    });

    // Intentionally omit _finalizeInFlight, _finalizeRetryRequested, and activeWorkerPromises
    const runtime = makeSyntheticRuntime({
      tmpDir,
      env,
      workers: [worker],
      autoMergeWorktrees: true,
      resolveCompletion: () => {
        completionResolvedCount += 1;
      },
      _getWorktreeSummary: async () => {
        summaryCalls += 1;
        summaryEntered.resolve();
        await releaseSummary.promise;
        return { modifiedFiles: ["a.txt"], diffStat: "1 file changed" };
      },
      _performWorktreeMerge: async (rt) => {
        mergeCalls += 1;
        rt.worktreeMergeSummary = {
          ok: true,
          mergedWorkers: ["workerA"],
          conflicts: [],
          filesApplied: ["a.txt"],
          mergedAt: new Date().toISOString(),
        };
        return rt.worktreeMergeSummary;
      },
    });

    // Verify isSwarmIdle checks all idle conditions
    assert.equal(isSwarmIdle(runtime), true);

    runtime.runningCount = 1;
    assert.equal(isSwarmIdle(runtime), false);
    runtime.runningCount = 0;

    runtime.queue.push({ worker, reason: "wakeup" });
    assert.equal(isSwarmIdle(runtime), false);
    runtime.queue.length = 0;

    runtime.activeWorkerPromises = new Set([Promise.resolve()]);
    assert.equal(isSwarmIdle(runtime), false);
    runtime.activeWorkerPromises.clear();
    delete runtime.activeWorkerPromises;

    worker.status = "working";
    assert.equal(isSwarmIdle(runtime), false);
    worker.status = "done";

    worker.isRunningTurn = true;
    assert.equal(isSwarmIdle(runtime), false);
    worker.isRunningTurn = false;

    worker.inbox.push({ seq: 2, text: "pending msg" });
    assert.equal(isSwarmIdle(runtime), false);
    worker.inbox.length = 0;
    assert.equal(isSwarmIdle(runtime), true);

    // Start two concurrent finalizeSwarmIfIdle calls on the synthetic runtime
    const p1 = finalizeSwarmIfIdle(runtime);
    await summaryEntered.promise;

    const p2 = finalizeSwarmIfIdle(runtime);
    await p2; // Second call returns immediately after setting _finalizeRetryRequested = true
    assert.equal(runtime._finalizeInFlight, true);
    assert.equal(runtime._finalizeRetryRequested, true);
    assert.equal(summaryCalls, 1, "Concurrent call must not re-enter getWorktreeSummary");
    assert.equal(mergeCalls, 0);

    releaseSummary.resolve();
    await p1;

    assert.equal(runtime.status, "completed");
    assert.equal(runtime.ownerPid, null);
    assert.equal(runtime._finalizeInFlight, false);
    assert.equal(runtime._finalizeRetryRequested, false);
    assert.equal(mergeCalls, 1, "performWorktreeMerge must execute only once");
    assert.equal(completionResolvedCount, 1, "resolveCompletion must execute only once");
  } finally {
    releaseSummary.resolve();
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

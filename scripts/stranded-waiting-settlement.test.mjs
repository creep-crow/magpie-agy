import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { _swarmPersistInternals, startMagpieSwarm } from "./swarm-engine.mjs";

const { activeSwarms, finalizeSwarmIfIdle } = _swarmPersistInternals;

function runGitSync(args, cwd) {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed (exit ${res.status}): ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

async function initDisposableGitRepo(prefix = "magpie-stranded-test-") {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  const repoDir = path.join(tmpRoot, "repo");
  const dataDir = path.join(tmpRoot, "data");
  await fsp.mkdir(repoDir, { recursive: true });
  await fsp.mkdir(dataDir, { recursive: true });
  runGitSync(["init"], repoDir);
  runGitSync(["config", "user.email", "test@magpie.local"], repoDir);
  runGitSync(["config", "user.name", "Magpie Test"], repoDir);
  runGitSync(["config", "core.autocrlf", "false"], repoDir);
  await fsp.writeFile(path.join(repoDir, "README.md"), "# stranded waiting test\n", "utf8");
  runGitSync(["add", "."], repoDir);
  runGitSync(["commit", "-m", "init"], repoDir);
  return { tmpRoot, repoDir, dataDir };
}

function buildToolCallResponse(toolName, argsObj, callId = "call_1") {
  return {
    id: `chatcmpl-${callId}`,
    object: "chat.completion",
    model: "mock/test-model",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: callId,
              type: "function",
              function: {
                name: toolName,
                arguments: JSON.stringify(argsObj)
              }
            }
          ]
        },
        finish_reason: "tool_calls"
      }
    ],
    usage: { prompt_tokens: 10, completion_tokens: 5 }
  };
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
          content: text
        },
        finish_reason: "stop"
      }
    ],
    usage: { prompt_tokens: 10, completion_tokens: 5 }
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

async function createDeterministicSwarmGateway(handler) {
  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: [{ id: "mock/test-model", tool_call: true }]
        })
      );
      return;
    }

    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        const parsed = JSON.parse(body);
        const messages = parsed.messages || [];
        const workerName = extractWorkerName(messages);
        const lastMsg = messages[messages.length - 1] || null;
        const result = handler({ workerName, messages, lastMsg });
        const statusCode = result.statusCode || 200;
        res.writeHead(statusCode, { "Content-Type": "application/json" });
        res.end(JSON.stringify(result.body));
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
      })
  };
}

function createUnitRuntime({ tmpDir, env, workers, board = [] }) {
  const nowIso = new Date().toISOString();
  return {
    swarmId: "swarm_unit_stranded",
    title: "Unit Stranded Test",
    status: "running",
    revision: 1,
    workspaceRoot: tmpDir,
    dataDir: tmpDir,
    filePath: path.join(tmpDir, "swarms", "swarm_unit_stranded.json"),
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
        text: "Initial brief"
      },
      ...board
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
    _lastIndexedSummary: null
  };
}

function makeUnitWorker(overrides) {
  return {
    name: "worker",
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
    stepsExecuted: 0,
    wakeups: 0,
    maxWakeups: 6,
    lastSeenSeq: 1,
    waitingOnPeer: null,
    filesRead: [],
    filesModified: [],
    verifyResult: null,
    tokens: { prompt: 0, completion: 0 },
    lastSummary: "",
    error: null,
    inbox: [],
    isRunningTurn: false,
    queuedInScheduler: false,
    ...overrides
  };
}

test("failed rework peer fails waiting verifier, skips deployer with zero calls, and skips worktree merge", async () => {
  const { tmpRoot, repoDir, dataDir } = await initDisposableGitRepo("magpie-stranded-peer-fail-");
  let authorTurnStarts = 0;
  let verifierTurnStarts = 0;
  let deployerCalls = 0;

  const gateway = await createDeterministicSwarmGateway(({ workerName, lastMsg }) => {
    if (workerName === "author") {
      if (lastMsg?.role !== "tool") authorTurnStarts++;
      if (authorTurnStarts === 1) {
        return {
          body: buildToolCallResponse("finish_task", { summary: "Initial draft ready." }, "call_author_1")
        };
      }
      // Rework turn fails with HTTP 500
      return {
        statusCode: 500,
        body: { error: { message: "Simulated upstream gateway 500 during rework" } }
      };
    }

    if (workerName === "verifier") {
      if (lastMsg?.role === "tool") {
        return { body: buildTextResponse("Paused waiting for @author rework.", "text_verifier_wait") };
      }
      verifierTurnStarts++;
      return {
        body: buildToolCallResponse(
          "board_post",
          { to: ["@author"], kind: "fix_request", text: "Please fix edge case before deployment." },
          `call_verifier_fix_${verifierTurnStarts}`
        )
      };
    }

    if (workerName === "deployer") {
      deployerCalls++;
      return {
        body: buildToolCallResponse("finish_task", { summary: "Deployed." }, "call_deployer_1")
      };
    }

    return { body: buildTextResponse("Unexpected worker") };
  });

  try {
    const env = {
      ...process.env,
      PLUGIN_DATA: dataDir,
      MAGPIE_BASE_URL: gateway.baseUrl,
      MAGPIE_API_KEY: "test-key"
    };

    const { swarmId, snapshot } = await startMagpieSwarm(
      {
        title: "Failed Rework Peer DAG Test",
        workspaceRoot: repoDir,
        model: "mock/test-model",
        background: false,
        isolatedWorktree: true,
        autoMergeWorktrees: true,
        workers: [
          { name: "author", role: "author", task: "Implement feature", isolatedWorktree: true },
          { name: "verifier", role: "verifier", task: "Verify feature", dependsOn: ["author"] },
          { name: "deployer", role: "author", task: "Deploy verified feature", dependsOn: ["verifier"] }
        ]
      },
      env
    );

    const byName = Object.fromEntries(snapshot.workers.map((w) => [w.name, w]));
    const liveVerifier = activeSwarms.get(swarmId)?.workerMap.get("verifier");
    assert.equal(snapshot.status, "failed");
    assert.equal(byName.author.status, "failed");
    assert.equal(byName.verifier.status, "failed");
    assert.equal(liveVerifier?.waitingOnPeer, null);
    assert.match(byName.verifier.error || "", /peer "@author" failed/i);
    assert.equal(byName.deployer.status, "failed");
    assert.match(byName.deployer.error || "", /upstream dependency "verifier" failed/i);
    assert.equal(deployerCalls, 0);
    assert.equal(snapshot.worktreeMergeSummary, null);

    const systemNotices = snapshot.board.filter((m) => m.kind === "system");
    assert.ok(
      systemNotices.some((m) => m.text.includes("Worker @verifier failed:") && m.text.includes("@author")),
      `Expected system board notice for @verifier failure, got: ${JSON.stringify(systemNotices)}`
    );
  } finally {
    await gateway.close().catch(() => {});
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("exhausted maxWakeups fails waiting verifier and skips deployer", async () => {
  const { tmpRoot, repoDir, dataDir } = await initDisposableGitRepo("magpie-stranded-maxwakeups-");
  let authorTurns = 0;
  let verifierTurns = 0;
  let deployerCalls = 0;

  const gateway = await createDeterministicSwarmGateway(({ workerName, lastMsg }) => {
    if (workerName === "author") {
      if (lastMsg?.role !== "tool") authorTurns++;
      if (authorTurns === 1) {
        return {
          body: buildToolCallResponse("finish_task", { summary: "Initial draft." }, "call_author_1")
        };
      }
      return {
        body: buildToolCallResponse(
          "finish_task",
          { summary: `Applied rework #${authorTurns - 1}.`, nextMention: "@verifier" },
          `call_author_rework_${authorTurns}`
        )
      };
    }

    if (workerName === "verifier") {
      if (lastMsg?.role === "tool") {
        return { body: buildTextResponse("Waiting for @author rework.", `text_verifier_wait_${verifierTurns}`) };
      }
      verifierTurns++;
      // Always request another fix so verifier hits maxWakeups=1 on its second wait
      return {
        body: buildToolCallResponse(
          "board_post",
          { to: ["@author"], kind: "fix_request", text: `Still failing check #${verifierTurns}.` },
          `call_verifier_fix_${verifierTurns}`
        )
      };
    }

    if (workerName === "deployer") {
      deployerCalls++;
      return {
        body: buildToolCallResponse("finish_task", { summary: "Deployed." }, "call_deployer_1")
      };
    }

    return { body: buildTextResponse("Unexpected worker") };
  });

  try {
    const env = {
      ...process.env,
      PLUGIN_DATA: dataDir,
      MAGPIE_BASE_URL: gateway.baseUrl,
      MAGPIE_API_KEY: "test-key"
    };

    const { swarmId, snapshot } = await startMagpieSwarm(
      {
        title: "Exhausted maxWakeups DAG Test",
        workspaceRoot: repoDir,
        model: "mock/test-model",
        background: false,
        workers: [
          { name: "author", role: "author", task: "Implement feature", maxWakeups: 4 },
          { name: "verifier", role: "verifier", task: "Verify feature", dependsOn: ["author"], maxWakeups: 1 },
          { name: "deployer", role: "author", task: "Deploy verified feature", dependsOn: ["verifier"] }
        ]
      },
      env
    );

    const byName = Object.fromEntries(snapshot.workers.map((w) => [w.name, w]));
    const liveVerifier = activeSwarms.get(swarmId)?.workerMap.get("verifier");
    assert.equal(snapshot.status, "failed");
    assert.equal(byName.author.status, "done");
    assert.equal(byName.verifier.status, "failed");
    assert.equal(liveVerifier?.waitingOnPeer, null);
    assert.equal(byName.verifier.wakeups, 1);
    assert.match(byName.verifier.error || "", /exhausting maxWakeups \(1\/1\)/i);
    assert.equal(byName.deployer.status, "failed");
    assert.match(byName.deployer.error || "", /upstream dependency "verifier" failed/i);
    assert.equal(deployerCalls, 0);

    const systemNotices = snapshot.board.filter((m) => m.kind === "system");
    assert.ok(
      systemNotices.some((m) => m.text.includes("Worker @verifier failed:") && m.text.includes("maxWakeups")),
      `Expected system board notice for @verifier maxWakeups exhaustion, got: ${JSON.stringify(systemNotices)}`
    );
  } finally {
    await gateway.close().catch(() => {});
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("healthy rework peer still reawakens waiting verifier and completes downstream deployer", async () => {
  const { tmpRoot, repoDir, dataDir } = await initDisposableGitRepo("magpie-stranded-healthy-");
  let authorTurns = 0;
  let verifierTurns = 0;
  let deployerCalls = 0;

  const gateway = await createDeterministicSwarmGateway(({ workerName, lastMsg }) => {
    if (workerName === "author") {
      if (lastMsg?.role !== "tool") authorTurns++;
      if (authorTurns === 1) {
        return {
          body: buildToolCallResponse("finish_task", { summary: "Initial draft." }, "call_author_1")
        };
      }
      return {
        body: buildToolCallResponse(
          "finish_task",
          { summary: "Applied requested fix.", nextMention: "@verifier" },
          "call_author_2"
        )
      };
    }

    if (workerName === "verifier") {
      if (lastMsg?.role === "tool") {
        return { body: buildTextResponse("Waiting for @author to fix.", "text_verifier_wait") };
      }
      verifierTurns++;
      if (verifierTurns === 1) {
        return {
          body: buildToolCallResponse(
            "board_post",
            { to: ["@author"], kind: "fix_request", text: "Fix minor lint issue." },
            "call_verifier_fix_1"
          )
        };
      }
      return {
        body: buildToolCallResponse("finish_task", { summary: "Re-verified and approved." }, "call_verifier_done")
      };
    }

    if (workerName === "deployer") {
      deployerCalls++;
      return {
        body: buildToolCallResponse("finish_task", { summary: "Deployed successfully." }, "call_deployer_1")
      };
    }

    return { body: buildTextResponse("Unexpected worker") };
  });

  try {
    const env = {
      ...process.env,
      PLUGIN_DATA: dataDir,
      MAGPIE_BASE_URL: gateway.baseUrl,
      MAGPIE_API_KEY: "test-key"
    };

    const { snapshot } = await startMagpieSwarm(
      {
        title: "Healthy Rework DAG Test",
        workspaceRoot: repoDir,
        model: "mock/test-model",
        background: false,
        workers: [
          { name: "author", role: "author", task: "Implement feature" },
          { name: "verifier", role: "verifier", task: "Verify feature", dependsOn: ["author"] },
          { name: "deployer", role: "author", task: "Deploy verified feature", dependsOn: ["verifier"] }
        ]
      },
      env
    );

    const byName = Object.fromEntries(snapshot.workers.map((w) => [w.name, w]));
    assert.equal(snapshot.status, "completed");
    assert.equal(byName.author.status, "done");
    assert.equal(byName.verifier.status, "done");
    assert.equal(byName.verifier.wakeups, 1);
    assert.equal(byName.deployer.status, "done");
    assert.equal(deployerCalls, 1);
  } finally {
    await gateway.close().catch(() => {});
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("finalizeSwarmIfIdle records distinct failure reasons for missing peer, unknown peer, stopped peer, and mutual deadlock", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-stranded-edge-cases-"));
  const env = { ...process.env, PLUGIN_DATA: tmpDir };

  try {
    // 1. Missing waitingOnPeer, unknown waitingOnPeer, stopped peer, and downstream pending worker
    const stoppedPeer = makeUnitWorker({ name: "peer_stopped", status: "stopped" });
    const wMissing = makeUnitWorker({ name: "w_missing", status: "waiting", waitingOnPeer: null });
    const wUnknown = makeUnitWorker({ name: "w_unknown", status: "waiting", waitingOnPeer: "ghost_peer" });
    const wStopped = makeUnitWorker({ name: "w_stopped", status: "waiting", waitingOnPeer: "peer_stopped" });
    const wDownstream = makeUnitWorker({
      name: "w_downstream",
      status: "pending",
      dependsOn: ["w_stopped"]
    });

    const rt1 = createUnitRuntime({
      tmpDir,
      env,
      workers: [stoppedPeer, wMissing, wUnknown, wStopped, wDownstream]
    });
    await finalizeSwarmIfIdle(rt1);

    assert.equal(rt1.status, "failed");
    assert.equal(wMissing.status, "failed");
    assert.equal(wMissing.waitingOnPeer, null);
    assert.match(wMissing.error || "", /no waiting peer/i);

    assert.equal(wUnknown.status, "failed");
    assert.equal(wUnknown.waitingOnPeer, null);
    assert.match(wUnknown.error || "", /peer "@ghost_peer" does not exist/i);

    assert.equal(wStopped.status, "failed");
    assert.equal(wStopped.waitingOnPeer, null);
    assert.match(wStopped.error || "", /peer "@peer_stopped" was stopped/i);

    assert.equal(wDownstream.status, "failed");
    assert.match(wDownstream.error || "", /upstream dependency "w_stopped" failed/i);

    // Ensure all three stranded workers produced distinct error messages and system board entries
    assert.equal(new Set([wMissing.error, wUnknown.error, wStopped.error]).size, 3);
    const sysTexts1 = rt1.board.filter((m) => m.kind === "system").map((m) => m.text);
    assert.ok(sysTexts1.some((t) => t.includes("Worker @w_missing failed:")));
    assert.ok(sysTexts1.some((t) => t.includes("Worker @w_unknown failed:")));
    assert.ok(sysTexts1.some((t) => t.includes("Worker @w_stopped failed:")));

    // 2. Mutual waiting deadlock between two workers
    const wA = makeUnitWorker({ name: "alpha", status: "waiting", waitingOnPeer: "beta" });
    const wB = makeUnitWorker({ name: "beta", status: "waiting", waitingOnPeer: "alpha" });
    const wAfter = makeUnitWorker({ name: "gamma", status: "pending", dependsOn: ["alpha"] });

    const rt2 = createUnitRuntime({
      tmpDir,
      env,
      workers: [wA, wB, wAfter]
    });
    await finalizeSwarmIfIdle(rt2);

    assert.equal(rt2.status, "failed");
    assert.equal(wA.status, "failed");
    assert.equal(wB.status, "failed");
    assert.equal(wA.waitingOnPeer, null);
    assert.equal(wB.waitingOnPeer, null);
    assert.match(wA.error || "", /mutual waiting deadlock with peer "@beta"/i);
    assert.match(wB.error || "", /mutual waiting deadlock with peer "@alpha"/i);
    assert.equal(wAfter.status, "failed");
    assert.match(wAfter.error || "", /upstream dependency "alpha" failed/i);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

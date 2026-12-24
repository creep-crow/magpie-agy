import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runCli } from "./cli.mjs";
import { MagpieMcpServer } from "./mcp-server.mjs";
import {
  getActiveSwarmIds,
  getMagpieSwarmLiveMeta,
  getMagpieSwarmSnapshot,
  postToMagpieSwarm,
  retryFailedWorkers,
  startMagpieSwarm,
  stopMagpieSwarm,
} from "./swarm-engine.mjs";
import { cleanupSwarmWorktrees, createWorkerWorktree } from "./worktree-manager.mjs";

const TEST_MODEL_ID = "openai/mock-retry-model";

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
              display_name: "Mock Retry Model",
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
          res.end(JSON.stringify({ error: { message: outcome.errorMessage || "Transient upstream failure" } }));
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
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(
    `Timed out waiting for swarm ${swarmId} to reach ${Array.from(allowed).join("|")} (last status: ${lastSnap?.status})`,
  );
}

test("Probe P7: retryFailedWorkers recovers failed_worker without re-running done_worker and finishes completed", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-retry-p7-"));
  let releaseRetryTurn = null;
  const gateway = await createMockSwarmGateway(async ({ workerName, callNumber }) => {
    if (workerName === "failed_worker" && callNumber === 1) {
      return { statusCode: 500, errorMessage: "Simulated HTTP 500 on first attempt" };
    }
    if (workerName === "failed_worker" && callNumber === 2) {
      await new Promise((resolve) => {
        releaseRetryTurn = resolve;
      });
    }
    return `Done ${workerName} #${callNumber}`;
  });
  const env = { ...process.env, PLUGIN_DATA: tmpDir };

  try {
    const { swarmId, snapshot: snap1 } = await startMagpieSwarm(
      {
        title: "Probe P7 Retry Test",
        model: TEST_MODEL_ID,
        endpoint: "chat",
        workspaceRoot: tmpDir,
        background: false,
        inheritWorkspaceRules: false,
        configOverrides: { baseUrl: gateway.baseUrl, apiKey: "test-key" },
        workers: [
          { name: "done_worker", role: "author", task: "Succeed immediately." },
          { name: "failed_worker", role: "author", task: "Fail once then succeed on retry." },
        ],
      },
      env,
    );

    assert.equal(snap1.status, "failed");
    assert.equal(gateway.getCalls("done_worker"), 1);
    assert.equal(gateway.getCalls("failed_worker"), 1);
    const failedBefore = snap1.workers.find((w) => w.name === "failed_worker");
    assert.equal(failedBefore.status, "failed");
    assert.ok(failedBefore.error, "Expected error on failed_worker before retry");

    // Retry failed workers with an optional board note
    const retrySnap = await retryFailedWorkers(swarmId, { text: "Upstream gateway recovered; please retry." }, env);
    assert.equal(retrySnap.status, "running");
    const doneDuringRetry = retrySnap.workers.find((w) => w.name === "done_worker");
    assert.equal(doneDuringRetry.status, "done");
    const failedDuringRetry = retrySnap.workers.find((w) => w.name === "failed_worker");
    assert.equal(failedDuringRetry.status, "working");
    assert.equal(failedDuringRetry.error, null);

    releaseRetryTurn?.();
    const snap2 = await waitForSwarmStatus(swarmId, env, ["completed", "failed"]);
    assert.equal(snap2.status, "completed");
    assert.equal(gateway.getCalls("done_worker"), 1, "done_worker must execute zero extra turns on retry");
    assert.equal(gateway.getCalls("failed_worker"), 2, "failed_worker must execute retry turn");

    const failedAfter = snap2.workers.find((w) => w.name === "failed_worker");
    assert.equal(failedAfter.status, "done");
    assert.equal(failedAfter.error, null);

    // Verify system board entry and optional coordinator note were recorded
    const sysRetryMsg = snap2.board.find(
      (m) =>
        m.from === "system" && m.kind === "system" && m.text.includes("@failed_worker") && m.text.includes("Retrying"),
    );
    assert.ok(sysRetryMsg, "Expected system board message naming retried worker");
    const noteMsg = snap2.board.find((m) => m.from === "coordinator" && m.text.includes("Upstream gateway recovered"));
    assert.ok(noteMsg, "Expected optional coordinator retry note on board");
  } finally {
    releaseRetryTurn?.();
    await gateway.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("Broadcast @all on failed swarm records message without waking done_worker, while explicit @done_worker still wakes", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-retry-broadcast-"));
  const gateway = await createMockSwarmGateway(({ workerName, callNumber }) => {
    if (workerName === "failed_worker") {
      return { statusCode: 500, errorMessage: "Persistent 500" };
    }
    return `Done ${workerName} #${callNumber}`;
  });
  const env = { ...process.env, PLUGIN_DATA: tmpDir };

  try {
    const { swarmId, snapshot: snap1 } = await startMagpieSwarm(
      {
        title: "Broadcast Guard Test",
        model: TEST_MODEL_ID,
        endpoint: "chat",
        workspaceRoot: tmpDir,
        background: false,
        inheritWorkspaceRules: false,
        configOverrides: { baseUrl: gateway.baseUrl, apiKey: "test-key" },
        workers: [
          { name: "done_worker", role: "author", task: "Succeed." },
          { name: "failed_worker", role: "author", task: "Fail." },
        ],
      },
      env,
    );

    assert.equal(snap1.status, "failed");
    assert.equal(gateway.getCalls("done_worker"), 1);
    assert.equal(gateway.getCalls("failed_worker"), 1);

    // 1. Broadcast @all on failed swarm must NOT wake done_worker
    const afterBroadcast = await postToMagpieSwarm(
      swarmId,
      { from: "coordinator", to: ["@all"], kind: "message", text: "Status note to everyone." },
      env,
    );
    assert.equal(afterBroadcast.status, "failed");
    assert.ok(
      afterBroadcast.board.some((m) => m.text === "Status note to everyone."),
      "Broadcast message must still be recorded on board",
    );
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(gateway.getCalls("done_worker"), 1, "@all on failed swarm must not wake done_worker");
    assert.equal(gateway.getCalls("failed_worker"), 1);

    // 2. Explicit @done_worker mention on failed swarm MUST still wake done_worker
    await postToMagpieSwarm(
      swarmId,
      { from: "coordinator", to: ["@done_worker"], kind: "message", text: "Please do a follow-up check." },
      env,
    );
    const afterExplicit = await waitForSwarmStatus(swarmId, env, ["failed", "completed"]);
    assert.equal(afterExplicit.status, "failed"); // failed_worker is still failed
    assert.equal(gateway.getCalls("done_worker"), 2, "Explicit @done_worker mention must wake done_worker");
    assert.equal(gateway.getCalls("failed_worker"), 1, "failed_worker must remain untouched");
  } finally {
    await gateway.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("Broadcast @all on a completed swarm preserves existing wakeup behavior", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-retry-completed-all-"));
  const gateway = await createMockSwarmGateway(({ workerName, callNumber }) => {
    return `Done ${workerName} #${callNumber}`;
  });
  const env = { ...process.env, PLUGIN_DATA: tmpDir };

  try {
    const { swarmId, snapshot: snap1 } = await startMagpieSwarm(
      {
        title: "Completed Broadcast Test",
        model: TEST_MODEL_ID,
        endpoint: "chat",
        workspaceRoot: tmpDir,
        background: false,
        inheritWorkspaceRules: false,
        configOverrides: { baseUrl: gateway.baseUrl, apiKey: "test-key" },
        workers: [{ name: "worker_a", role: "author", task: "Do work." }],
      },
      env,
    );

    assert.equal(snap1.status, "completed");
    assert.equal(gateway.getCalls("worker_a"), 1);

    await postToMagpieSwarm(
      swarmId,
      { from: "coordinator", to: ["@all"], kind: "message", text: "Follow up on completed swarm." },
      env,
    );
    const snap2 = await waitForSwarmStatus(swarmId, env, "completed");
    assert.equal(snap2.status, "completed");
    assert.equal(gateway.getCalls("worker_a"), 2, "@all on completed swarm must still wake done worker");
  } finally {
    await gateway.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("Retrying a failed upstream worker resets cascaded downstream dependents to pending and runs them once upstream completes", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-retry-dag-"));
  const executionOrder = [];
  let releaseUpstreamRetry = null;
  const gateway = await createMockSwarmGateway(async ({ workerName, callNumber }) => {
    executionOrder.push(`${workerName}#${callNumber}`);
    if (workerName === "upstream" && callNumber === 1) {
      return { statusCode: 500, errorMessage: "Transient upstream 500" };
    }
    if (workerName === "upstream" && callNumber === 2) {
      await new Promise((resolve) => {
        releaseUpstreamRetry = resolve;
      });
    }
    return `Done ${workerName} #${callNumber}`;
  });
  const env = { ...process.env, PLUGIN_DATA: tmpDir };

  try {
    const { swarmId, snapshot: snap1 } = await startMagpieSwarm(
      {
        title: "DAG Cascade Retry Test",
        model: TEST_MODEL_ID,
        endpoint: "chat",
        workspaceRoot: tmpDir,
        background: false,
        inheritWorkspaceRules: false,
        configOverrides: { baseUrl: gateway.baseUrl, apiKey: "test-key" },
        workers: [
          { name: "done_peer", role: "researcher", task: "Independent work." },
          { name: "upstream", role: "author", task: "Upstream work." },
          { name: "downstream", role: "verifier", dependsOn: ["upstream"], task: "Downstream verification." },
          { name: "finalizer", role: "author", dependsOn: ["downstream"], task: "Final step." },
        ],
      },
      env,
    );

    assert.equal(snap1.status, "failed");
    assert.equal(snap1.workers.find((w) => w.name === "done_peer").status, "done");
    assert.equal(snap1.workers.find((w) => w.name === "upstream").status, "failed");
    assert.equal(snap1.workers.find((w) => w.name === "downstream").status, "failed");
    assert.equal(snap1.workers.find((w) => w.name === "finalizer").status, "failed");
    assert.equal(gateway.getCalls("downstream"), 0);
    assert.equal(gateway.getCalls("finalizer"), 0);

    // Retry only specifying upstream: downstream & finalizer must be reset to pending and run automatically
    const retrySnap = await retryFailedWorkers(swarmId, { workers: ["upstream"] }, env);
    assert.equal(retrySnap.status, "running");
    assert.equal(retrySnap.workers.find((w) => w.name === "done_peer").status, "done");
    assert.equal(retrySnap.workers.find((w) => w.name === "upstream").status, "working");
    assert.equal(retrySnap.workers.find((w) => w.name === "downstream").status, "pending");
    assert.equal(retrySnap.workers.find((w) => w.name === "downstream").error, null);
    assert.equal(retrySnap.workers.find((w) => w.name === "finalizer").status, "pending");
    assert.equal(retrySnap.workers.find((w) => w.name === "finalizer").error, null);
    assert.equal(gateway.getCalls("downstream"), 0, "downstream must not start before upstream finishes");

    const sysMsg = retrySnap.board.find(
      (m) =>
        m.from === "system" &&
        m.kind === "system" &&
        m.text.includes("@upstream") &&
        m.text.includes("@downstream") &&
        m.text.includes("@finalizer"),
    );
    assert.ok(sysMsg, "System board entry must name retried worker and reset downstream dependents");

    releaseUpstreamRetry?.();
    const snap2 = await waitForSwarmStatus(swarmId, env, ["completed", "failed"]);
    assert.equal(snap2.status, "completed");
    assert.equal(gateway.getCalls("done_peer"), 1, "done_peer must not re-run");
    assert.equal(gateway.getCalls("upstream"), 2);
    assert.equal(gateway.getCalls("downstream"), 1);
    assert.equal(gateway.getCalls("finalizer"), 1);

    const up2Idx = executionOrder.indexOf("upstream#2");
    const down1Idx = executionOrder.indexOf("downstream#1");
    const fin1Idx = executionOrder.indexOf("finalizer#1");
    assert.ok(
      up2Idx !== -1 && down1Idx > up2Idx && fin1Idx > down1Idx,
      `Expected DAG order, got: ${executionOrder.join(" -> ")}`,
    );
  } finally {
    releaseUpstreamRetry?.();
    await gateway.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("retryFailedWorkers grants extra wakeup budget when retried worker has existing actor at maxWakeups", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-retry-maxwakeups-"));
  const gateway = await createMockSwarmGateway(({ workerName, callNumber }) => {
    if (workerName === "flaky" && callNumber === 2) {
      // Fail on the 1st wakeup (which exhausts maxWakeups=1)
      return { statusCode: 500, errorMessage: "Failed during wakeup #1" };
    }
    return `Done ${workerName} #${callNumber}`;
  });
  const env = { ...process.env, PLUGIN_DATA: tmpDir };

  try {
    const { swarmId, snapshot: snap1 } = await startMagpieSwarm(
      {
        title: "MaxWakeups Retry Test",
        model: TEST_MODEL_ID,
        endpoint: "chat",
        workspaceRoot: tmpDir,
        background: false,
        inheritWorkspaceRules: false,
        configOverrides: { baseUrl: gateway.baseUrl, apiKey: "test-key" },
        workers: [{ name: "flaky", role: "author", maxWakeups: 1, task: "Initial work." }],
      },
      env,
    );
    assert.equal(snap1.status, "completed");
    assert.equal(gateway.getCalls("flaky"), 1);

    // Trigger wakeup #1 (hits maxWakeups=1 and fails with HTTP 500)
    await postToMagpieSwarm(
      swarmId,
      { from: "coordinator", to: ["@flaky"], kind: "message", text: "Trigger wakeup 1." },
      env,
    );
    const failedSnap = await waitForSwarmStatus(swarmId, env, "failed");
    const flakyFailed = failedSnap.workers.find((w) => w.name === "flaky");
    assert.equal(flakyFailed.status, "failed");
    assert.equal(flakyFailed.wakeups, 1);

    // Retry must grant extra wakeup budget (beyond maxWakeups=1) and succeed
    await retryFailedWorkers(swarmId, {}, env);
    const recoveredSnap = await waitForSwarmStatus(swarmId, env, ["completed", "failed"]);
    assert.equal(recoveredSnap.status, "completed");
    assert.equal(gateway.getCalls("flaky"), 3);
    const flakyRecovered = recoveredSnap.workers.find((w) => w.name === "flaky");
    assert.equal(flakyRecovered.status, "done");
    assert.equal(flakyRecovered.wakeups, 2);
  } finally {
    await gateway.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("retryFailedWorkers guardrails: rejects stopped swarms, disk-only swarms, non-failed workers, and blocked downstream-only retries", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-retry-guards-"));
  const gateway = await createMockSwarmGateway(({ workerName }) => {
    if (workerName === "upstream") {
      return { statusCode: 500, errorMessage: "Always fail" };
    }
    return `Done ${workerName}`;
  });
  const env = { ...process.env, PLUGIN_DATA: tmpDir };

  try {
    // 1. Disk-only swarm (no live runtime)
    const swarmsDir = path.join(tmpDir, "swarms");
    await fsp.mkdir(swarmsDir, { recursive: true });
    await fsp.writeFile(
      path.join(swarmsDir, "swarm_disk_only.json"),
      JSON.stringify({
        swarmId: "swarm_disk_only",
        title: "Disk Only Failed Swarm",
        status: "failed",
        revision: 1,
        workspaceRoot: tmpDir,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        board: [],
        workers: [{ name: "w1", role: "author", phase: 0, dependsOn: [], status: "failed", error: "boom" }],
      }),
      "utf8",
    );

    await assert.rejects(
      () => retryFailedWorkers("swarm_disk_only", {}, env),
      /live retry requires an active swarm runtime/i,
    );

    // 2. Live failed swarm with upstream -> downstream and done peer
    const { swarmId } = await startMagpieSwarm(
      {
        title: "Guardrail Swarm",
        model: TEST_MODEL_ID,
        endpoint: "chat",
        workspaceRoot: tmpDir,
        background: false,
        inheritWorkspaceRules: false,
        configOverrides: { baseUrl: gateway.baseUrl, apiKey: "test-key" },
        workers: [
          { name: "ok_worker", role: "author", task: "Succeed." },
          { name: "upstream", role: "author", task: "Fail." },
          { name: "downstream", role: "verifier", dependsOn: ["upstream"], task: "Verify." },
        ],
      },
      env,
    );

    // Cannot retry a done worker
    await assert.rejects(
      () => retryFailedWorkers(swarmId, { workers: ["ok_worker"] }, env),
      /only failed workers can be retried/i,
    );

    // Cannot retry downstream while upstream is still failed and excluded
    await assert.rejects(
      () => retryFailedWorkers(swarmId, { workers: ["downstream"] }, env),
      /upstream dependency "@upstream"/i,
    );

    // Stop the swarm -> retry must be rejected
    await stopMagpieSwarm(swarmId, env);
    await assert.rejects(() => retryFailedWorkers(swarmId, {}, env), /Cannot retry stopped swarm/i);
  } finally {
    await gateway.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("MCP magpie_swarm_control supports action='retry' and guides operators on @all broadcast to failed swarm", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-retry-mcp-"));
  const prevPluginData = process.env.PLUGIN_DATA;
  process.env.PLUGIN_DATA = tmpDir;

  let releaseRetryTurn = null;
  const gateway = await createMockSwarmGateway(async ({ workerName, callNumber }) => {
    if (workerName === "failed_worker" && callNumber === 1) {
      return { statusCode: 500, errorMessage: "Transient 500" };
    }
    if (workerName === "failed_worker" && callNumber === 2) {
      // Hold briefly so immediate snapshot shows working
      await new Promise((resolve) => {
        releaseRetryTurn = resolve;
      });
      return "Recovered after retry";
    }
    return `Done ${workerName} #${callNumber}`;
  });

  try {
    const mcp = new MagpieMcpServer();
    const { swarmId } = await startMagpieSwarm(
      {
        title: "MCP Retry Control Test",
        model: TEST_MODEL_ID,
        endpoint: "chat",
        workspaceRoot: tmpDir,
        background: false,
        inheritWorkspaceRules: false,
        configOverrides: { baseUrl: gateway.baseUrl, apiKey: "test-key" },
        workers: [
          { name: "done_worker", role: "author", task: "Done." },
          { name: "failed_worker", role: "author", task: "Fail once." },
        ],
      },
      process.env,
    );

    // 1. action="send" with @all on failed swarm explains retry should be used and does not wake done_worker
    const sendRes = await mcp.handleToolCall("magpie_swarm_control", {
      action: "send",
      swarmId,
      to: "@all",
      text: "Checking in on failed swarm.",
    });
    assert.match(sendRes.text, /action:\s*"retry"/i);
    assert.equal(sendRes.structuredContent.swarm.status, "failed");
    assert.equal(gateway.getCalls("done_worker"), 1);

    // 2. action="retry" returns updated snapshot showing retried worker running and done_worker unchanged
    const retryRes = await mcp.handleToolCall("magpie_swarm_control", {
      action: "retry",
      swarmId,
      workers: ["failed_worker"],
      text: "Retry via MCP control.",
    });
    const retrySwarm = retryRes.structuredContent.swarm;
    assert.equal(retrySwarm.status, "running");
    assert.equal(retrySwarm.workers.find((w) => w.name === "done_worker").status, "done");
    assert.equal(retrySwarm.workers.find((w) => w.name === "failed_worker").status, "working");
    assert.equal(retrySwarm.workers.find((w) => w.name === "failed_worker").error, null);

    // Release held turn and verify completion
    releaseRetryTurn?.();
    const finalSnap = await waitForSwarmStatus(swarmId, process.env, ["completed", "failed"]);
    assert.equal(finalSnap.status, "completed");
    assert.equal(gateway.getCalls("done_worker"), 1);
    assert.equal(gateway.getCalls("failed_worker"), 2);
  } finally {
    releaseRetryTurn?.();
    if (prevPluginData === undefined) {
      delete process.env.PLUGIN_DATA;
    } else {
      process.env.PLUGIN_DATA = prevPluginData;
    }
    await gateway.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("Subset retry via options.workers only runs targeted failed workers and leaves unselected failed workers failed", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-retry-subset-"));
  const gateway = await createMockSwarmGateway(({ workerName, callNumber }) => {
    if ((workerName === "fail_a" || workerName === "fail_b") && callNumber === 1) {
      return { statusCode: 500, errorMessage: `Transient failure on ${workerName}` };
    }
    return `Done ${workerName} #${callNumber}`;
  });
  const env = { ...process.env, PLUGIN_DATA: tmpDir };

  try {
    const { swarmId, snapshot: snap1 } = await startMagpieSwarm(
      {
        title: "Subset Retry Test",
        model: TEST_MODEL_ID,
        endpoint: "chat",
        workspaceRoot: tmpDir,
        background: false,
        inheritWorkspaceRules: false,
        configOverrides: { baseUrl: gateway.baseUrl, apiKey: "test-key" },
        workers: [
          { name: "done_w", role: "author", task: "Done." },
          { name: "fail_a", role: "author", task: "Fail A." },
          { name: "fail_b", role: "author", task: "Fail B." },
        ],
      },
      env,
    );

    assert.equal(snap1.status, "failed");
    assert.equal(gateway.getCalls("done_w"), 1);
    assert.equal(gateway.getCalls("fail_a"), 1);
    assert.equal(gateway.getCalls("fail_b"), 1);

    // Retry only fail_a -> fail_a becomes done, fail_b remains failed, done_w stays untouched
    await retryFailedWorkers(swarmId, { workers: ["@fail_a"] }, env);
    const snapMid = await waitForSwarmStatus(swarmId, env, ["failed", "completed"]);
    assert.equal(snapMid.status, "failed");
    assert.equal(snapMid.workers.find((w) => w.name === "done_w").status, "done");
    assert.equal(snapMid.workers.find((w) => w.name === "fail_a").status, "done");
    assert.equal(snapMid.workers.find((w) => w.name === "fail_b").status, "failed");
    assert.equal(gateway.getCalls("done_w"), 1);
    assert.equal(gateway.getCalls("fail_a"), 2);
    assert.equal(gateway.getCalls("fail_b"), 1);

    // Now retry remaining failed worker (default all failed) -> swarm completes
    await retryFailedWorkers(swarmId, {}, env);
    const snapEnd = await waitForSwarmStatus(swarmId, env, ["completed", "failed"]);
    assert.equal(snapEnd.status, "completed");
    assert.equal(gateway.getCalls("done_w"), 1);
    assert.equal(gateway.getCalls("fail_a"), 2);
    assert.equal(gateway.getCalls("fail_b"), 2);
  } finally {
    await gateway.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("stopMagpieSwarm right as a retried worker creates its worktree drains and cleans up worktree and branch", async () => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-retry-stop-wt-"));
  const repoDir = path.join(tmpRoot, "repo");
  const dataDir = path.join(tmpRoot, "data");
  await fsp.mkdir(repoDir, { recursive: true });
  await fsp.mkdir(dataDir, { recursive: true });

  const runGit = (args) =>
    execFileSync("git", args, {
      cwd: repoDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();

  runGit(["init"]);
  runGit(["config", "user.email", "test@magpie.local"]);
  runGit(["config", "user.name", "Magpie Test"]);
  runGit(["config", "core.autocrlf", "false"]);
  await fsp.writeFile(path.join(repoDir, "README.md"), "# retry stop test\n", "utf8");
  runGit(["add", "."]);
  runGit(["commit", "-m", "init"]);

  const createDeferred = () => {
    let resolve;
    const promise = new Promise((res) => {
      resolve = res;
    });
    return { promise, resolve };
  };

  let worktreeAttempts = 0;
  let createdWorktreePath = null;
  const worktreeCreatedOnRetry = createDeferred();
  const releaseRetryWorktree = createDeferred();

  const gateway = await createMockSwarmGateway(({ workerName }) => `Completed @${workerName}.`);
  const env = { ...process.env, PLUGIN_DATA: dataDir };

  try {
    const { swarmId, snapshot: failedSnap } = await startMagpieSwarm(
      {
        title: "Retry Immediate Stop Worktree Cleanup Test",
        model: TEST_MODEL_ID,
        endpoint: "chat",
        workspaceRoot: repoDir,
        allowWrite: true,
        isolatedWorktree: true,
        background: false,
        inheritWorkspaceRules: false,
        configOverrides: { baseUrl: gateway.baseUrl, apiKey: "test-key" },
        workers: [
          { name: "done_w", role: "author", task: "Complete normally.", allowWrite: false, isolatedWorktree: false },
          {
            name: "retry_wt",
            role: "author",
            task: "Create worktree on retry.",
            allowWrite: true,
            isolatedWorktree: true,
          },
        ],
        _createWorkerWorktree: async (args) => {
          worktreeAttempts++;
          if (worktreeAttempts === 1) {
            throw new Error("Transient worktree creation failure");
          }
          const wt = await createWorkerWorktree(args);
          createdWorktreePath = wt.worktreePath;
          worktreeCreatedOnRetry.resolve();
          await releaseRetryWorktree.promise;
          return wt;
        },
      },
      env,
    );

    assert.equal(failedSnap.status, "failed");
    assert.equal(worktreeAttempts, 1);
    assert.equal(gateway.getCalls("done_w"), 1);
    assert.equal(gateway.getCalls("retry_wt"), 0);
    assert.equal(failedSnap.workers.find((w) => w.name === "retry_wt").worktreePath, null);

    // Trigger retry -> worker creates its worktree on attempt 2
    await retryFailedWorkers(swarmId, { workers: ["retry_wt"] }, env);
    await worktreeCreatedOnRetry.promise;
    assert.ok(createdWorktreePath && fs.existsSync(createdWorktreePath));

    // Immediately stop while retry_wt is finishing worktree creation, then release the hook
    const stopPromise = stopMagpieSwarm(swarmId, env, { cleanupWorktrees: true });
    releaseRetryWorktree.resolve();
    const stopped = await stopPromise;

    assert.equal(stopped.status, "stopped");
    assert.equal(stopped.worktreesCleanedUp, true);
    assert.deepEqual(stopped.worktreeCleanupErrors, []);
    assert.equal(stopped.workers.find((w) => w.name === "done_w").status, "done");
    assert.equal(stopped.workers.find((w) => w.name === "retry_wt").status, "stopped");
    assert.equal(stopped.workers.find((w) => w.name === "retry_wt").worktreePath, null);
    assert.equal(gateway.getCalls("done_w"), 1);
    assert.equal(gateway.getCalls("retry_wt"), 0);

    // Verify worktree directory, parent folder, git worktree list, and swarm branches are all cleaned up
    assert.equal(fs.existsSync(createdWorktreePath), false);
    assert.equal(fs.existsSync(path.join(dataDir, "worktrees", swarmId)), false);
    const remainingBranches = runGit(["branch", "--list", "magpie-swarm/*"])
      .split(/\r?\n/)
      .map((line) => line.replace(/^\*?\s+/, "").trim())
      .filter(Boolean);
    assert.deepEqual(remainingBranches, []);
    const remainingWorktrees = runGit(["worktree", "list", "--porcelain"])
      .split(/\r?\n/)
      .filter((line) => line.startsWith("worktree "));
    assert.equal(remainingWorktrees.length, 1);

    // Verify persisted snapshot on disk matches
    const diskSnap = JSON.parse(await fsp.readFile(path.join(dataDir, "swarms", `${swarmId}.json`), "utf8"));
    assert.equal(diskSnap.status, "stopped");
    assert.equal(diskSnap.worktreesCleanedUp, true);
    assert.deepEqual(diskSnap.worktreeCleanupErrors, []);
    assert.equal(diskSnap.workers.find((w) => w.name === "retry_wt").worktreePath, null);
  } finally {
    releaseRetryWorktree.resolve();
    await gateway.close();
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("canRetryLive reflects live recoverable vs disk-only failed swarms, and magpie_ui_retry_swarm recovers live failed swarms", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-ui-retry-"));
  const prevPluginData = process.env.PLUGIN_DATA;
  process.env.PLUGIN_DATA = tmpDir;

  let releaseRetryTurn = null;
  const gateway = await createMockSwarmGateway(async ({ workerName, callNumber }) => {
    if (workerName === "api" && callNumber === 1) {
      return { statusCode: 500, errorMessage: "TypeScript compile failed in src/routes.ts" };
    }
    if (workerName === "api" && callNumber === 2) {
      await new Promise((resolve) => {
        releaseRetryTurn = resolve;
      });
    }
    return `Done ${workerName} #${callNumber}`;
  });

  try {
    const { swarmId, snapshot: failedSnap } = await startMagpieSwarm(
      {
        title: "UI Retry Tool Test",
        model: TEST_MODEL_ID,
        endpoint: "chat",
        workspaceRoot: tmpDir,
        background: false,
        inheritWorkspaceRules: false,
        configOverrides: { baseUrl: gateway.baseUrl, apiKey: "test-key" },
        workers: [
          { name: "schema", role: "author", task: "Write schema." },
          { name: "api", role: "author", dependsOn: ["schema"], task: "Build API." },
          { name: "tests", role: "verifier", dependsOn: ["api"], task: "Verify API." },
        ],
      },
      process.env,
    );

    assert.equal(failedSnap.status, "failed");
    assert.equal(failedSnap.canRetryLive, true, "Live failed swarm snapshot must report canRetryLive=true");

    // getMagpieSwarmSnapshot for recently settled recoverable failed swarm must still report canRetryLive=true
    const fetchedLive = await getMagpieSwarmSnapshot(swarmId, process.env);
    assert.equal(fetchedLive.canRetryLive, true);

    const mcp = new MagpieMcpServer();

    // Posting @all to a failed swarm via magpie_ui_post_message must return deliveryWarning=true
    const warnRes = await mcp.handleToolCall("magpie_ui_post_message", {
      swarmId,
      to: ["@all"],
      kind: "message",
      text: "Please check status",
    });
    assert.equal(warnRes.structuredContent.deliveryWarning, true);
    assert.ok(
      typeof warnRes.structuredContent.deliveryWarningMessage === "string" &&
        warnRes.structuredContent.deliveryWarningMessage.includes("@all"),
      "Expected structured deliveryWarningMessage explaining @all non-delivery",
    );
    assert.equal(warnRes.structuredContent.swarm.canRetryLive, true);

    // Retry via app-only magpie_ui_retry_swarm tool
    const retryRes = await mcp.handleToolCall("magpie_ui_retry_swarm", {
      swarmId,
      workers: ["api"],
      text: "Retrying @api from Swarm Board",
    });
    assert.equal(retryRes.structuredContent.swarm.status, "running");
    assert.equal(retryRes.structuredContent.swarm.canRetryLive, false);
    assert.equal(retryRes.structuredContent.swarm.workers.find((w) => w.name === "schema").status, "done");
    assert.equal(retryRes.structuredContent.swarm.workers.find((w) => w.name === "tests").status, "pending");

    releaseRetryTurn?.();
    const doneSnap = await waitForSwarmStatus(swarmId, process.env, ["completed", "failed"]);
    assert.equal(doneSnap.status, "completed");
    assert.equal(doneSnap.canRetryLive, false);
    assert.equal(gateway.getCalls("schema"), 1, "Completed worker @schema must not re-run");
    assert.equal(gateway.getCalls("api"), 2, "Failed worker @api must re-run once");
    assert.equal(gateway.getCalls("tests"), 1, "Cascade-failed downstream @tests must run once @api succeeds");

    // Disk-only failed swarm must report canRetryLive=false even if disk JSON had stale canRetryLive=true
    const diskOnlyId = "disk-only-failed-swarm";
    const swarmsDir = path.join(tmpDir, "swarms");
    await fsp.mkdir(swarmsDir, { recursive: true });
    await fsp.writeFile(
      path.join(swarmsDir, `${diskOnlyId}.json`),
      JSON.stringify({
        swarmId: diskOnlyId,
        title: "Disk Only Failed Swarm",
        status: "failed",
        canRetryLive: true,
        revision: 3,
        workspaceRoot: tmpDir,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        wallTimeMs: 1200,
        board: [],
        workers: [{ name: "api", role: "author", status: "failed", dependsOn: [], error: "boom" }],
      }),
      "utf8",
    );
    const diskOnlySnap = await getMagpieSwarmSnapshot(diskOnlyId, process.env);
    assert.equal(diskOnlySnap.status, "failed");
    assert.equal(diskOnlySnap.canRetryLive, false, "Disk-only failed swarm must report canRetryLive=false");
  } finally {
    releaseRetryTurn?.();
    if (prevPluginData === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = prevPluginData;
    await gateway.close();
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("CLI dispatches swarm-retry and swarm-stop --keep-worktrees to magpie_swarm_control", async () => {
  const calls = [];
  const mockServer = {
    async handleToolCall(toolName, toolArgs) {
      calls.push({ toolName, toolArgs });
      return { text: "ok", structuredContent: { ok: true } };
    },
  };
  const makeBufferStream = () => {
    let buf = "";
    return {
      write(chunk) {
        buf += String(chunk);
      },
      get text() {
        return buf;
      },
    };
  };

  const out1 = makeBufferStream();
  const err1 = makeBufferStream();
  const code1 = await runCli(
    ["swarm-retry", "--id", "sw-123", "--workers", "api,tests", "--workers", "@worker3", "--text", "Retry note"],
    { server: mockServer, extractToolText: (r) => r.text, stdout: out1, stderr: err1 },
  );
  assert.equal(code1, 0, err1.text);
  assert.deepEqual(calls[0], {
    toolName: "magpie_swarm_control",
    toolArgs: {
      action: "retry",
      swarmId: "sw-123",
      workers: ["api", "tests", "@worker3"],
      text: "Retry note",
    },
  });

  const out2 = makeBufferStream();
  const err2 = makeBufferStream();
  const code2 = await runCli(["swarm-stop", "sw-456", "--keep-worktrees"], {
    server: mockServer,
    extractToolText: (r) => r.text,
    stdout: out2,
    stderr: err2,
  });
  assert.equal(code2, 0, err2.text);
  assert.deepEqual(calls[1], {
    toolName: "magpie_swarm_control",
    toolArgs: {
      action: "stop",
      swarmId: "sw-456",
      cleanupWorktrees: false,
    },
  });

  const out3 = makeBufferStream();
  const err3 = makeBufferStream();
  const code3 = await runCli(["swarm-stop", "--id", "sw-789"], {
    server: mockServer,
    extractToolText: (r) => r.text,
    stdout: out3,
    stderr: err3,
  });
  assert.equal(code3, 0, err3.text);
  assert.deepEqual(calls[2], {
    toolName: "magpie_swarm_control",
    toolArgs: {
      action: "stop",
      swarmId: "sw-789",
    },
  });
});

const MCP_SERVER_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "mcp-server.mjs");

function spawnLiveMcpServer(env) {
  const child = spawn(process.execPath, [MCP_SERVER_SCRIPT], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let nextId = 1;
  let stdoutBuf = "";
  let stderrBuf = "";
  const pending = new Map();

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdoutBuf += chunk;
    let nlIdx = stdoutBuf.indexOf("\n");
    while (nlIdx !== -1) {
      const line = stdoutBuf.slice(0, nlIdx).trim();
      stdoutBuf = stdoutBuf.slice(nlIdx + 1);
      nlIdx = stdoutBuf.indexOf("\n");
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg && msg.id !== undefined && pending.has(msg.id)) {
        const { resolve, reject, timer } = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(timer);
        if (msg.error) {
          reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        } else {
          resolve(msg.result);
        }
      }
    }
  });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderrBuf += chunk;
  });

  child.on("exit", (code, signal) => {
    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`MCP server exited early (code=${code}, signal=${signal}): ${stderrBuf}`));
      pending.delete(id);
    }
  });

  function request(method, params = {}, timeoutMs = 15_000) {
    return new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timed out waiting for MCP response to ${method} (stderr: ${stderrBuf})`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  async function close() {
    if (child.exitCode !== null || child.signalCode !== null) return;
    await new Promise((resolve) => {
      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolve();
      }, 5000);
      child.once("exit", () => {
        clearTimeout(killTimer);
        resolve();
      });
      try {
        child.stdin.end();
      } catch {
        try {
          child.kill("SIGTERM");
        } catch {
          clearTimeout(killTimer);
          resolve();
        }
      }
    });
  }

  return { child, request, close, getStderr: () => stderrBuf };
}

function runCliSubprocess(cliArgs, env, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MCP_SERVER_SCRIPT, "--cli", ...cliArgs], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      reject(new Error(`CLI subprocess timed out: ${cliArgs.join(" ")}`));
    }, timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (c) => {
      stdout += c;
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (c) => {
      stderr += c;
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      let json = null;
      try {
        json = stdout.trim() ? JSON.parse(stdout) : null;
      } catch {
        json = null;
      }
      resolve({ code, stdout, stderr, json });
    });
  });
}

test("Real cross-process CLI swarm-retry reaches live owning MCP server process without re-running done workers", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-retry-crossproc-"));
  const gateway = await createMockSwarmGateway(({ workerName, callNumber }) => {
    if (workerName === "api" && callNumber === 1) {
      return { statusCode: 500, errorMessage: "Simulated transient 500 on @api" };
    }
    return `Done ${workerName} #${callNumber}`;
  });
  const procEnv = {
    ...process.env,
    PLUGIN_DATA: tmpDir,
    MAGPIE_BASE_URL: gateway.baseUrl,
    MAGPIE_API_KEY: "test-key",
  };

  const serverProc = spawnLiveMcpServer(procEnv);
  try {
    await serverProc.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "cross-proc-test", version: "1.0.0" },
    });

    const startRes = await serverProc.request("tools/call", {
      name: "magpie_swarm",
      arguments: {
        title: "Cross-Process Live Retry Test",
        model: TEST_MODEL_ID,
        endpoint: "chat",
        workspaceRoot: tmpDir,
        background: false,
        inheritWorkspaceRules: false,
        workers: [
          { name: "schema", role: "author", task: "Define schema." },
          { name: "api", role: "author", dependsOn: ["schema"], task: "Implement API." },
          { name: "tests", role: "verifier", dependsOn: ["api"], task: "Verify API." },
        ],
      },
    });

    const startedSwarm = startRes?.structuredContent?.swarm;
    assert.ok(startedSwarm?.swarmId, "Expected swarmId from magpie_swarm");
    assert.equal(startedSwarm.status, "failed");
    assert.equal(startedSwarm.canRetryLive, true, "Owning server must report canRetryLive=true");
    assert.equal(gateway.getCalls("schema"), 1);
    assert.equal(gateway.getCalls("api"), 1);
    assert.equal(gateway.getCalls("tests"), 0);

    // Separate CLI process querying swarm-status should observe canRetryLive === true while owner is alive
    const statusBefore = await runCliSubprocess(["swarm-status", "--id", startedSwarm.swarmId, "--json"], procEnv);
    assert.equal(statusBefore.code, 0, statusBefore.stderr);
    assert.equal(statusBefore.json?.ok, true);
    assert.equal(statusBefore.json?.data?.swarm?.status, "failed");
    assert.equal(statusBefore.json?.data?.swarm?.canRetryLive, true);

    // Separate CLI process executing swarm-retry must reach the live owning server process
    const retryRes = await runCliSubprocess(
      ["swarm-retry", "--id", startedSwarm.swarmId, "--workers", "api", "--text", "CLI retry note", "--json"],
      procEnv,
    );
    assert.equal(
      retryRes.code,
      0,
      `Expected CLI swarm-retry exit 0, got ${retryRes.code}: ${retryRes.stdout} ${retryRes.stderr}`,
    );
    assert.equal(retryRes.json?.ok, true);
    assert.equal(retryRes.json?.command, "swarm-retry");
    assert.ok(
      retryRes.json?.data?.swarm?.status === "running" || retryRes.json?.data?.swarm?.status === "completed",
      `Expected swarm status running or completed, got ${retryRes.json?.data?.swarm?.status}`,
    );

    // Wait for the retried swarm inside the live owning server process to complete
    const completed = await waitForSwarmStatus(startedSwarm.swarmId, procEnv, ["completed", "failed"]);
    assert.equal(completed.status, "completed");
    assert.equal(gateway.getCalls("schema"), 1, "Completed @schema must not be re-run");
    assert.equal(gateway.getCalls("api"), 2, "Failed @api must execute retry turn");
    assert.equal(gateway.getCalls("tests"), 1, "Cascade-failed @tests must run after @api succeeds");
    assert.ok(
      completed.board.some((m) => m.from === "coordinator" && m.text.includes("CLI retry note")),
      "Expected CLI retry note on board",
    );

    // Retrying an already-completed swarm via CLI must return the owning process validation error (exit 1)
    const retryCompleted = await runCliSubprocess(["swarm-retry", "--id", startedSwarm.swarmId, "--json"], procEnv);
    assert.equal(retryCompleted.code, 1);
    assert.equal(retryCompleted.json?.ok, false);
    assert.match(retryCompleted.json?.error || "", /completed/i);
  } finally {
    await serverProc.close();
    await gateway.close();
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("Real cross-process CLI swarm-retry rejects disk-only failed swarm after owner exits without auto-executing", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-retry-diskonly-proc-"));
  const gateway = await createMockSwarmGateway(({ workerName }) => {
    if (workerName === "api") {
      return { statusCode: 500, errorMessage: "Persistent 500 on @api" };
    }
    return `Done ${workerName}`;
  });
  const procEnv = {
    ...process.env,
    PLUGIN_DATA: tmpDir,
    MAGPIE_BASE_URL: gateway.baseUrl,
    MAGPIE_API_KEY: "test-key",
  };

  let swarmId = null;
  const serverProc = spawnLiveMcpServer(procEnv);
  try {
    await serverProc.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "disk-only-test", version: "1.0.0" },
    });

    const startRes = await serverProc.request("tools/call", {
      name: "magpie_swarm",
      arguments: {
        title: "Disk-Only Non-Execution Test",
        model: TEST_MODEL_ID,
        endpoint: "chat",
        workspaceRoot: tmpDir,
        background: false,
        inheritWorkspaceRules: false,
        workers: [
          { name: "schema", role: "author", task: "Define schema." },
          { name: "api", role: "author", dependsOn: ["schema"], task: "Fail on API." },
        ],
      },
    });
    swarmId = startRes?.structuredContent?.swarm?.swarmId;
    assert.ok(swarmId);
    assert.equal(startRes?.structuredContent?.swarm?.status, "failed");
    assert.equal(gateway.getCalls("api"), 1);

    // Shut down the owning MCP server process so the swarm exists only on disk
    await serverProc.close();

    // Separate CLI status check must report canRetryLive === false
    const statusAfterExit = await runCliSubprocess(["swarm-status", "--id", swarmId, "--json"], procEnv);
    assert.equal(statusAfterExit.code, 0, statusAfterExit.stderr);
    assert.equal(statusAfterExit.json?.data?.swarm?.canRetryLive, false);

    // Separate CLI swarm-retry must refuse disk-only execution and exit 1 without calling gateway
    const retryDiskOnly = await runCliSubprocess(
      ["swarm-retry", "--id", swarmId, "--workers", "api", "--json"],
      procEnv,
    );
    assert.equal(retryDiskOnly.code, 1);
    assert.equal(retryDiskOnly.json?.ok, false);
    assert.match(retryDiskOnly.json?.error || "", /exists only on disk/i);
    assert.equal(gateway.getCalls("api"), 1, "Disk-only history must never be auto-executed");
  } finally {
    await serverProc.close();
    await gateway.close();
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

async function createMockRemoteIpcPeer({ delayMs = 0, onLiveStatus, onRetry }) {
  const token = `mock-token-${Math.random().toString(16).slice(2)}`;
  const liveStatusRequests = [];
  const retryRequests = [];
  const pendingTimers = new Set();

  const server = http.createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "Unauthorized" }));
      return;
    }

    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      let body = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        body = {};
      }

      const respond = () => {
        if (res.writableEnded || res.destroyed) return;
        const reqPath = String(req.url || "").split("?")[0];
        if (reqPath === "/swarm/live-status") {
          liveStatusRequests.push(body);
          const outcome = onLiveStatus
            ? onLiveStatus(body)
            : { statusCode: 200, body: { ok: true, hasLiveRuntime: false, canRetryLive: false } };
          const payload = JSON.stringify(outcome.body);
          res.writeHead(outcome.statusCode || 200, {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(payload),
          });
          res.end(payload);
          return;
        }
        if (reqPath === "/swarm/retry") {
          retryRequests.push(body);
          const outcome = onRetry
            ? onRetry(body)
            : {
                statusCode: 404,
                body: { ok: false, code: "RUNTIME_NOT_FOUND", error: "Not owned by this peer." },
              };
          const payload = JSON.stringify(outcome.body);
          res.writeHead(outcome.statusCode || 200, {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(payload),
          });
          res.end(payload);
          return;
        }
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Not found" }));
      };

      if (delayMs > 0) {
        const timer = setTimeout(() => {
          pendingTimers.delete(timer);
          respond();
        }, delayMs);
        pendingTimers.add(timer);
        res.on("close", () => {
          if (pendingTimers.has(timer)) {
            clearTimeout(timer);
            pendingTimers.delete(timer);
          }
        });
      } else {
        respond();
      }
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  return {
    port,
    token,
    liveStatusRequests,
    retryRequests,
    close: () =>
      new Promise((resolve) => {
        for (const timer of pendingTimers) {
          clearTimeout(timer);
        }
        pendingTimers.clear();
        server.close(resolve);
        server.closeAllConnections?.();
      }),
  };
}

async function getDeadPid() {
  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    const pid = child.pid;
    child.on("error", reject);
    child.on("close", () => resolve(pid));
  });
}

test("Parallel IPC fan-out locates fast owner behind delayed peers with early abort and stale-PID cleanup", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-ipc-fanout-"));
  const resolvedDataDir = path.resolve(tmpDir);
  const swarmsDir = path.join(resolvedDataDir, "swarms");
  const ipcDir = path.join(resolvedDataDir, "runtime-ipc");
  await fsp.mkdir(swarmsDir, { recursive: true });
  await fsp.mkdir(ipcDir, { recursive: true });

  const swarmId = "sw-fanout-owner";
  const diskSnapshot = {
    swarmId,
    title: "Parallel IPC Fan-Out Test",
    status: "failed",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:01:00.000Z",
    workers: [{ name: "api", role: "author", status: "failed", error: "500" }],
    board: [],
  };
  await fsp.writeFile(path.join(swarmsDir, `${swarmId}.json`), JSON.stringify(diskSnapshot), "utf8");

  const peerDelayMs = 300;
  const slowPeerCount = 4;
  const slowPeers = [];
  const ownerSnapshot = { ...diskSnapshot, status: "running", updatedAt: "2026-01-01T00:02:00.000Z" };
  let ownerPeer = null;

  try {
    for (let i = 0; i < slowPeerCount; i++) {
      slowPeers.push(
        await createMockRemoteIpcPeer({
          delayMs: peerDelayMs,
          onLiveStatus: () => ({ statusCode: 200, body: { ok: true, hasLiveRuntime: false, canRetryLive: false } }),
        }),
      );
    }

    ownerPeer = await createMockRemoteIpcPeer({
      delayMs: 5,
      onLiveStatus: () => ({ statusCode: 200, body: { ok: true, hasLiveRuntime: true, canRetryLive: true } }),
      onRetry: (body) => ({
        statusCode: 200,
        body: { ok: true, snapshot: { ...ownerSnapshot, retriedWorkers: body.workers, note: body.text } },
      }),
    });

    const liveRemotePid = process.ppid;
    // Give slow peers NEWER startedAt timestamps so sequential probing would hit all 4 slow peers first.
    for (let i = 0; i < slowPeers.length; i++) {
      const peer = slowPeers[i];
      await fsp.writeFile(
        path.join(ipcDir, `ipc-slow-${i}.json`),
        JSON.stringify({
          pid: liveRemotePid,
          port: peer.port,
          token: peer.token,
          dataDir: resolvedDataDir,
          startedAt: `2026-01-02T00:00:0${i + 1}.000Z`,
        }),
        "utf8",
      );
    }

    // Owner has the OLDEST startedAt timestamp.
    await fsp.writeFile(
      path.join(ipcDir, "ipc-owner.json"),
      JSON.stringify({
        pid: liveRemotePid,
        port: ownerPeer.port,
        token: ownerPeer.token,
        dataDir: resolvedDataDir,
        startedAt: "2026-01-01T00:00:00.000Z",
      }),
      "utf8",
    );

    // Add stale-PID descriptor files to verify concurrent unlinking.
    const deadPid = await getDeadPid();
    const stalePaths = [path.join(ipcDir, "ipc-stale-1.json"), path.join(ipcDir, "ipc-stale-2.json")];
    for (const stalePath of stalePaths) {
      await fsp.writeFile(
        stalePath,
        JSON.stringify({
          pid: deadPid,
          port: 12345,
          token: "stale",
          dataDir: resolvedDataDir,
          startedAt: "2026-01-03T00:00:00.000Z",
        }),
        "utf8",
      );
    }

    const env = { ...process.env, PLUGIN_DATA: resolvedDataDir };

    // 1. getMagpieSwarmSnapshot should finish well below the sequential sum (4 * 300ms = 1200ms)
    const snapStart = performance.now();
    const snap = await getMagpieSwarmSnapshot(swarmId, env);
    const snapElapsedMs = performance.now() - snapStart;

    assert.equal(snap.status, "failed");
    assert.equal(snap.canRetryLive, true);
    assert.ok(
      snapElapsedMs < peerDelayMs * 2,
      `Expected concurrent getMagpieSwarmSnapshot (< ${peerDelayMs * 2}ms), took ${snapElapsedMs.toFixed(1)}ms`,
    );

    // Verify stale-PID descriptor files were unlinked.
    for (const stalePath of stalePaths) {
      assert.equal(fs.existsSync(stalePath), false, `Expected stale descriptor ${stalePath} to be unlinked`);
    }

    // 2. retryFailedWorkers should discover the owner via /swarm/live-status and send /swarm/retry ONLY to the owner
    const retryStart = performance.now();
    const retried = await retryFailedWorkers(swarmId, { workers: ["api"], text: "Fast fan-out retry" }, env);
    const retryElapsedMs = performance.now() - retryStart;

    assert.equal(retried.status, "running");
    assert.deepEqual(retried.retriedWorkers, ["api"]);
    assert.equal(retried.note, "Fast fan-out retry");
    assert.ok(
      retryElapsedMs < peerDelayMs * 2,
      `Expected concurrent retryFailedWorkers (< ${peerDelayMs * 2}ms), took ${retryElapsedMs.toFixed(1)}ms`,
    );
    assert.equal(ownerPeer.retryRequests.length, 1, "Owning peer must receive exactly one /swarm/retry request");
    for (const peer of slowPeers) {
      assert.equal(peer.retryRequests.length, 0, "Non-owning peers must never receive mutating /swarm/retry requests");
    }
  } finally {
    await Promise.all([...slowPeers.map((p) => p.close()), ownerPeer?.close()].filter(Boolean));
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("Historical failed-swarm status check probes delayed non-owning peers concurrently in one round", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-ipc-historical-"));
  const resolvedDataDir = path.resolve(tmpDir);
  const swarmsDir = path.join(resolvedDataDir, "swarms");
  const ipcDir = path.join(resolvedDataDir, "runtime-ipc");
  await fsp.mkdir(swarmsDir, { recursive: true });
  await fsp.mkdir(ipcDir, { recursive: true });

  const swarmId = "sw-historical-failed";
  await fsp.writeFile(
    path.join(swarmsDir, `${swarmId}.json`),
    JSON.stringify({
      swarmId,
      title: "Historical Failed Swarm",
      status: "failed",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:01:00.000Z",
      workers: [{ name: "api", role: "author", status: "failed", error: "500" }],
      board: [],
    }),
    "utf8",
  );

  const peerDelayMs = 220;
  const slowPeers = [];
  try {
    for (let i = 0; i < 4; i++) {
      const peer = await createMockRemoteIpcPeer({
        delayMs: peerDelayMs,
        onLiveStatus: () => ({ statusCode: 200, body: { ok: true, hasLiveRuntime: false, canRetryLive: false } }),
      });
      slowPeers.push(peer);
      await fsp.writeFile(
        path.join(ipcDir, `ipc-peer-${i}.json`),
        JSON.stringify({
          pid: process.ppid,
          port: peer.port,
          token: peer.token,
          dataDir: resolvedDataDir,
          startedAt: `2026-01-02T00:00:0${i + 1}.000Z`,
        }),
        "utf8",
      );
    }

    const env = { ...process.env, PLUGIN_DATA: resolvedDataDir };
    const start = performance.now();
    const snap = await getMagpieSwarmSnapshot(swarmId, env);
    const elapsedMs = performance.now() - start;

    assert.equal(snap.status, "failed");
    assert.equal(snap.canRetryLive, false);
    assert.ok(
      elapsedMs < peerDelayMs * 3,
      `Expected concurrent non-owner probe round (< ${peerDelayMs * 3}ms vs ${peerDelayMs * 4}ms sequential), took ${elapsedMs.toFixed(1)}ms`,
    );
  } finally {
    await Promise.all(slowPeers.map((p) => p.close()));
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("Remote retry preserves RETRY_REJECTED errors and falls back to disk-only error if owner evicts between probe and retry", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-ipc-retry-edge-"));
  const resolvedDataDir = path.resolve(tmpDir);
  const swarmsDir = path.join(resolvedDataDir, "swarms");
  const ipcDir = path.join(resolvedDataDir, "runtime-ipc");
  await fsp.mkdir(swarmsDir, { recursive: true });
  await fsp.mkdir(ipcDir, { recursive: true });

  const swarmId = "sw-retry-edge";
  await fsp.writeFile(
    path.join(swarmsDir, `${swarmId}.json`),
    JSON.stringify({
      swarmId,
      title: "Retry Edge Cases",
      status: "failed",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:01:00.000Z",
      workers: [{ name: "api", role: "author", status: "failed", error: "500" }],
      board: [],
    }),
    "utf8",
  );

  let retryMode = "reject";
  const ownerPeer = await createMockRemoteIpcPeer({
    delayMs: 0,
    onLiveStatus: () => ({ statusCode: 200, body: { ok: true, hasLiveRuntime: true, canRetryLive: false } }),
    onRetry: () => {
      if (retryMode === "reject") {
        return {
          statusCode: 400,
          body: {
            ok: false,
            code: "RETRY_REJECTED",
            error: `Swarm "${swarmId}" is in "completed" state; retryFailedWorkers only recovers failed swarms.`,
          },
        };
      }
      return {
        statusCode: 404,
        body: {
          ok: false,
          code: "RUNTIME_NOT_FOUND",
          error: `Swarm "${swarmId}" runtime is not held by this process.`,
        },
      };
    },
  });

  try {
    await fsp.writeFile(
      path.join(ipcDir, "ipc-owner.json"),
      JSON.stringify({
        pid: process.ppid,
        port: ownerPeer.port,
        token: ownerPeer.token,
        dataDir: resolvedDataDir,
        startedAt: "2026-01-01T00:00:00.000Z",
      }),
      "utf8",
    );

    const env = { ...process.env, PLUGIN_DATA: resolvedDataDir };

    // 1. Exact RETRY_REJECTED error is preserved when owner has live runtime in non-retryable state
    await assert.rejects(
      () => retryFailedWorkers(swarmId, {}, env),
      /is in "completed" state; retryFailedWorkers only recovers failed swarms/i,
    );

    // 2. If owner evicts runtime between /swarm/live-status and /swarm/retry, fall back cleanly to disk-only error
    retryMode = "evicted";
    await assert.rejects(() => retryFailedWorkers(swarmId, {}, env), /exists only on disk without a live runtime/i);
  } finally {
    await ownerPeer.close();
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

async function initTempGitRepoForRetry(prefix) {
  const repoDir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), `${prefix}data-`));
  const runGit = (args) => execFileSync("git", args, { cwd: repoDir, encoding: "utf8" });
  runGit(["init"]);
  runGit(["config", "user.email", "test@magpie.local"]);
  runGit(["config", "user.name", "Magpie Test"]);
  runGit(["config", "core.autocrlf", "false"]);
  await fsp.writeFile(path.join(repoDir, "README.md"), "# retry worktree test\n", "utf8");
  runGit(["add", "."]);
  runGit(["commit", "-m", "init"]);
  return { repoDir, dataDir, runGit };
}

function sendToolCalls(res, toolCalls) {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(
    JSON.stringify({
      choices: [
        {
          message: {
            role: "assistant",
            content: null,
            tool_calls: toolCalls.map((tc, idx) => ({
              id: `call_${idx}_${Math.random().toString(36).slice(2, 7)}`,
              type: "function",
              function: {
                name: tc.name,
                arguments: JSON.stringify(tc.arguments || {}),
              },
            })),
          },
          finish_reason: "tool_calls",
        },
      ],
      usage: { prompt_tokens: 14, completion_tokens: 8 },
    }),
  );
}

test("retryFailedWorkers resets stale downstream worktree and actor when single upstream snapshotCommit changes", async () => {
  const { repoDir, dataDir } = await initTempGitRepoForRetry("magpie-retry-stale-single-");
  const worktreeCreateCounts = new Map();
  const gateway = await createMockSwarmGateway(({ workerName, callNumber, res }) => {
    if (workerName === "upstream_a") {
      if (callNumber === 1) {
        sendToolCalls(res, [{ name: "write_file", arguments: { path: "api.txt", content: "v1-buggy\n" } }]);
        return;
      }
      if (callNumber === 2) {
        return "Wrote v1-buggy to api.txt.";
      }
      if (callNumber === 3) {
        sendToolCalls(res, [{ name: "write_file", arguments: { path: "api.txt", content: "v2-fixed\n" } }]);
        return;
      }
      return "Updated api.txt to v2-fixed.";
    }
    return `Verified api.txt for @${workerName} (turn ${callNumber}).`;
  });
  const env = { ...process.env, PLUGIN_DATA: dataDir };
  const verifyApiV2 = `node -e "const fs = require('node:fs'); const txt = fs.readFileSync('api.txt', 'utf8').trim(); if (txt !== 'v2-fixed') { console.error('unexpected:', txt); process.exit(1); }"`;

  try {
    const { swarmId, snapshot: snap1 } = await startMagpieSwarm(
      {
        title: "Stale Single Upstream Retry Test",
        model: TEST_MODEL_ID,
        endpoint: "chat",
        workspaceRoot: repoDir,
        allowWrite: true,
        allowShell: true,
        isolatedWorktree: true,
        background: false,
        inheritWorkspaceRules: false,
        configOverrides: { baseUrl: gateway.baseUrl, apiKey: "test-key" },
        workers: [
          { name: "upstream_a", role: "author", task: "Write api.txt.", isolatedWorktree: true },
          {
            name: "downstream_b",
            role: "verifier",
            dependsOn: ["upstream_a"],
            task: "Verify api.txt.",
            isolatedWorktree: true,
            verifyCommand: verifyApiV2,
          },
        ],
        _createWorkerWorktree: async (args) => {
          worktreeCreateCounts.set(args.workerName, (worktreeCreateCounts.get(args.workerName) || 0) + 1);
          return createWorkerWorktree(args);
        },
      },
      env,
    );

    assert.equal(snap1.status, "failed");
    const upstreamBefore = snap1.workers.find((w) => w.name === "upstream_a");
    const downstreamBefore = snap1.workers.find((w) => w.name === "downstream_b");
    assert.equal(upstreamBefore.status, "done");
    assert.equal(downstreamBefore.status, "failed");
    assert.match(downstreamBefore.error || "", /Verification failed/i);
    assert.equal(worktreeCreateCounts.get("downstream_b"), 1);

    // Wake upstream_a to fix api.txt -> produces a new snapshotCommit
    await postToMagpieSwarm(
      swarmId,
      { from: "coordinator", to: ["@upstream_a"], kind: "fix_request", text: "Fix api.txt to v2-fixed." },
      env,
    );
    const snapAfterFix = await waitForSwarmStatus(swarmId, env, ["failed"]);
    const upstreamAfterFix = snapAfterFix.workers.find((w) => w.name === "upstream_a");
    assert.equal(upstreamAfterFix.status, "done");
    assert.notEqual(
      upstreamAfterFix.snapshotCommit,
      upstreamBefore.snapshotCommit,
      "Expected upstream_a to advance snapshotCommit after fixing api.txt",
    );

    // If stale worktree cleanup resolves an error, retry must reject without invalidating downstream_b or dispatching
    await assert.rejects(
      retryFailedWorkers(
        swarmId,
        {
          workers: ["downstream_b"],
          _cleanupWorktrees: async () => ({
            removed: [],
            errors: ["Simulated stale downstream cleanup EPERM"],
          }),
        },
        env,
      ),
      /Simulated stale downstream cleanup EPERM/,
    );
    assert.equal(worktreeCreateCounts.get("downstream_b"), 1, "Must not recreate worktree when cleanup fails");

    // Retry downstream_b -> must detect stale upstream snapshot, recreate worktree, and pass verification
    await retryFailedWorkers(swarmId, { workers: ["downstream_b"] }, env);
    const snap2 = await waitForSwarmStatus(swarmId, env, ["completed", "failed"]);
    assert.equal(snap2.status, "completed");

    const downstreamAfter = snap2.workers.find((w) => w.name === "downstream_b");
    assert.equal(downstreamAfter.status, "done");
    assert.equal(downstreamAfter.error, null);
    assert.equal(worktreeCreateCounts.get("downstream_b"), 2, "downstream_b worktree must be rebuilt on stale retry");
    assert.equal(downstreamAfter.baseCommit, upstreamAfterFix.snapshotCommit);
    assert.equal(
      await fsp.readFile(path.join(downstreamAfter.worktreePath, "api.txt"), "utf8"),
      "v2-fixed\n",
      "Rebuilt downstream_b worktree must contain updated api.txt",
    );
  } finally {
    await gateway.close();
    await fsp.rm(repoDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("retryFailedWorkers resets stale multi-upstream fan-in worktree when one upstream snapshotCommit changes", async () => {
  const { repoDir, dataDir } = await initTempGitRepoForRetry("magpie-retry-stale-fanin-");
  const worktreeCreateCounts = new Map();
  const gateway = await createMockSwarmGateway(({ workerName, callNumber, res }) => {
    if (workerName === "up_a") {
      if (callNumber === 1) {
        sendToolCalls(res, [{ name: "write_file", arguments: { path: "partA.txt", content: "from-a\n" } }]);
        return;
      }
      return "Wrote partA.txt.";
    }
    if (workerName === "up_b") {
      if (callNumber === 1) {
        sendToolCalls(res, [{ name: "write_file", arguments: { path: "partB.txt", content: "v1-buggy\n" } }]);
        return;
      }
      if (callNumber === 2) {
        return "Wrote v1-buggy to partB.txt.";
      }
      if (callNumber === 3) {
        sendToolCalls(res, [{ name: "write_file", arguments: { path: "partB.txt", content: "v2-fixed\n" } }]);
        return;
      }
      return "Updated partB.txt to v2-fixed.";
    }
    return `Fan-in check turn ${callNumber}.`;
  });
  const env = { ...process.env, PLUGIN_DATA: dataDir };
  const verifyFanIn = `node -e "const fs = require('node:fs'); const a = fs.readFileSync('partA.txt', 'utf8').trim(); const b = fs.readFileSync('partB.txt', 'utf8').trim(); if (a !== 'from-a' || b !== 'v2-fixed') { console.error(a, b); process.exit(1); }"`;

  try {
    const { swarmId, snapshot: snap1 } = await startMagpieSwarm(
      {
        title: "Stale Multi-Upstream Fan-In Retry Test",
        model: TEST_MODEL_ID,
        endpoint: "chat",
        workspaceRoot: repoDir,
        allowWrite: true,
        allowShell: true,
        isolatedWorktree: true,
        background: false,
        inheritWorkspaceRules: false,
        configOverrides: { baseUrl: gateway.baseUrl, apiKey: "test-key" },
        workers: [
          { name: "up_a", role: "author", task: "Write partA.txt.", isolatedWorktree: true },
          { name: "up_b", role: "author", task: "Write partB.txt.", isolatedWorktree: true },
          {
            name: "fanin_c",
            role: "verifier",
            dependsOn: ["up_a", "up_b"],
            task: "Verify partA.txt and partB.txt.",
            isolatedWorktree: true,
            verifyCommand: verifyFanIn,
          },
        ],
        _createWorkerWorktree: async (args) => {
          worktreeCreateCounts.set(args.workerName, (worktreeCreateCounts.get(args.workerName) || 0) + 1);
          return createWorkerWorktree(args);
        },
      },
      env,
    );

    assert.equal(snap1.status, "failed");
    assert.equal(snap1.workers.find((w) => w.name === "up_a").status, "done");
    assert.equal(snap1.workers.find((w) => w.name === "up_b").status, "done");
    assert.equal(snap1.workers.find((w) => w.name === "fanin_c").status, "failed");
    assert.equal(worktreeCreateCounts.get("fanin_c"), 1);

    // Only up_b updates its worktree; up_a remains unchanged
    await postToMagpieSwarm(
      swarmId,
      { from: "coordinator", to: ["@up_b"], kind: "fix_request", text: "Fix partB.txt to v2-fixed." },
      env,
    );
    await waitForSwarmStatus(swarmId, env, ["failed"]);

    await retryFailedWorkers(swarmId, { workers: ["fanin_c"] }, env);
    const snap2 = await waitForSwarmStatus(swarmId, env, ["completed", "failed"]);
    assert.equal(snap2.status, "completed");

    const faninAfter = snap2.workers.find((w) => w.name === "fanin_c");
    assert.equal(faninAfter.status, "done");
    assert.equal(worktreeCreateCounts.get("fanin_c"), 2, "fanin_c worktree must be rebuilt when any upstream changes");
    assert.equal(gateway.getCalls("up_a"), 2, "up_a must not re-run");
    assert.equal(await fsp.readFile(path.join(faninAfter.worktreePath, "partA.txt"), "utf8"), "from-a\n");
    assert.equal(await fsp.readFile(path.join(faninAfter.worktreePath, "partB.txt"), "utf8"), "v2-fixed\n");
  } finally {
    await gateway.close();
    await fsp.rm(repoDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("retryFailedWorkers preserves existing actor and worktree when upstream snapshots are unchanged", async () => {
  const { repoDir, dataDir } = await initTempGitRepoForRetry("magpie-retry-unchanged-up-");
  const worktreeCreateCounts = new Map();
  let sawPriorAssistantHistoryOnRetry = false;
  const gateway = await createMockSwarmGateway(({ workerName, callNumber, body, res }) => {
    if (workerName === "upstream_a") {
      if (callNumber === 1) {
        sendToolCalls(res, [{ name: "write_file", arguments: { path: "api.txt", content: "stable-v1\n" } }]);
        return;
      }
      return "Wrote stable-v1 to api.txt.";
    }
    if (workerName === "downstream_b") {
      if (callNumber === 1) {
        sendToolCalls(res, [{ name: "write_file", arguments: { path: "b-local.txt", content: "keep-me\n" } }]);
        return;
      }
      if (callNumber === 2) {
        return { statusCode: 500, errorMessage: "Transient 500 after local edit" };
      }
      const messages = Array.isArray(body?.messages) ? body.messages : [];
      sawPriorAssistantHistoryOnRetry = messages.some(
        (m) => m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length > 0,
      );
      return "Completed downstream_b with preserved actor and worktree.";
    }
    return `Done @${workerName}`;
  });
  const env = { ...process.env, PLUGIN_DATA: dataDir };

  try {
    const { swarmId, snapshot: snap1 } = await startMagpieSwarm(
      {
        title: "Unchanged Upstream Preserve Actor Test",
        model: TEST_MODEL_ID,
        endpoint: "chat",
        workspaceRoot: repoDir,
        allowWrite: true,
        isolatedWorktree: true,
        background: false,
        inheritWorkspaceRules: false,
        configOverrides: { baseUrl: gateway.baseUrl, apiKey: "test-key" },
        workers: [
          { name: "upstream_a", role: "author", task: "Write api.txt.", isolatedWorktree: true },
          {
            name: "downstream_b",
            role: "author",
            dependsOn: ["upstream_a"],
            task: "Edit b-local.txt.",
            isolatedWorktree: true,
          },
        ],
        _createWorkerWorktree: async (args) => {
          worktreeCreateCounts.set(args.workerName, (worktreeCreateCounts.get(args.workerName) || 0) + 1);
          return createWorkerWorktree(args);
        },
      },
      env,
    );

    assert.equal(snap1.status, "failed");
    const downstreamBefore = snap1.workers.find((w) => w.name === "downstream_b");
    assert.equal(downstreamBefore.status, "failed");
    assert.equal(worktreeCreateCounts.get("downstream_b"), 1);
    assert.equal(await fsp.readFile(path.join(downstreamBefore.worktreePath, "b-local.txt"), "utf8"), "keep-me\n");

    // Retry downstream_b without modifying upstream_a -> must keep actor and worktree
    await retryFailedWorkers(swarmId, { workers: ["downstream_b"] }, env);
    const snap2 = await waitForSwarmStatus(swarmId, env, ["completed", "failed"]);
    assert.equal(snap2.status, "completed");

    const downstreamAfter = snap2.workers.find((w) => w.name === "downstream_b");
    assert.equal(downstreamAfter.status, "done");
    assert.equal(
      worktreeCreateCounts.get("downstream_b"),
      1,
      "downstream_b worktree must NOT be recreated when upstream snapshots are unchanged",
    );
    assert.equal(downstreamAfter.baseCommit, downstreamBefore.baseCommit);
    assert.equal(
      await fsp.readFile(path.join(downstreamAfter.worktreePath, "b-local.txt"), "utf8"),
      "keep-me\n",
      "Existing files in downstream_b worktree must be preserved",
    );
    assert.equal(
      sawPriorAssistantHistoryOnRetry,
      true,
      "Existing actor conversation history must be preserved on unchanged-upstream retry",
    );
  } finally {
    await gateway.close();
    await fsp.rm(repoDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("retryFailedWorkers skips staleness invalidation for workers with a custom workspaceRoot", async () => {
  const { repoDir, dataDir } = await initTempGitRepoForRetry("magpie-retry-custom-ws-");
  const customWsDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-retry-custom-dir-"));
  const worktreeCreateCounts = new Map();
  let sawPriorHistoryOnRetry = false;
  const gateway = await createMockSwarmGateway(({ workerName, callNumber, body, res }) => {
    if (workerName === "upstream_a") {
      if (callNumber === 1) {
        sendToolCalls(res, [{ name: "write_file", arguments: { path: "api.txt", content: "v1\n" } }]);
        return;
      }
      if (callNumber === 2) {
        return "Wrote v1.";
      }
      if (callNumber === 3) {
        sendToolCalls(res, [{ name: "write_file", arguments: { path: "api.txt", content: "v2\n" } }]);
        return;
      }
      return "Wrote v2.";
    }
    if (workerName === "custom_b") {
      if (callNumber === 1) {
        sendToolCalls(res, [{ name: "write_file", arguments: { path: "custom.txt", content: "hello\n" } }]);
        return;
      }
      if (callNumber === 2) {
        return { statusCode: 500, errorMessage: "Transient failure on custom_b" };
      }
      const messages = Array.isArray(body?.messages) ? body.messages : [];
      sawPriorHistoryOnRetry = messages.some(
        (m) => m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length > 0,
      );
      return "Recovered custom_b with preserved actor.";
    }
    return `Done @${workerName}`;
  });
  const env = { ...process.env, PLUGIN_DATA: dataDir };

  try {
    const { swarmId, snapshot: snap1 } = await startMagpieSwarm(
      {
        title: "Custom WorkspaceRoot Skip Staleness Test",
        model: TEST_MODEL_ID,
        endpoint: "chat",
        workspaceRoot: repoDir,
        allowWrite: true,
        isolatedWorktree: true,
        background: false,
        inheritWorkspaceRules: false,
        configOverrides: { baseUrl: gateway.baseUrl, apiKey: "test-key" },
        workers: [
          { name: "upstream_a", role: "author", task: "Write api.txt.", isolatedWorktree: true },
          {
            name: "custom_b",
            role: "author",
            dependsOn: ["upstream_a"],
            task: "Write custom.txt in custom workspace.",
            workspaceRoot: customWsDir,
            isolatedWorktree: false,
          },
        ],
        _createWorkerWorktree: async (args) => {
          worktreeCreateCounts.set(args.workerName, (worktreeCreateCounts.get(args.workerName) || 0) + 1);
          return createWorkerWorktree(args);
        },
      },
      env,
    );

    assert.equal(snap1.status, "failed");
    assert.equal(snap1.workers.find((w) => w.name === "custom_b").status, "failed");
    assert.equal(worktreeCreateCounts.get("custom_b") || 0, 0);

    // Update upstream_a so its snapshotCommit advances
    await postToMagpieSwarm(
      swarmId,
      { from: "coordinator", to: ["@upstream_a"], kind: "fix_request", text: "Update api.txt to v2." },
      env,
    );
    await waitForSwarmStatus(swarmId, env, ["failed"]);

    // Retry custom_b -> must skip staleness invalidation and keep existing actor
    await retryFailedWorkers(swarmId, { workers: ["custom_b"] }, env);
    const snap2 = await waitForSwarmStatus(swarmId, env, ["completed", "failed"]);
    assert.equal(snap2.status, "completed");
    assert.equal(worktreeCreateCounts.get("custom_b") || 0, 0);
    assert.equal(sawPriorHistoryOnRetry, true, "custom_b actor must be preserved when workspaceRoot differs");
  } finally {
    await gateway.close();
    await fsp.rm(repoDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(customWsDir, { recursive: true, force: true }).catch(() => {});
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

async function setupStaleDownstreamSwarm(repoDir, dataDir, { downstreamNames = ["downstream_b"] } = {}) {
  const worktreeCreateCounts = new Map();
  const gateway = await createMockSwarmGateway(({ workerName, callNumber, res }) => {
    if (workerName === "upstream_a") {
      if (callNumber === 1) {
        sendToolCalls(res, [{ name: "write_file", arguments: { path: "api.txt", content: "v1-buggy\n" } }]);
        return;
      }
      if (callNumber === 2) {
        return "Wrote v1-buggy to api.txt.";
      }
      if (callNumber === 3) {
        sendToolCalls(res, [{ name: "write_file", arguments: { path: "api.txt", content: "v2-fixed\n" } }]);
        return;
      }
      return "Updated api.txt to v2-fixed.";
    }
    if (downstreamNames.includes(workerName)) {
      if (callNumber === 1) {
        sendToolCalls(res, [
          { name: "write_file", arguments: { path: `${workerName}-notes.txt`, content: `notes-${workerName}\n` } },
        ]);
        return;
      }
      return `Verified api.txt for @${workerName} (turn ${callNumber}).`;
    }
    return `Done @${workerName}`;
  });
  const env = { ...process.env, PLUGIN_DATA: dataDir };
  const verifyApiV2 = `node -e "const fs = require('node:fs'); const txt = fs.readFileSync('api.txt', 'utf8').trim(); if (txt !== 'v2-fixed') { console.error('unexpected:', txt); process.exit(1); }"`;

  const { swarmId, snapshot: snap1 } = await startMagpieSwarm(
    {
      title: "Stale Cleanup Error Handling Test",
      model: TEST_MODEL_ID,
      endpoint: "chat",
      workspaceRoot: repoDir,
      allowWrite: true,
      allowShell: true,
      isolatedWorktree: true,
      background: false,
      inheritWorkspaceRules: false,
      configOverrides: { baseUrl: gateway.baseUrl, apiKey: "test-key" },
      workers: [
        { name: "upstream_a", role: "author", task: "Write api.txt.", isolatedWorktree: true },
        ...downstreamNames.map((name) => ({
          name,
          role: "verifier",
          dependsOn: ["upstream_a"],
          task: `Write ${name}-notes.txt and verify api.txt.`,
          isolatedWorktree: true,
          verifyCommand: verifyApiV2,
        })),
      ],
      _createWorkerWorktree: async (args) => {
        worktreeCreateCounts.set(args.workerName, (worktreeCreateCounts.get(args.workerName) || 0) + 1);
        return createWorkerWorktree(args);
      },
    },
    env,
  );

  assert.equal(snap1.status, "failed");
  for (const name of downstreamNames) {
    const w = snap1.workers.find((item) => item.name === name);
    assert.equal(w.status, "failed");
    assert.ok(w.worktreePath, `Expected @${name} to have a worktreePath`);
    assert.ok(w.filesModified.includes(`${name}-notes.txt`), `Expected @${name} to have recorded filesModified`);
  }

  // Wake upstream_a to advance its snapshotCommit, making all downstream workers stale
  await postToMagpieSwarm(
    swarmId,
    { from: "coordinator", to: ["@upstream_a"], kind: "fix_request", text: "Fix api.txt to v2-fixed." },
    env,
  );
  const staleSnap = await waitForSwarmStatus(swarmId, env, ["failed"]);
  return { swarmId, env, gateway, worktreeCreateCounts, staleSnap };
}

test("retryFailedWorkers preserves stale worker path, history, and retryability when cleanup rejects", async () => {
  const { repoDir, dataDir } = await initTempGitRepoForRetry("magpie-retry-cleanup-reject-");
  const { swarmId, env, gateway, worktreeCreateCounts, staleSnap } = await setupStaleDownstreamSwarm(repoDir, dataDir);
  const originalDownstream = staleSnap.workers.find((w) => w.name === "downstream_b");
  const callsBeforeRetry = gateway.getCalls("downstream_b");

  try {
    await assert.rejects(
      retryFailedWorkers(
        swarmId,
        {
          workers: ["downstream_b"],
          text: "Should abort on rejected cleanup",
          _cleanupWorktrees: async () => {
            throw new Error("Simulated rejected worktree cleanup EPERM");
          },
        },
        env,
      ),
      /Simulated rejected worktree cleanup EPERM/,
    );

    assert.ok(!getActiveSwarmIds().includes(swarmId), "Failed cleanup must not leak swarm in activeSwarms");
    assert.equal(
      gateway.getCalls("downstream_b"),
      callsBeforeRetry,
      "Worker must not be dispatched when cleanup rejects",
    );
    assert.equal(worktreeCreateCounts.get("downstream_b"), 1, "Worktree must not be recreated when cleanup rejects");

    const snapAfterReject = await getMagpieSwarmSnapshot(swarmId, env);
    assert.equal(snapAfterReject.status, "failed");
    assert.equal(snapAfterReject.canRetryLive, true, "Swarm must remain retryable after rejected cleanup");
    assert.equal(
      snapAfterReject.board.filter((m) => m.text.includes("Should abort on rejected cleanup")).length,
      0,
      "Rejected cleanup must not append orphan retry board messages",
    );

    const downstreamAfterReject = snapAfterReject.workers.find((w) => w.name === "downstream_b");
    assert.equal(downstreamAfterReject.status, "failed");
    assert.equal(downstreamAfterReject.worktreePath, originalDownstream.worktreePath);
    assert.equal(downstreamAfterReject.branch, originalDownstream.branch);
    assert.equal(downstreamAfterReject.baseCommit, originalDownstream.baseCommit);
    assert.deepEqual(downstreamAfterReject.filesModified, originalDownstream.filesModified);
    assert.equal(downstreamAfterReject.diffStat, originalDownstream.diffStat);
    assert.equal(fs.existsSync(originalDownstream.worktreePath), true);

    // Subsequent retry must still clean up the original stale worktree path and succeed
    const cleanedPaths = [];
    await retryFailedWorkers(
      swarmId,
      {
        workers: ["downstream_b"],
        _cleanupWorktrees: async (args) => {
          cleanedPaths.push(...args.worktrees.map((w) => path.resolve(w.worktreePath)));
          return cleanupSwarmWorktrees(args);
        },
      },
      env,
    );
    const finalSnap = await waitForSwarmStatus(swarmId, env, ["completed", "failed"]);
    assert.equal(finalSnap.status, "completed");
    assert.deepEqual(cleanedPaths, [path.resolve(originalDownstream.worktreePath)]);
    assert.equal(worktreeCreateCounts.get("downstream_b"), 2);
  } finally {
    await gateway.close();
    await fsp.rm(repoDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("retryFailedWorkers verifies resolved {removed, errors} and unconfirmed removals before invalidating or dispatching", async () => {
  const { repoDir, dataDir } = await initTempGitRepoForRetry("magpie-retry-cleanup-resolved-err-");
  const { swarmId, env, gateway, worktreeCreateCounts, staleSnap } = await setupStaleDownstreamSwarm(repoDir, dataDir);
  const originalDownstream = staleSnap.workers.find((w) => w.name === "downstream_b");
  const callsBeforeRetry = gateway.getCalls("downstream_b");

  try {
    // 1. Resolved { removed: [], errors: [...] } must fail retry without invalidating or dispatching
    await assert.rejects(
      retryFailedWorkers(
        swarmId,
        {
          workers: ["downstream_b"],
          text: "Should abort on resolved errors",
          _cleanupWorktrees: async () => ({
            removed: [],
            errors: ["Simulated resolved worktree cleanup EPERM"],
          }),
        },
        env,
      ),
      /Simulated resolved worktree cleanup EPERM/,
    );

    assert.ok(!getActiveSwarmIds().includes(swarmId), "Failed cleanup must not leak swarm in activeSwarms");
    assert.equal(
      gateway.getCalls("downstream_b"),
      callsBeforeRetry,
      "Worker must not be dispatched on returned errors",
    );
    assert.equal(worktreeCreateCounts.get("downstream_b"), 1);

    const snapAfterResolvedErr = await getMagpieSwarmSnapshot(swarmId, env);
    assert.equal(snapAfterResolvedErr.status, "failed");
    assert.equal(snapAfterResolvedErr.canRetryLive, true);
    assert.equal(
      snapAfterResolvedErr.board.filter((m) => m.text.includes("Should abort on resolved errors")).length,
      0,
    );
    const downstreamAfterErr = snapAfterResolvedErr.workers.find((w) => w.name === "downstream_b");
    assert.equal(downstreamAfterErr.status, "failed");
    assert.equal(downstreamAfterErr.worktreePath, originalDownstream.worktreePath);
    assert.deepEqual(downstreamAfterErr.filesModified, originalDownstream.filesModified);
    assert.equal(downstreamAfterErr.diffStat, originalDownstream.diffStat);

    // 2. Resolved { removed: [], errors: [] } (removal not confirmed) must also fail and keep worker intact
    await assert.rejects(
      retryFailedWorkers(
        swarmId,
        {
          workers: ["downstream_b"],
          text: "Should abort on unconfirmed removal",
          _cleanupWorktrees: async () => ({ removed: [], errors: [] }),
        },
        env,
      ),
      /removal was not confirmed/i,
    );

    assert.equal(gateway.getCalls("downstream_b"), callsBeforeRetry);
    const snapAfterUnconfirmed = await getMagpieSwarmSnapshot(swarmId, env);
    assert.equal(snapAfterUnconfirmed.status, "failed");
    assert.equal(snapAfterUnconfirmed.canRetryLive, true);
    assert.equal(
      snapAfterUnconfirmed.workers.find((w) => w.name === "downstream_b").worktreePath,
      originalDownstream.worktreePath,
    );

    // 3. Subsequent retry with real cleanup succeeds cleanly
    await retryFailedWorkers(swarmId, { workers: ["downstream_b"] }, env);
    const finalSnap = await waitForSwarmStatus(swarmId, env, ["completed", "failed"]);
    assert.equal(finalSnap.status, "completed");
    assert.equal(worktreeCreateCounts.get("downstream_b"), 2);
  } finally {
    await gateway.close();
    await fsp.rm(repoDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("retryFailedWorkers prevents dispatch on partial stale worktree cleanup failure and keeps failed entry retryable", async () => {
  const { repoDir, dataDir } = await initTempGitRepoForRetry("magpie-retry-cleanup-partial-");
  const { swarmId, env, gateway, worktreeCreateCounts, staleSnap } = await setupStaleDownstreamSwarm(repoDir, dataDir, {
    downstreamNames: ["downstream_b", "downstream_c"],
  });
  const origB = staleSnap.workers.find((w) => w.name === "downstream_b");
  const origC = staleSnap.workers.find((w) => w.name === "downstream_c");
  const callsBBefore = gateway.getCalls("downstream_b");
  const callsCBefore = gateway.getCalls("downstream_c");

  try {
    // Partial failure: actually delete downstream_b's worktree, fail on downstream_c
    await assert.rejects(
      retryFailedWorkers(
        swarmId,
        {
          workers: ["downstream_b", "downstream_c"],
          text: "Partial cleanup attempt",
          _cleanupWorktrees: async ({ workspaceRoot, worktrees }) => {
            const bTarget = worktrees.find((wt) => path.resolve(wt.worktreePath) === path.resolve(origB.worktreePath));
            assert.ok(bTarget, "Expected downstream_b worktree in cleanup batch");
            const partialResult = await cleanupSwarmWorktrees({ workspaceRoot, worktrees: [bTarget] });
            return {
              removed: partialResult.removed,
              errors: [...partialResult.errors, `Simulated partial EPERM for ${origC.worktreePath}`],
            };
          },
        },
        env,
      ),
      /Simulated partial EPERM/,
    );

    // Neither worker may be dispatched on partial failure
    assert.ok(!getActiveSwarmIds().includes(swarmId));
    assert.equal(
      gateway.getCalls("downstream_b"),
      callsBBefore,
      "downstream_b must not be dispatched on partial failure",
    );
    assert.equal(
      gateway.getCalls("downstream_c"),
      callsCBefore,
      "downstream_c must not be dispatched on partial failure",
    );
    assert.equal(worktreeCreateCounts.get("downstream_b"), 1);
    assert.equal(worktreeCreateCounts.get("downstream_c"), 1);

    const snapAfterPartial = await getMagpieSwarmSnapshot(swarmId, env);
    assert.equal(snapAfterPartial.status, "failed");
    assert.equal(snapAfterPartial.canRetryLive, true);
    assert.equal(
      snapAfterPartial.board.filter((m) => m.text.includes("Partial cleanup attempt")).length,
      0,
      "Partial failure must not append orphan retry board messages",
    );

    // downstream_b was actually removed on disk -> worktreePath cleared, status remains failed
    const bAfterPartial = snapAfterPartial.workers.find((w) => w.name === "downstream_b");
    assert.equal(bAfterPartial.status, "failed");
    assert.equal(bAfterPartial.worktreePath, null);

    // downstream_c failed removal -> original path and history preserved so it stays retryable
    const cAfterPartial = snapAfterPartial.workers.find((w) => w.name === "downstream_c");
    assert.equal(cAfterPartial.status, "failed");
    assert.equal(cAfterPartial.worktreePath, origC.worktreePath);
    assert.deepEqual(cAfterPartial.filesModified, origC.filesModified);
    assert.equal(cAfterPartial.diffStat, origC.diffStat);
    assert.equal(fs.existsSync(origC.worktreePath), true);

    // Subsequent retry cleans up only downstream_c's preserved worktree and rebuilds both
    const secondCleanupPaths = [];
    await retryFailedWorkers(
      swarmId,
      {
        workers: ["downstream_b", "downstream_c"],
        _cleanupWorktrees: async (args) => {
          secondCleanupPaths.push(...args.worktrees.map((w) => path.resolve(w.worktreePath)));
          return cleanupSwarmWorktrees(args);
        },
      },
      env,
    );
    const finalSnap = await waitForSwarmStatus(swarmId, env, ["completed", "failed"]);
    assert.equal(finalSnap.status, "completed");
    assert.deepEqual(secondCleanupPaths, [path.resolve(origC.worktreePath)]);
    assert.equal(worktreeCreateCounts.get("downstream_b"), 2);
    assert.equal(worktreeCreateCounts.get("downstream_c"), 2);
  } finally {
    await gateway.close();
    await fsp.rm(repoDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("retryFailedWorkers reserves retry synchronously during stale worktree cleanup and respects concurrent stop", async () => {
  const { repoDir, dataDir } = await initTempGitRepoForRetry("magpie-retry-stale-reserve-");
  const { swarmId, env, gateway, worktreeCreateCounts } = await setupStaleDownstreamSwarm(repoDir, dataDir);
  const cleanupEntered = createDeferred();
  const releaseCleanup = createDeferred();
  let cleanupCalls = 0;

  try {
    const retry1Promise = retryFailedWorkers(
      swarmId,
      {
        workers: ["downstream_b"],
        text: "Primary stale retry",
        _cleanupWorktrees: async (args) => {
          cleanupCalls += 1;
          cleanupEntered.resolve();
          await releaseCleanup.promise;
          return cleanupSwarmWorktrees(args);
        },
      },
      env,
    );

    await cleanupEntered.promise;
    assert.equal(cleanupCalls, 1);

    // Live meta must report canRetryLive: false while retry cleanup is in progress
    assert.equal(getMagpieSwarmLiveMeta(swarmId, env)?.canRetryLive, false);

    // Concurrent duplicate retry must reject synchronously without invoking cleanup
    await assert.rejects(
      retryFailedWorkers(swarmId, { workers: ["downstream_b"], text: "Duplicate stale retry" }, env),
      /already has a retry in progress/i,
    );
    assert.equal(cleanupCalls, 1);

    // Concurrent stop during cleanup must win and prevent retry from dispatching
    const stopSnap = await stopMagpieSwarm(swarmId, env, { cleanupWorktrees: true });
    assert.equal(stopSnap.status, "stopped");
    assert.ok(!getActiveSwarmIds().includes(swarmId));

    releaseCleanup.resolve();
    await assert.rejects(retry1Promise, /Cannot retry stopped swarm/i);

    assert.ok(!getActiveSwarmIds().includes(swarmId));
    assert.equal(worktreeCreateCounts.get("downstream_b"), 1, "Stopped swarm must not recreate worktree");
    const diskSnap = await getMagpieSwarmSnapshot(swarmId, env);
    assert.equal(diskSnap.status, "stopped");
    assert.equal(diskSnap.board.filter((m) => m.text.includes("Primary stale retry")).length, 0);
  } finally {
    releaseCleanup.resolve();
    await gateway.close();
    await fsp.rm(repoDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

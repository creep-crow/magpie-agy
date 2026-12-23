import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  formatSwarmSnapshotMarkdown,
  MAX_STRUCTURED_SNAPSHOT_BYTES,
  MagpieMcpServer,
  trimDeltaForPayload,
  trimSnapshotForPayload,
  trimSnapshotForPayloadWithMeta,
} from "./mcp-server.mjs";
import { getMagpieSwarmSnapshot } from "./swarm-engine.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY_FILE = path.join(REPO_ROOT, "scripts", "mcp-server.mjs");

function buildInitializeFrame() {
  const body = Buffer.from(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "test", version: "1.0.0" },
      },
    }),
    "utf8",
  );
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "utf8"), body]);
}

test("mcp-server.mjs starts CLI and stdio MCP server through symlinked directory and file", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-symlink-test-"));
  try {
    const dirLink = path.join(tmp, "plugin-link");
    fs.symlinkSync(REPO_ROOT, dirLink);
    const dirLinkedEntry = path.join(dirLink, "scripts", "mcp-server.mjs");

    const fileLink = path.join(tmp, "mcp-server-link.mjs");
    fs.symlinkSync(ENTRY_FILE, fileLink);

    const frame = buildInitializeFrame();

    for (const entryPath of [dirLinkedEntry, fileLink]) {
      const cliRes = spawnSync(process.execPath, [entryPath, "--cli", "help"], {
        encoding: "utf8",
        timeout: 5000,
      });
      assert.equal(cliRes.status, 0);
      assert.match(cliRes.stdout, /magpie-bridge CLI v/);

      const mcpRes = spawnSync(process.execPath, [entryPath], {
        input: frame,
        encoding: "utf8",
        timeout: 5000,
      });
      assert.equal(mcpRes.status, 0);
      assert.match(mcpRes.stdout, /"serverInfo":\{"name":"magpie-bridge"/);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("mcp-server.mjs skips startup when imported programmatically without a script path", () => {
  const entryUrl = pathToFileURL(ENTRY_FILE).href;
  const res = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { MagpieMcpServer } from ${JSON.stringify(entryUrl)}; console.log(typeof MagpieMcpServer);`,
    ],
    {
      encoding: "utf8",
      timeout: 5000,
    },
  );
  assert.equal(res.status, 0);
  assert.equal(res.stdout.trim(), "function");
});

function buildTrimPayload(
  boardKey,
  {
    messageCount = 20,
    msgLen = 200,
    summaryLen = 200,
    verifyLen = 200,
    filesReadCount = 15,
    includeCleanupErrors = true,
  } = {},
) {
  const messages = Array.from({ length: messageCount }, (_, idx) => ({
    seq: idx + 1,
    from: "worker-a",
    text: `msg-${idx + 1}-${"M".repeat(msgLen)}`,
  }));
  const payload = {
    swarmId: "swarm_trim_test",
    status: "running",
    revision: 3,
    [boardKey]: messages,
    workers: [
      {
        name: "worker-a",
        status: "running",
        task: `task-${"T".repeat(summaryLen)}`,
        filesRead: Array.from({ length: filesReadCount }, (_, idx) => `src/file-${idx + 1}.mjs`),
        verifyResult: {
          exitCode: 1,
          stdout: `out-${"O".repeat(verifyLen)}`,
          stderr: `err-${"E".repeat(verifyLen)}`,
          output: `all-${"A".repeat(verifyLen)}`,
        },
        lastSummary: `sum-${"S".repeat(summaryLen)}`,
        error: `err-${"X".repeat(summaryLen)}`,
      },
    ],
  };
  if (includeCleanupErrors) {
    payload.worktreeCleanupErrors = [`cleanup-${"C".repeat(summaryLen)}`];
  }
  return payload;
}

function normalizeBoardKey(trimmed, boardKey) {
  const { [boardKey]: entries, ...rest } = trimmed;
  return { ...rest, entries };
}

test("payload trimming guards non-object inputs and fast-paths under-budget payloads", () => {
  assert.equal(MAX_STRUCTURED_SNAPSHOT_BYTES, 450 * 1024);

  for (const input of [null, undefined, "raw-string", 42]) {
    const snapRes = trimSnapshotForPayloadWithMeta(input, 100);
    const deltaRes = trimDeltaForPayload(input, 100);
    assert.deepEqual(snapRes, { trimmed: input, boardTrimmed: false, fitsBudget: true });
    assert.deepEqual(deltaRes, { trimmed: input, boardTrimmed: false, fitsBudget: true });
    assert.equal(trimSnapshotForPayload(input, 100), input);
  }

  const smallSnap = buildTrimPayload("board", {
    messageCount: 3,
    msgLen: 20,
    summaryLen: 20,
    verifyLen: 20,
    filesReadCount: 3,
  });
  const smallDelta = buildTrimPayload("boardDelta", {
    messageCount: 3,
    msgLen: 20,
    summaryLen: 20,
    verifyLen: 20,
    filesReadCount: 3,
  });

  const snapRes = trimSnapshotForPayloadWithMeta(smallSnap);
  const deltaRes = trimDeltaForPayload(smallDelta);
  assert.strictEqual(snapRes.trimmed, smallSnap);
  assert.strictEqual(deltaRes.trimmed, smallDelta);
  assert.equal(snapRes.boardTrimmed, false);
  assert.equal(deltaRes.boardTrimmed, false);
  assert.equal(snapRes.fitsBudget, true);
  assert.equal(deltaRes.fitsBudget, true);
  assert.strictEqual(trimSnapshotForPayload(smallSnap), smallSnap);
});

test("payload trimming truncates fields across stages with snapshot and delta parity", () => {
  const opts = {
    messageCount: 30,
    msgLen: 2000,
    summaryLen: 2000,
    verifyLen: 1000,
    filesReadCount: 60,
    includeCleanupErrors: true,
  };
  const snapPayload = buildTrimPayload("board", opts);
  const deltaPayload = buildTrimPayload("boardDelta", opts);

  // Stage 3 budget: forces board tail-slice to 25, msgChars/summaryChars to 700, verifyChars to 250, filesRead to 25.
  const stage3Budget = 24 * 1024;
  const snapRes = trimSnapshotForPayloadWithMeta(snapPayload, stage3Budget);
  const deltaRes = trimDeltaForPayload(deltaPayload, stage3Budget);

  assert.equal(snapRes.fitsBudget, true);
  assert.equal(deltaRes.fitsBudget, true);
  assert.equal(snapRes.boardTrimmed, true);
  assert.equal(deltaRes.boardTrimmed, true);

  assert.equal(snapRes.trimmed.board.length, 25);
  assert.equal(snapRes.trimmed.board[0].seq, 6);
  assert.equal(snapRes.trimmed.board[24].seq, 30);
  assert.ok(snapRes.trimmed.board[0].text.endsWith("... [truncated]"));
  assert.ok(snapRes.trimmed.board[0].text.length <= 700);

  const worker = snapRes.trimmed.workers[0];
  assert.ok(worker.task.endsWith("... [truncated]"));
  assert.ok(worker.task.length <= 700);
  assert.equal(worker.filesRead.length, 25);
  assert.equal(worker.verifyResult.exitCode, 1);
  assert.ok(worker.verifyResult.stdout.startsWith("... [truncated; showing tail]\n"));
  assert.ok(worker.verifyResult.stdout.length <= 250);
  assert.ok(worker.verifyResult.stderr.startsWith("... [truncated; showing tail]\n"));
  assert.ok(worker.verifyResult.stderr.length <= 250);
  assert.ok(worker.verifyResult.output.startsWith("... [truncated; showing tail]\n"));
  assert.ok(worker.verifyResult.output.length <= 250);
  assert.ok(worker.lastSummary.endsWith("... [truncated]"));
  assert.ok(worker.error.endsWith("... [truncated]"));
  assert.ok(snapRes.trimmed.worktreeCleanupErrors[0].endsWith("... [truncated]"));

  assert.deepEqual(normalizeBoardKey(snapRes.trimmed, "board"), normalizeBoardKey(deltaRes.trimmed, "boardDelta"));
  assert.deepEqual(trimSnapshotForPayload(snapPayload, stage3Budget), snapRes.trimmed);
});

test("payload trimming keeps boardTrimmed false when messages fit and omits absent worktreeCleanupErrors", () => {
  const opts = {
    messageCount: 5,
    msgLen: 5000,
    summaryLen: 5000,
    verifyLen: 2000,
    filesReadCount: 15,
    includeCleanupErrors: false,
  };
  const snapPayload = buildTrimPayload("board", opts);
  const deltaPayload = buildTrimPayload("boardDelta", opts);

  const budget = 20 * 1024;
  const snapRes = trimSnapshotForPayloadWithMeta(snapPayload, budget);
  const deltaRes = trimDeltaForPayload(deltaPayload, budget);

  assert.equal(snapRes.fitsBudget, true);
  assert.equal(deltaRes.fitsBudget, true);
  assert.equal(snapRes.boardTrimmed, false);
  assert.equal(deltaRes.boardTrimmed, false);
  assert.equal(snapRes.trimmed.board.length, 5);
  assert.equal(deltaRes.trimmed.boardDelta.length, 5);
  assert.equal("worktreeCleanupErrors" in snapRes.trimmed, false);
  assert.equal("worktreeCleanupErrors" in deltaRes.trimmed, false);
  assert.deepEqual(normalizeBoardKey(snapRes.trimmed, "board"), normalizeBoardKey(deltaRes.trimmed, "boardDelta"));
});

test("payload trimming reports fitsBudget false when even stage 4 exceeds budget", () => {
  const opts = {
    messageCount: 20,
    msgLen: 1000,
    summaryLen: 1000,
    verifyLen: 500,
    filesReadCount: 25,
    includeCleanupErrors: true,
  };
  const snapPayload = buildTrimPayload("board", opts);
  const deltaPayload = buildTrimPayload("boardDelta", opts);

  const tinyBudget = 512;
  const snapRes = trimSnapshotForPayloadWithMeta(snapPayload, tinyBudget);
  const deltaRes = trimDeltaForPayload(deltaPayload, tinyBudget);

  assert.equal(snapRes.fitsBudget, false);
  assert.equal(deltaRes.fitsBudget, false);
  assert.equal(snapRes.boardTrimmed, true);
  assert.equal(deltaRes.boardTrimmed, true);
  assert.equal(snapRes.trimmed.board.length, 12);
  assert.equal(snapRes.trimmed.board[0].seq, 9);
  assert.equal(snapRes.trimmed.workers[0].filesRead.length, 10);
  assert.ok(snapRes.trimmed.workers[0].task.length <= 300);
  assert.ok(snapRes.trimmed.workers[0].verifyResult.stdout.length <= 120);
  assert.deepEqual(normalizeBoardKey(snapRes.trimmed, "board"), normalizeBoardKey(deltaRes.trimmed, "boardDelta"));
});

const PARITY_TEST_MODEL = "openai/mock-parity-model";

function extractWorkerName(body) {
  const texts = [];
  if (typeof body?.instructions === "string") texts.push(body.instructions);
  if (Array.isArray(body?.messages)) {
    for (const m of body.messages) {
      if (typeof m?.content === "string") texts.push(m.content);
    }
  }
  const match = texts.join("\n").match(/You are worker @([a-zA-Z0-9._-]+)/);
  return match ? match[1] : "unknown";
}

async function createParityMockGateway(onCompletion) {
  const callsByWorker = new Map();
  const server = http.createServer((req, res) => {
    if (req.url?.includes("/v1/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: [{ id: PARITY_TEST_MODEL, owned_by: "openai", display_name: "Mock Parity", tool_call: true }],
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
      const workerName = extractWorkerName(body);
      const callNumber = (callsByWorker.get(workerName) || 0) + 1;
      callsByWorker.set(workerName, callNumber);
      try {
        const outcome = await onCompletion({ workerName, callNumber, req, res });
        if (res.writableEnded) return;
        if (outcome?.statusCode >= 400) {
          res.writeHead(outcome.statusCode, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: outcome.errorMessage || "Mock failure" } }));
          return;
        }
        const content = typeof outcome === "string" ? outcome : outcome?.content || `Done ${workerName} #${callNumber}`;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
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
    close: () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections?.();
      }),
  };
}

async function withIsolatedMcpEnv(gatewayBaseUrl, fn) {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-mcp-parity-"));
  const prevData = process.env.PLUGIN_DATA;
  const prevBaseUrl = process.env.MAGPIE_BASE_URL;
  const prevApiKey = process.env.MAGPIE_API_KEY;
  process.env.PLUGIN_DATA = tmpDir;
  process.env.MAGPIE_BASE_URL = gatewayBaseUrl;
  process.env.MAGPIE_API_KEY = "test-key";
  try {
    return await fn({ tmpDir, server: new MagpieMcpServer() });
  } finally {
    if (prevData === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = prevData;
    if (prevBaseUrl === undefined) delete process.env.MAGPIE_BASE_URL;
    else process.env.MAGPIE_BASE_URL = prevBaseUrl;
    if (prevApiKey === undefined) delete process.env.MAGPIE_API_KEY;
    else process.env.MAGPIE_API_KEY = prevApiKey;
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
}

async function waitForStatus(swarmId, statuses, timeoutMs = 10_000) {
  const allowed = new Set(Array.isArray(statuses) ? statuses : [statuses]);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snap = await getMagpieSwarmSnapshot(swarmId, process.env);
    if (snap && allowed.has(snap.status)) return snap;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${swarmId} to reach ${Array.from(allowed).join("|")}`);
}

test("UI tools require explicit swarmId while model and UI start tools share validation parity", async () => {
  await withIsolatedMcpEnv("http://127.0.0.1:1/v1", async ({ tmpDir, server }) => {
    for (const uiTool of [
      "magpie_ui_get_swarm",
      "magpie_ui_post_message",
      "magpie_ui_retry_swarm",
      "magpie_ui_stop_swarm",
      "magpie_ui_merge_worktrees",
    ]) {
      await assert.rejects(() => server.handleToolCall(uiTool, { swarmId: "   " }), /'swarmId' is required\./);
    }

    await assert.rejects(
      () => server.handleToolCall("magpie_ui_post_message", { swarmId: "swarm_any", text: "   " }),
      /'text' is required\./,
    );

    for (const startTool of ["magpie_swarm", "magpie_ui_start_swarm"]) {
      await assert.rejects(
        () =>
          server.handleToolCall(startTool, {
            workspaceRoot: tmpDir,
            allowWrite: "true",
            workers: [{ name: "w1", task: "noop" }],
          }),
        /'allowWrite' must be a boolean/,
      );
      await assert.rejects(
        () =>
          server.handleToolCall(startTool, {
            workspaceRoot: tmpDir,
            allowShell: false,
            verifyCommand: "echo hi",
            workers: [{ name: "w1", task: "noop" }],
          }),
        /allowShell/i,
      );
      await assert.rejects(
        () =>
          server.handleToolCall(startTool, {
            workspaceRoot: tmpDir,
            allowShell: true,
            deniedCommands: ["echo"],
            verifyCommand: "echo hi",
            workers: [{ name: "w1", task: "noop" }],
          }),
        /blocked by shell policy/i,
      );
      await assert.rejects(
        () =>
          server.handleToolCall(startTool, {
            workspaceRoot: tmpDir,
            allowedCommands: "npm test",
            workers: [{ name: "w1", task: "noop" }],
          }),
        /'allowedCommands' must be an array of strings/,
      );
    }
  });
});

test("model and UI lifecycle tools maintain parity across start, send, retry, stop, merge, and unchanged polls", async () => {
  let failOnce = true;
  let holdWorkers = false;
  let releaseHold = null;

  const gateway = await createParityMockGateway(async ({ workerName, req }) => {
    if (holdWorkers) {
      await new Promise((resolve) => {
        releaseHold = resolve;
        req.on("close", resolve);
      });
      return `Released ${workerName}`;
    }
    if (workerName === "flaky" && failOnce) {
      failOnce = false;
      return { statusCode: 500, errorMessage: "Simulated failure for retry parity" };
    }
    return `Completed ${workerName}`;
  });

  try {
    await withIsolatedMcpEnv(gateway.baseUrl, async ({ tmpDir, server }) => {
      // 1. Start parity: foreground model start + background UI start
      const modelStart = await server.handleToolCall("magpie_swarm", {
        title: "Model Start Parity",
        model: PARITY_TEST_MODEL,
        endpoint: "chat",
        workspaceRoot: tmpDir,
        inheritWorkspaceRules: false,
        background: false,
        workers: [{ name: "flaky", task: "Fail once then succeed on retry." }],
      });
      const failedSwarmId = modelStart.structuredContent.swarm.swarmId;
      assert.equal(modelStart.structuredContent.swarm.status, "failed");
      assert.match(modelStart.text, /Model Start Parity/);

      const uiStart = await server.handleToolCall("magpie_ui_start_swarm", {
        title: "UI Start Parity",
        model: PARITY_TEST_MODEL,
        endpoint: "chat",
        workspaceRoot: tmpDir,
        inheritWorkspaceRules: false,
        workers: [{ name: "steady", task: "Finish quickly." }],
      });
      const completedSwarmId = uiStart.structuredContent.swarm.swarmId;
      assert.equal(uiStart.text, `Started background swarm ${completedSwarmId}.`);
      const completedSnap = await waitForStatus(completedSwarmId, "completed");

      // 2. Send parity: missing text error, failed @all broadcast warning, non-running warning
      await assert.rejects(
        () => server.handleToolCall("magpie_swarm_control", { action: "send", swarmId: failedSwarmId, text: "  " }),
        /'text' is required when action='send'\./,
      );

      const modelFailedBroadcast = await server.handleToolCall("magpie_swarm_control", {
        action: "send",
        swarmId: failedSwarmId,
        to: "@all",
        text: "ping failed swarm",
      });
      assert.match(modelFailedBroadcast.text, /Broadcast `@all` does not wake completed workers on a failed swarm/);
      assert.equal(modelFailedBroadcast.structuredContent.swarm.board.at(-1).from, "coordinator");

      const uiFailedBroadcast = await server.handleToolCall("magpie_ui_post_message", {
        swarmId: failedSwarmId,
        to: "@all",
        text: "ui ping failed swarm",
      });
      assert.equal(uiFailedBroadcast.structuredContent.deliveryWarning, true);
      assert.match(uiFailedBroadcast.structuredContent.deliveryWarningMessage, /Broadcast @all does not wake workers/);
      assert.match(uiFailedBroadcast.text, /Broadcast @all does not wake completed workers on a failed swarm/);
      assert.equal(uiFailedBroadcast.structuredContent.swarm.board.at(-1).from, "user");

      const modelCompletedSend = await server.handleToolCall("magpie_swarm_control", {
        action: "send",
        swarmId: completedSwarmId,
        to: "@steady",
        text: "late note",
      });
      assert.match(modelCompletedSend.text, /Swarm is `completed`; no live worker is running/);

      const uiCompletedSend = await server.handleToolCall("magpie_ui_post_message", {
        swarmId: completedSwarmId,
        to: "@steady",
        text: "ui late note",
      });
      assert.equal(uiCompletedSend.structuredContent.deliveryWarning, true);
      assert.equal(
        uiCompletedSend.structuredContent.deliveryWarningMessage,
        "Swarm is completed and no live worker is running to process this message.",
      );

      // 3. Retry parity: model retry with explicit workers + UI retry without workers
      const modelRetry = await server.handleToolCall("magpie_swarm_control", {
        action: "retry",
        swarmId: failedSwarmId,
        workers: ["@flaky"],
        text: "try again",
      });
      assert.match(modelRetry.text, /Retried failed worker\(s\): @flaky\./);
      await waitForStatus(failedSwarmId, "completed");

      failOnce = true;
      const failedSwarm2 = await server.handleToolCall("magpie_swarm", {
        title: "UI Retry Parity",
        model: PARITY_TEST_MODEL,
        endpoint: "chat",
        workspaceRoot: tmpDir,
        inheritWorkspaceRules: false,
        background: false,
        workers: [{ name: "flaky", task: "Fail once then recover via UI." }],
      });
      const failedSwarm2Id = failedSwarm2.structuredContent.swarm.swarmId;
      const uiRetry = await server.handleToolCall("magpie_ui_retry_swarm", {
        swarmId: failedSwarm2Id,
        workers: "flaky",
      });
      assert.equal(uiRetry.text, `Retried failed worker(s) in ${failedSwarm2Id}: @flaky.`);
      await waitForStatus(failedSwarm2Id, "completed");

      // 4. Unchanged poll parity: live-meta branch vs disk-snapshot branch
      const pollsBefore = server.stats.unchangedPolls;
      const liveUnchanged = await server.handleToolCall("magpie_ui_get_swarm", {
        swarmId: completedSwarmId,
        sinceRevision: (await getMagpieSwarmSnapshot(completedSwarmId, process.env)).revision,
      });
      assert.equal(server.stats.unchangedPolls, pollsBefore + 1);
      assert.equal(liveUnchanged.structuredContent.unchanged, true);
      assert.equal(liveUnchanged.structuredContent.swarmId, completedSwarmId);
      assert.equal(typeof liveUnchanged.structuredContent.canRetryLive, "boolean");
      assert.match(liveUnchanged.text, new RegExp(`^Swarm ${completedSwarmId}: unchanged \\(rev \\d+\\)$`));

      const diskSwarmId = "swarm_disk_only_parity";
      const swarmsDir = path.join(tmpDir, "swarms");
      await fsp.mkdir(swarmsDir, { recursive: true });
      await fsp.writeFile(
        path.join(swarmsDir, `${diskSwarmId}.json`),
        JSON.stringify({
          swarmId: diskSwarmId,
          title: "Disk Only Swarm",
          status: "completed",
          revision: 7,
          updatedAt: completedSnap.updatedAt,
          workers: [],
          board: [],
        }),
        "utf8",
      );
      const diskUnchanged = await server.handleToolCall("magpie_ui_get_swarm", {
        swarmId: diskSwarmId,
        sinceRevision: 7,
      });
      assert.equal(server.stats.unchangedPolls, pollsBefore + 2);
      assert.deepEqual(diskUnchanged, {
        text: `Swarm ${diskSwarmId}: unchanged (rev 7)`,
        structuredContent: {
          unchanged: true,
          swarmId: diskSwarmId,
          revision: 7,
          updatedAt: completedSnap.updatedAt,
          status: "completed",
          canRetryLive: false,
        },
      });

      // 5. Stop parity: preserved worktrees (cleanupWorktrees: false) vs cleaned (default)
      holdWorkers = true;
      const holdSwarm1 = await server.handleToolCall("magpie_ui_start_swarm", {
        title: "Stop Model Parity",
        model: PARITY_TEST_MODEL,
        endpoint: "chat",
        workspaceRoot: tmpDir,
        inheritWorkspaceRules: false,
        workers: [{ name: "holder1", task: "Wait to be stopped." }],
      });
      const holdSwarm1Id = holdSwarm1.structuredContent.swarm.swarmId;
      const modelStopPreserved = await server.handleToolCall("magpie_swarm_control", {
        action: "stop",
        swarmId: holdSwarm1Id,
        cleanupWorktrees: false,
      });
      assert.match(modelStopPreserved.text, /Swarm stop requested \(isolated worktrees preserved\)\./);

      const holdSwarm2 = await server.handleToolCall("magpie_ui_start_swarm", {
        title: "Stop UI Parity",
        model: PARITY_TEST_MODEL,
        endpoint: "chat",
        workspaceRoot: tmpDir,
        inheritWorkspaceRules: false,
        workers: [{ name: "holder2", task: "Wait to be stopped by UI." }],
      });
      const holdSwarm2Id = holdSwarm2.structuredContent.swarm.swarmId;
      const uiStopPreserved = await server.handleToolCall("magpie_ui_stop_swarm", {
        swarmId: holdSwarm2Id,
        cleanupWorktrees: false,
      });
      assert.equal(uiStopPreserved.text, `Stopped swarm ${holdSwarm2Id} (isolated worktrees preserved).`);

      const uiStopCleaned = await server.handleToolCall("magpie_ui_stop_swarm", {
        swarmId: holdSwarm2Id,
      });
      assert.equal(uiStopCleaned.text, `Stopped swarm ${holdSwarm2Id} and cleaned up temporary worktrees.`);
      holdWorkers = false;
      releaseHold?.();

      // 6. Merge parity: identical markdown text and structuredContent
      const modelMerge = await server.handleToolCall("magpie_swarm_control", {
        action: "merge",
        swarmId: completedSwarmId,
      });
      const uiMerge = await server.handleToolCall("magpie_ui_merge_worktrees", {
        swarmId: completedSwarmId,
      });
      assert.equal(uiMerge.text, modelMerge.text);
      assert.deepEqual(uiMerge.structuredContent, modelMerge.structuredContent);
    });
  } finally {
    await gateway.close();
  }
});

test("formatSwarmSnapshotMarkdown includes timeout indicator and bounded stderr/stdout tail for failed verifications", () => {
  const md = formatSwarmSnapshotMarkdown({
    swarmId: "sw_verify_md",
    title: "Verify Markdown Tail Test",
    status: "failed",
    workspaceRoot: "/tmp/repo",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:10.000Z",
    workers: [
      {
        name: "passing-worker",
        role: "author",
        phase: 0,
        status: "done",
        model: "codex/gpt-6.2-astra",
        stepsExecuted: 3,
        wakeups: 1,
        tokens: { prompt: 100, completion: 50 },
        verifyResult: {
          command: "npm test",
          exitCode: 0,
          timedOut: false,
          durationMs: 1200,
          stdout: "all 10 tests passed",
          stderr: "",
        },
      },
      {
        name: "stderr-worker",
        role: "author",
        phase: 1,
        status: "failed",
        model: "codex/gpt-6.2-astra",
        stepsExecuted: 5,
        wakeups: 2,
        tokens: { prompt: 200, completion: 80 },
        error: "Verification failed (exit code 1) for `npm test`.",
        verifyResult: {
          command: "npm test -- src/auth.test.ts",
          exitCode: 1,
          timedOut: false,
          durationMs: 4200,
          stdout: "Test Suites: 1 failed, 1 total",
          stderr: [
            "line 1",
            "line 2",
            "line 3",
            "line 4",
            "line 5",
            "line 6",
            "FAIL src/auth.test.ts",
            "AssertionError: expected 401 to equal 200",
          ].join("\n"),
        },
      },
      {
        name: "timeout-stdout-worker",
        role: "verifier",
        phase: 1,
        status: "failed",
        model: "codex/gpt-6.2-astra",
        stepsExecuted: 2,
        wakeups: 1,
        tokens: { prompt: 120, completion: 30 },
        error: "Verification failed (exit code -1, timed out) for `npm run e2e`.",
        verifyResult: {
          command: "npm run e2e",
          exitCode: -1,
          timedOut: true,
          durationMs: 30000,
          stdout: "Running e2e...\nTimed out waiting for /health",
          stderr: "   \n  ",
        },
      },
    ],
    board: [],
  });

  assert.ok(md.includes("| verify: ✅ PASS"));
  assert.ok(!md.includes("all 10 tests passed"), "Passing worker should not emit verify failure tail");
  assert.ok(md.includes("| verify: ❌ EXIT 1"));
  assert.ok(md.includes("- **Verify stderr**:"));
  assert.ok(md.includes("AssertionError: expected 401 to equal 200"));
  assert.ok(!md.includes("line 1\nline 2"), "Verify stderr tail should be bounded to the last lines");
  assert.ok(md.includes("| verify: ❌ EXIT -1 (TIMEOUT)"));
  assert.ok(md.includes("- **Verify stdout**:"));
  assert.ok(md.includes("Timed out waiting for /health"));
});

test("transport trimVerifyResult preserves marked final error tail across stages including stdout fallback", () => {
  const uniqueStderrError = "AssertionError: UNIQUE_TRANSPORT_STDERR_4401";
  const uniqueStdoutError = "AssertionError: UNIQUE_TRANSPORT_STDOUT_4402";
  const hugeProgress = `${"progress-line-".padEnd(100, "p")}\n`.repeat(220); // > 22,000 chars

  const buildPayload = (boardKey) => ({
    swarmId: "sw_transport_tail",
    title: "Transport Tail Preservation Test",
    status: "failed",
    revision: 5,
    [boardKey]: Array.from({ length: 30 }, (_, idx) => ({
      seq: idx + 1,
      from: "system",
      text: `msg-${idx + 1}-${"M".repeat(2000)}`,
    })),
    workers: [
      {
        name: "stderr-tail-worker",
        role: "author",
        phase: 0,
        status: "failed",
        model: "codex/gpt-6.2-astra",
        task: `task-${"T".repeat(1500)}`,
        filesRead: [],
        verifyResult: {
          command: "npm test",
          exitCode: 1,
          timedOut: false,
          durationMs: 3200,
          stdout: "running suite...\n",
          stderr: `${hugeProgress}${uniqueStderrError}\n`,
        },
        error: `Verification failed: ${uniqueStderrError}`,
      },
      {
        name: "stdout-tail-worker",
        role: "verifier",
        phase: 0,
        status: "failed",
        model: "codex/gpt-6.2-astra",
        task: `task-${"T".repeat(1500)}`,
        filesRead: [],
        verifyResult: {
          command: "npm run check",
          exitCode: 2,
          timedOut: false,
          durationMs: 4100,
          stdout: `${hugeProgress}${uniqueStdoutError}\n`,
          stderr: "",
        },
        error: `Verification failed: ${uniqueStdoutError}`,
      },
    ],
  });

  // Force stage 3 trimming (verifyChars = 250) on both snapshot and delta
  const stage3Budget = 24 * 1024;
  const snapRes = trimSnapshotForPayloadWithMeta(buildPayload("board"), stage3Budget);
  const deltaRes = trimDeltaForPayload(buildPayload("boardDelta"), stage3Budget);

  assert.equal(snapRes.fitsBudget, true);
  assert.equal(deltaRes.fitsBudget, true);

  for (const trimmed of [snapRes.trimmed, deltaRes.trimmed]) {
    const stderrWorker = trimmed.workers.find((w) => w.name === "stderr-tail-worker");
    const stdoutWorker = trimmed.workers.find((w) => w.name === "stdout-tail-worker");

    assert.ok(stderrWorker.verifyResult.stderr.length <= 250);
    assert.ok(stderrWorker.verifyResult.stderr.startsWith("... [truncated; showing tail]\n"));
    assert.ok(stderrWorker.verifyResult.stderr.includes(uniqueStderrError));

    assert.equal(stdoutWorker.verifyResult.stderr, "");
    assert.ok(stdoutWorker.verifyResult.stdout.length <= 250);
    assert.ok(stdoutWorker.verifyResult.stdout.startsWith("... [truncated; showing tail]\n"));
    assert.ok(stdoutWorker.verifyResult.stdout.includes(uniqueStdoutError));
  }

  // Markdown formatting of the trimmed snapshot still surfaces both unique final errors
  const md = formatSwarmSnapshotMarkdown(snapRes.trimmed);
  assert.ok(md.includes("- **Verify stderr**:"));
  assert.ok(md.includes(uniqueStderrError));
  assert.ok(md.includes("- **Verify stdout**:"));
  assert.ok(md.includes(uniqueStdoutError));

  // Even at stage 4 (verifyChars = 120), final error tokens remain intact within budget
  const stage4Res = trimSnapshotForPayloadWithMeta(buildPayload("board"), 512);
  const stage4Stderr = stage4Res.trimmed.workers.find((w) => w.name === "stderr-tail-worker").verifyResult.stderr;
  const stage4Stdout = stage4Res.trimmed.workers.find((w) => w.name === "stdout-tail-worker").verifyResult.stdout;
  assert.ok(stage4Stderr.length <= 120);
  assert.ok(stage4Stderr.startsWith("... [truncated; showing tail]\n"));
  assert.ok(stage4Stderr.includes(uniqueStderrError));
  assert.ok(stage4Stdout.length <= 120);
  assert.ok(stage4Stdout.startsWith("... [truncated; showing tail]\n"));
  assert.ok(stage4Stdout.includes(uniqueStdoutError));
});

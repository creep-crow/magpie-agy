import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  MAX_STRUCTURED_SNAPSHOT_BYTES,
  trimSnapshotForPayload,
  trimSnapshotForPayloadWithMeta,
  trimDeltaForPayload
} from "./mcp-server.mjs";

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
        clientInfo: { name: "test", version: "1.0.0" }
      }
    }),
    "utf8"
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
        timeout: 5000
      });
      assert.equal(cliRes.status, 0);
      assert.match(cliRes.stdout, /magpie-bridge CLI v/);

      const mcpRes = spawnSync(process.execPath, [entryPath], {
        input: frame,
        encoding: "utf8",
        timeout: 5000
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
      `import { MagpieMcpServer } from ${JSON.stringify(entryUrl)}; console.log(typeof MagpieMcpServer);`
    ],
    {
      encoding: "utf8",
      timeout: 5000
    }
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
    includeCleanupErrors = true
  } = {}
) {
  const messages = Array.from({ length: messageCount }, (_, idx) => ({
    seq: idx + 1,
    from: "worker-a",
    text: `msg-${idx + 1}-${"M".repeat(msgLen)}`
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
          output: `all-${"A".repeat(verifyLen)}`
        },
        lastSummary: `sum-${"S".repeat(summaryLen)}`,
        error: `err-${"X".repeat(summaryLen)}`
      }
    ]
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
    filesReadCount: 3
  });
  const smallDelta = buildTrimPayload("boardDelta", {
    messageCount: 3,
    msgLen: 20,
    summaryLen: 20,
    verifyLen: 20,
    filesReadCount: 3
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
    includeCleanupErrors: true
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
  assert.ok(worker.verifyResult.stdout.endsWith("... [truncated]"));
  assert.ok(worker.verifyResult.stdout.length <= 250);
  assert.ok(worker.verifyResult.stderr.endsWith("... [truncated]"));
  assert.ok(worker.verifyResult.output.endsWith("... [truncated]"));
  assert.ok(worker.lastSummary.endsWith("... [truncated]"));
  assert.ok(worker.error.endsWith("... [truncated]"));
  assert.ok(snapRes.trimmed.worktreeCleanupErrors[0].endsWith("... [truncated]"));

  assert.deepEqual(
    normalizeBoardKey(snapRes.trimmed, "board"),
    normalizeBoardKey(deltaRes.trimmed, "boardDelta")
  );
  assert.deepEqual(trimSnapshotForPayload(snapPayload, stage3Budget), snapRes.trimmed);
});

test("payload trimming keeps boardTrimmed false when messages fit and omits absent worktreeCleanupErrors", () => {
  const opts = {
    messageCount: 5,
    msgLen: 5000,
    summaryLen: 5000,
    verifyLen: 2000,
    filesReadCount: 15,
    includeCleanupErrors: false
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
  assert.deepEqual(
    normalizeBoardKey(snapRes.trimmed, "board"),
    normalizeBoardKey(deltaRes.trimmed, "boardDelta")
  );
});

test("payload trimming reports fitsBudget false when even stage 4 exceeds budget", () => {
  const opts = {
    messageCount: 20,
    msgLen: 1000,
    summaryLen: 1000,
    verifyLen: 500,
    filesReadCount: 25,
    includeCleanupErrors: true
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
  assert.deepEqual(
    normalizeBoardKey(snapRes.trimmed, "board"),
    normalizeBoardKey(deltaRes.trimmed, "boardDelta")
  );
});

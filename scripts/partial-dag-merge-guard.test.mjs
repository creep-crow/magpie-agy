import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { MagpieMcpServer } from "./mcp-server.mjs";
import {
  getMagpieSwarmSnapshot,
  mergeMagpieSwarmWorktrees,
  retryFailedWorkers,
  startMagpieSwarm,
  stopMagpieSwarm,
} from "./swarm-engine.mjs";

const execFileAsync = promisify(execFile);
const SWARM_ENGINE_URL = pathToFileURL(path.resolve(import.meta.dirname, "swarm-engine.mjs")).href;

function runGitSync(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

async function initTempGitRepo(prefix) {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  const repoDir = path.join(tmpRoot, "repo");
  const dataDir = path.join(tmpRoot, "data");
  await fsp.mkdir(repoDir, { recursive: true });
  await fsp.mkdir(dataDir, { recursive: true });
  runGitSync(["init"], repoDir);
  runGitSync(["config", "user.email", "test@example.com"], repoDir);
  runGitSync(["config", "user.name", "Test User"], repoDir);
  await fsp.writeFile(path.join(repoDir, "README.md"), "# dag-partial-merge\n", "utf8");
  runGitSync(["add", "."], repoDir);
  runGitSync(["commit", "-m", "initial"], repoDir);
  return { tmpRoot, repoDir, dataDir };
}

async function startScriptedMockGateway(handler) {
  const workerTurns = new Map();
  const server = http.createServer(async (req, res) => {
    if (req.url === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            {
              id: "mock/test-model",
              owned_by: "mock",
              tool_call: true,
              reasoning: false,
            },
          ],
        }),
      );
      return;
    }

    let raw = "";
    for await (const chunk of req) raw += chunk.toString("utf8");
    const body = raw ? JSON.parse(raw) : {};
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const sysMsg = messages.find((m) => m.role === "system")?.content || "";
    const match = /You are worker @([^\s,.\n]+)/.exec(String(sysMsg));
    const workerName = match ? match[1] : "unknown";
    const turn = workerTurns.get(workerName) || 0;
    workerTurns.set(workerName, turn + 1);

    const outcome = await handler({ workerName, turn, body, messages });
    if (outcome?.status && outcome.status >= 400) {
      res.writeHead(outcome.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(outcome.body || { error: { message: "mock error" } }));
      return;
    }

    const msg = {
      role: "assistant",
      content: outcome?.content ?? "",
      ...(Array.isArray(outcome?.toolCalls) && outcome.toolCalls.length > 0 ? { tool_calls: outcome.toolCalls } : {}),
    };
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        id: `chatcmpl-${workerName}-${turn}`,
        object: "chat.completion",
        choices: [
          {
            index: 0,
            message: msg,
            finish_reason: msg.tool_calls ? "tool_calls" : "stop",
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }),
    );
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function waitForSwarmTerminal(swarmId, env, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let lastSnap = null;
  while (Date.now() < deadline) {
    lastSnap = await getMagpieSwarmSnapshot(swarmId, env);
    if (
      lastSnap &&
      (lastSnap.status === "completed" || lastSnap.status === "failed" || lastSnap.status === "stopped")
    ) {
      return lastSnap;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for swarm ${swarmId}; last status=${lastSnap?.status}`);
}

function createFourWorkerDagHandler(state) {
  return ({ workerName, turn, messages }) => {
    if (workerName === "A") {
      if (turn === 0) {
        return {
          toolCalls: [
            {
              id: "call_a_write",
              type: "function",
              function: {
                name: "write_file",
                arguments: JSON.stringify({ path: "a.txt", content: "from-A\n" }),
              },
            },
          ],
        };
      }
      return {
        toolCalls: [
          {
            id: "call_a_done",
            type: "function",
            function: {
              name: "finish_task",
              arguments: JSON.stringify({ summary: "Wrote a.txt" }),
            },
          },
        ],
      };
    }

    if (workerName === "B") {
      if (turn === 0) {
        return {
          toolCalls: [
            {
              id: "call_b_write",
              type: "function",
              function: {
                name: "write_file",
                arguments: JSON.stringify({ path: "b.txt", content: "from-B\n" }),
              },
            },
          ],
        };
      }
      return {
        toolCalls: [
          {
            id: "call_b_done",
            type: "function",
            function: {
              name: "finish_task",
              arguments: JSON.stringify({ summary: "Wrote b.txt" }),
            },
          },
        ],
      };
    }

    if (workerName === "C") {
      if (state.failC) {
        return {
          status: 500,
          body: { error: { message: "Simulated transient failure in C" } },
        };
      }
      if (!state.cWrote) {
        state.cWrote = true;
        return {
          toolCalls: [
            {
              id: "call_c_write",
              type: "function",
              function: {
                name: "write_file",
                arguments: JSON.stringify({ path: "c.txt", content: "from-C\n" }),
              },
            },
          ],
        };
      }
      return {
        toolCalls: [
          {
            id: "call_c_done",
            type: "function",
            function: {
              name: "finish_task",
              arguments: JSON.stringify({ summary: "Wrote c.txt" }),
            },
          },
        ],
      };
    }

    if (workerName === "D") {
      // Read upstream files b.txt and c.txt to prove staging preserved both upstream branches
      if (turn === 0) {
        return {
          toolCalls: [
            {
              id: "call_d_read_b",
              type: "function",
              function: {
                name: "read_file",
                arguments: JSON.stringify({ path: "b.txt" }),
              },
            },
            {
              id: "call_d_read_c",
              type: "function",
              function: {
                name: "read_file",
                arguments: JSON.stringify({ path: "c.txt" }),
              },
            },
          ],
        };
      }
      if (turn === 1) {
        const toolResults = messages.filter((m) => m.role === "tool").map((m) => String(m.content || ""));
        state.dReadOutputs = toolResults;
        const combined = `from-D|sawB=${toolResults.some((t) => t.includes("from-B"))}|sawC=${toolResults.some((t) => t.includes("from-C"))}\n`;
        return {
          toolCalls: [
            {
              id: "call_d_write",
              type: "function",
              function: {
                name: "write_file",
                arguments: JSON.stringify({ path: "d.txt", content: combined }),
              },
            },
          ],
        };
      }
      return {
        toolCalls: [
          {
            id: "call_d_done",
            type: "function",
            function: {
              name: "finish_task",
              arguments: JSON.stringify({ summary: "Verified b.txt & c.txt and wrote d.txt" }),
            },
          },
        ],
      };
    }

    return { content: "done" };
  };
}

test("refuses partial DAG merge while retryable workers remain, then retry stages b.txt & c.txt into D and auto-merges cleanly", async () => {
  const { tmpRoot, repoDir, dataDir } = await initTempGitRepo("magpie-partial-dag-guard-retry-");
  const state = { failC: true, cWrote: false, dReadOutputs: [] };
  const gateway = await startScriptedMockGateway(createFourWorkerDagHandler(state));

  try {
    const env = {
      ...process.env,
      PLUGIN_DATA: dataDir,
      MAGPIE_BASE_URL: gateway.baseUrl,
      MAGPIE_API_KEY: "test-key",
    };

    const { swarmId, snapshot: failedSnap } = await startMagpieSwarm(
      {
        title: "4-Worker DAG Partial Merge Guard + Auto-Merge",
        workspaceRoot: repoDir,
        model: "mock/test-model",
        endpoint: "chat",
        allowWrite: true,
        isolatedWorktree: true,
        autoMergeWorktrees: true,
        inheritWorkspaceRules: false,
        background: false,
        workers: [
          { name: "A", task: "Create a.txt", isolatedWorktree: true },
          { name: "B", task: "Create b.txt", dependsOn: ["A"], isolatedWorktree: true },
          { name: "C", task: "Create c.txt", isolatedWorktree: true },
          {
            name: "D",
            task: "Verify b.txt and c.txt, then create d.txt",
            dependsOn: ["B", "C"],
            isolatedWorktree: true,
          },
        ],
      },
      env,
    );

    assert.equal(failedSnap.status, "failed");
    assert.equal(failedSnap.canRetryLive, true);
    assert.equal(failedSnap.partialMergeFinalized, false);

    const wA = failedSnap.workers.find((w) => w.name === "A");
    const wB = failedSnap.workers.find((w) => w.name === "B");
    const wC = failedSnap.workers.find((w) => w.name === "C");
    const wD = failedSnap.workers.find((w) => w.name === "D");
    assert.equal(wA?.status, "done");
    assert.equal(wB?.status, "done");
    assert.equal(wC?.status, "failed");
    assert.equal(wD?.status, "failed");
    assert.ok(wA?.worktreePath && fs.existsSync(wA.worktreePath));
    assert.ok(wB?.worktreePath && fs.existsSync(wB.worktreePath));

    // Attempt partial merge without allowPartialFinalize: must refuse cleanly without touching repo or worktrees
    const refused = await mergeMagpieSwarmWorktrees(swarmId, env);
    assert.equal(refused.mergeResult.ok, false);
    assert.equal(refused.mergeResult.partialMergeBlocked, true);
    assert.deepEqual(refused.mergeResult.mergedWorkers, []);
    assert.deepEqual(refused.mergeResult.filesApplied, []);
    assert.deepEqual(refused.mergeResult.conflicts, []);
    assert.match(refused.mergeResult.reason, /@C \(failed\)/);
    assert.match(refused.mergeResult.reason, /@D \(failed\)/);
    assert.match(refused.mergeResult.reason, /retryFailedWorkers/i);
    assert.match(refused.mergeResult.reason, /allowPartialFinalize/i);
    assert.deepEqual(refused.mergeResult.incompleteWorkers.map((w) => w.name).sort(), ["C", "D"]);

    // Main repo and upstream worktrees must remain completely untouched, and worktreeMergeSummary must stay null
    assert.equal(refused.snapshot.worktreeMergeSummary, null);
    assert.equal(refused.snapshot.partialMergeFinalized, false);
    assert.equal(refused.snapshot.canRetryLive, true);
    assert.equal(fs.existsSync(path.join(repoDir, "a.txt")), false);
    assert.equal(fs.existsSync(path.join(repoDir, "b.txt")), false);
    assert.equal(fs.existsSync(wA.worktreePath), true);
    assert.equal(fs.existsSync(wB.worktreePath), true);

    // Now allow C to succeed and retry failed workers
    state.failC = false;
    await retryFailedWorkers(swarmId, {}, env);
    const completedSnap = await waitForSwarmTerminal(swarmId, env);

    assert.equal(completedSnap.status, "completed");
    assert.equal(
      completedSnap.worktreeMergeSummary?.ok,
      true,
      "autoMergeWorktrees must run after refused partial merge + retry",
    );
    assert.deepEqual([...(completedSnap.worktreeMergeSummary?.mergedWorkers || [])].sort(), ["A", "B", "C", "D"]);
    assert.deepEqual(completedSnap.worktreeMergeSummary?.conflicts || [], []);
    assert.equal(completedSnap.worktreesCleanedUp, true);

    // Verify D saw both b.txt and c.txt staged into its worktree, and all 4 files landed cleanly in repoDir
    assert.equal(await fsp.readFile(path.join(repoDir, "a.txt"), "utf8"), "from-A\n");
    assert.equal(await fsp.readFile(path.join(repoDir, "b.txt"), "utf8"), "from-B\n");
    assert.equal(await fsp.readFile(path.join(repoDir, "c.txt"), "utf8"), "from-C\n");
    assert.equal(await fsp.readFile(path.join(repoDir, "d.txt"), "utf8"), "from-D|sawB=true|sawC=true\n");
    assert.equal(fs.existsSync(wA.worktreePath), false);
    assert.equal(fs.existsSync(wB.worktreePath), false);
  } finally {
    await gateway.close().catch(() => {});
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("explicit allowPartialFinalize merges completed workers, persists partialMergeFinalized, and rejects retryFailedWorkers", async () => {
  const { tmpRoot, repoDir, dataDir } = await initTempGitRepo("magpie-partial-dag-finalize-");
  const state = { failC: true, cWrote: false, dReadOutputs: [] };
  const gateway = await startScriptedMockGateway(createFourWorkerDagHandler(state));

  try {
    const env = {
      ...process.env,
      PLUGIN_DATA: dataDir,
      MAGPIE_BASE_URL: gateway.baseUrl,
      MAGPIE_API_KEY: "test-key",
    };

    const { swarmId, snapshot: failedSnap } = await startMagpieSwarm(
      {
        title: "4-Worker DAG Explicit Partial Finalize",
        workspaceRoot: repoDir,
        model: "mock/test-model",
        endpoint: "chat",
        allowWrite: true,
        isolatedWorktree: true,
        autoMergeWorktrees: false,
        inheritWorkspaceRules: false,
        background: false,
        workers: [
          { name: "A", task: "Create a.txt", isolatedWorktree: true },
          { name: "B", task: "Create b.txt", dependsOn: ["A"], isolatedWorktree: true },
          { name: "C", task: "Create c.txt", isolatedWorktree: true },
          {
            name: "D",
            task: "Verify b.txt and c.txt, then create d.txt",
            dependsOn: ["B", "C"],
            isolatedWorktree: true,
          },
        ],
      },
      env,
    );

    assert.equal(failedSnap.status, "failed");
    const wA = failedSnap.workers.find((w) => w.name === "A");
    const wB = failedSnap.workers.find((w) => w.name === "B");
    assert.ok(wA?.worktreePath && fs.existsSync(wA.worktreePath));
    assert.ok(wB?.worktreePath && fs.existsSync(wB.worktreePath));

    // Omitted and literal false must block partial finalization cleanly
    const omittedRes = await mergeMagpieSwarmWorktrees(swarmId, env);
    assert.equal(omittedRes.mergeResult.ok, false);
    assert.equal(omittedRes.mergeResult.partialMergeBlocked, true);
    assert.equal(omittedRes.snapshot.partialMergeFinalized, false);
    assert.equal(omittedRes.snapshot.canRetryLive, true);

    const explicitFalseRes = await mergeMagpieSwarmWorktrees(swarmId, env, { allowPartialFinalize: false });
    assert.equal(explicitFalseRes.mergeResult.ok, false);
    assert.equal(explicitFalseRes.mergeResult.partialMergeBlocked, true);
    assert.equal(explicitFalseRes.snapshot.partialMergeFinalized, false);
    assert.equal(explicitFalseRes.snapshot.canRetryLive, true);

    // Non-boolean truthy values ("false", 1) must be rejected and must not apply files, remove worktrees, or disable retry
    for (const invalidValue of ["false", 1]) {
      await assert.rejects(
        () => mergeMagpieSwarmWorktrees(swarmId, env, { allowPartialFinalize: invalidValue }),
        /'allowPartialFinalize' must be a boolean/i,
      );
      assert.equal(fs.existsSync(path.join(repoDir, "a.txt")), false);
      assert.equal(fs.existsSync(path.join(repoDir, "b.txt")), false);
      assert.equal(fs.existsSync(wA.worktreePath), true);
      assert.equal(fs.existsSync(wB.worktreePath), true);
      const unchangedSnap = await getMagpieSwarmSnapshot(swarmId, env);
      assert.equal(unchangedSnap.partialMergeFinalized, false);
      assert.equal(unchangedSnap.canRetryLive, true);
    }

    // Explicitly finalize partial merge with literal true
    const { snapshot: finalizedSnap, mergeResult } = await mergeMagpieSwarmWorktrees(swarmId, env, {
      allowPartialFinalize: true,
    });
    assert.equal(mergeResult.ok, true);
    assert.equal(mergeResult.partialMergeFinalized, true);
    assert.deepEqual([...mergeResult.mergedWorkers].sort(), ["A", "B"]);
    assert.deepEqual([...mergeResult.filesApplied].sort(), ["a.txt", "b.txt"]);
    assert.equal(finalizedSnap.partialMergeFinalized, true);
    assert.equal(finalizedSnap.canRetryLive, false);

    // Merged worktrees A and B are cleaned up and their files applied to repoDir
    assert.equal(await fsp.readFile(path.join(repoDir, "a.txt"), "utf8"), "from-A\n");
    assert.equal(await fsp.readFile(path.join(repoDir, "b.txt"), "utf8"), "from-B\n");
    assert.equal(fs.existsSync(wA.worktreePath), false);
    assert.equal(fs.existsSync(wB.worktreePath), false);

    // Verify partialMergeFinalized is persisted on disk
    const diskRaw = JSON.parse(await fsp.readFile(path.join(dataDir, "swarms", `${swarmId}.json`), "utf8"));
    assert.equal(diskRaw.partialMergeFinalized, true);

    // Retrying after a finalized partial merge must throw a clear error
    state.failC = false;
    await assert.rejects(
      () => retryFailedWorkers(swarmId, {}, env),
      /finalized partial merge already merged and cleaned up upstream worktrees/i,
    );

    // stopMagpieSwarm cleanup remains compatible and preserves failed status
    const stoppedSnap = await stopMagpieSwarm(swarmId, env, { cleanupWorktrees: true });
    assert.equal(stoppedSnap.status, "failed");
    assert.equal(stoppedSnap.worktreesCleanedUp, true);
  } finally {
    await gateway.close().catch(() => {});
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("MCP merge entry points strictly validate allowPartialFinalize (omitted, false, 'false', 1, true)", async () => {
  const { tmpRoot, repoDir, dataDir } = await initTempGitRepo("magpie-partial-dag-mcp-");
  const state = { failC: true, cWrote: false, dReadOutputs: [] };
  const gateway = await startScriptedMockGateway(createFourWorkerDagHandler(state));
  const prevPluginData = process.env.PLUGIN_DATA;

  try {
    process.env.PLUGIN_DATA = dataDir;
    const env = {
      ...process.env,
      PLUGIN_DATA: dataDir,
      MAGPIE_BASE_URL: gateway.baseUrl,
      MAGPIE_API_KEY: "test-key",
    };

    const { swarmId, snapshot: failedSnap } = await startMagpieSwarm(
      {
        title: "MCP Partial Finalize Test",
        workspaceRoot: repoDir,
        model: "mock/test-model",
        endpoint: "chat",
        allowWrite: true,
        isolatedWorktree: true,
        autoMergeWorktrees: false,
        inheritWorkspaceRules: false,
        background: false,
        workers: [
          { name: "A", task: "Create a.txt", isolatedWorktree: true },
          { name: "C", task: "Create c.txt", isolatedWorktree: true },
        ],
      },
      env,
    );
    const wA = failedSnap.workers.find((w) => w.name === "A");
    assert.ok(wA?.worktreePath && fs.existsSync(wA.worktreePath));

    const server = new MagpieMcpServer();

    // Omitted allowPartialFinalize blocks cleanly
    const blockedRes = await server.handleToolCall("magpie_swarm_control", {
      action: "merge",
      swarmId,
    });
    assert.equal(blockedRes.structuredContent?.mergeResult?.ok, false);
    assert.equal(blockedRes.structuredContent?.mergeResult?.partialMergeBlocked, true);
    assert.match(blockedRes.text, /Partial merge blocked/i);
    assert.match(blockedRes.text, /allowPartialFinalize/i);
    assert.equal(fs.existsSync(path.join(repoDir, "a.txt")), false);
    assert.equal(fs.existsSync(wA.worktreePath), true);

    // Literal false blocks cleanly
    const falseRes = await server.handleToolCall("magpie_ui_merge_worktrees", {
      swarmId,
      allowPartialFinalize: false,
    });
    assert.equal(falseRes.structuredContent?.mergeResult?.ok, false);
    assert.equal(falseRes.structuredContent?.mergeResult?.partialMergeBlocked, true);
    assert.equal(falseRes.structuredContent?.swarm?.partialMergeFinalized, false);
    assert.equal(falseRes.structuredContent?.swarm?.canRetryLive, true);
    assert.equal(fs.existsSync(path.join(repoDir, "a.txt")), false);
    assert.equal(fs.existsSync(wA.worktreePath), true);

    // Non-boolean truthy values ("false", 1) must reject at both MCP entry points without mutating repo/worktrees/retryability
    for (const invalidValue of ["false", 1]) {
      await assert.rejects(
        () =>
          server.handleToolCall("magpie_swarm_control", {
            action: "merge",
            swarmId,
            allowPartialFinalize: invalidValue,
          }),
        /'allowPartialFinalize' must be a boolean/i,
      );
      await assert.rejects(
        () =>
          server.handleToolCall("magpie_ui_merge_worktrees", {
            swarmId,
            allowPartialFinalize: invalidValue,
          }),
        /'allowPartialFinalize' must be a boolean/i,
      );
      assert.equal(fs.existsSync(path.join(repoDir, "a.txt")), false);
      assert.equal(fs.existsSync(wA.worktreePath), true);
      const unchangedSnap = await getMagpieSwarmSnapshot(swarmId, env);
      assert.equal(unchangedSnap.partialMergeFinalized, false);
      assert.equal(unchangedSnap.canRetryLive, true);
    }

    // Only literal true opts into irreversible partial finalization
    const finalizedRes = await server.handleToolCall("magpie_ui_merge_worktrees", {
      swarmId,
      allowPartialFinalize: true,
    });
    assert.equal(finalizedRes.structuredContent?.mergeResult?.ok, true);
    assert.equal(finalizedRes.structuredContent?.swarm?.partialMergeFinalized, true);
    assert.equal(finalizedRes.structuredContent?.swarm?.canRetryLive, false);
    assert.equal(await fsp.readFile(path.join(repoDir, "a.txt"), "utf8"), "from-A\n");
    assert.equal(fs.existsSync(wA.worktreePath), false);
    await assert.rejects(
      () => retryFailedWorkers(swarmId, {}, env),
      /finalized partial merge already merged and cleaned up upstream worktrees/i,
    );
  } finally {
    if (prevPluginData === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = prevPluginData;
    await gateway.close().catch(() => {});
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("cross-process allowPartialFinalize routes through runtime owner, clears canRetryLive, and blocks local & remote retries", async () => {
  const { tmpRoot, repoDir, dataDir } = await initTempGitRepo("magpie-partial-dag-two-proc-");
  const state = { failC: true, cWrote: false, dReadOutputs: [] };
  const gateway = await startScriptedMockGateway(createFourWorkerDagHandler(state));

  try {
    const env = {
      ...process.env,
      PLUGIN_DATA: dataDir,
      MAGPIE_BASE_URL: gateway.baseUrl,
      MAGPIE_API_KEY: "test-key",
    };

    // Process A starts and retains the failed 4-worker DAG runtime
    const { swarmId, snapshot: failedSnap } = await startMagpieSwarm(
      {
        title: "4-Worker DAG Two-Process Partial Finalize",
        workspaceRoot: repoDir,
        model: "mock/test-model",
        endpoint: "chat",
        allowWrite: true,
        isolatedWorktree: true,
        autoMergeWorktrees: false,
        inheritWorkspaceRules: false,
        background: false,
        workers: [
          { name: "A", task: "Create a.txt", isolatedWorktree: true },
          { name: "B", task: "Create b.txt", dependsOn: ["A"], isolatedWorktree: true },
          { name: "C", task: "Create c.txt", isolatedWorktree: true },
          {
            name: "D",
            task: "Verify b.txt and c.txt, then create d.txt",
            dependsOn: ["B", "C"],
            isolatedWorktree: true,
          },
        ],
      },
      env,
    );

    assert.equal(failedSnap.status, "failed");
    assert.equal(failedSnap.canRetryLive, true);
    assert.equal(failedSnap.partialMergeFinalized, false);
    const wA = failedSnap.workers.find((w) => w.name === "A");
    const wB = failedSnap.workers.find((w) => w.name === "B");
    assert.ok(wA?.worktreePath && fs.existsSync(wA.worktreePath));
    assert.ok(wB?.worktreePath && fs.existsSync(wB.worktreePath));

    // Process B (separate Node process sharing PLUGIN_DATA) executes mergeMagpieSwarmWorktrees with allowPartialFinalize: true
    const mergeScript = `
      const { mergeMagpieSwarmWorktrees } = await import(${JSON.stringify(SWARM_ENGINE_URL)});
      const res = await mergeMagpieSwarmWorktrees(process.env.TEST_SWARM_ID, process.env, { allowPartialFinalize: true });
      process.stdout.write(JSON.stringify(res));
    `;
    const { stdout: mergeStdout } = await execFileAsync(process.execPath, ["--input-type=module", "-e", mergeScript], {
      env: {
        ...env,
        TEST_SWARM_ID: swarmId,
      },
      timeout: 20_000,
    });
    const procBResult = JSON.parse(mergeStdout);

    assert.equal(procBResult.mergeResult.ok, true);
    assert.equal(procBResult.mergeResult.partialMergeFinalized, true);
    assert.deepEqual([...procBResult.mergeResult.mergedWorkers].sort(), ["A", "B"]);
    assert.deepEqual([...procBResult.mergeResult.filesApplied].sort(), ["a.txt", "b.txt"]);
    assert.equal(procBResult.snapshot.partialMergeFinalized, true);
    assert.equal(procBResult.snapshot.canRetryLive, false);

    // Files applied to repoDir and A/B worktrees cleaned up
    assert.equal(await fsp.readFile(path.join(repoDir, "a.txt"), "utf8"), "from-A\n");
    assert.equal(await fsp.readFile(path.join(repoDir, "b.txt"), "utf8"), "from-B\n");
    assert.equal(fs.existsSync(wA.worktreePath), false);
    assert.equal(fs.existsSync(wB.worktreePath), false);

    // Persisted disk snapshot and Process A snapshot both reflect partialMergeFinalized: true and canRetryLive: false
    const diskRaw = JSON.parse(await fsp.readFile(path.join(dataDir, "swarms", `${swarmId}.json`), "utf8"));
    assert.equal(diskRaw.partialMergeFinalized, true);
    assert.equal(diskRaw.canRetryLive, false);

    const procASnap = await getMagpieSwarmSnapshot(swarmId, env);
    assert.equal(procASnap.partialMergeFinalized, true);
    assert.equal(procASnap.canRetryLive, false);

    // Process A local retry must reject and must NOT reopen the swarm to running
    state.failC = false;
    await assert.rejects(
      () => retryFailedWorkers(swarmId, {}, env),
      /finalized partial merge already merged and cleaned up upstream worktrees/i,
    );
    const afterLocalRetrySnap = await getMagpieSwarmSnapshot(swarmId, env);
    assert.equal(afterLocalRetrySnap.status, "failed");
    assert.equal(afterLocalRetrySnap.partialMergeFinalized, true);
    assert.equal(afterLocalRetrySnap.canRetryLive, false);

    // A separate process attempting remote retry must also reject before touching the runtime
    const retryScript = `
      const { retryFailedWorkers } = await import(${JSON.stringify(SWARM_ENGINE_URL)});
      try {
        await retryFailedWorkers(process.env.TEST_SWARM_ID, {}, process.env);
        process.stdout.write(JSON.stringify({ rejected: false }));
      } catch (err) {
        process.stdout.write(JSON.stringify({ rejected: true, message: err instanceof Error ? err.message : String(err) }));
      }
    `;
    const { stdout: retryStdout } = await execFileAsync(process.execPath, ["--input-type=module", "-e", retryScript], {
      env: {
        ...env,
        TEST_SWARM_ID: swarmId,
      },
      timeout: 20_000,
    });
    const procBRetry = JSON.parse(retryStdout);
    assert.equal(procBRetry.rejected, true);
    assert.match(procBRetry.message, /finalized partial merge already merged and cleaned up upstream worktrees/i);
  } finally {
    await gateway.close().catch(() => {});
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("honors persisted partialMergeFinalized marker on disk before local retry and refuses unsupported cross-process finalize", async () => {
  const { tmpRoot, repoDir, dataDir } = await initTempGitRepo("magpie-partial-dag-disk-marker-");
  const state = { failC: true, cWrote: false, dReadOutputs: [] };
  const gateway = await startScriptedMockGateway(createFourWorkerDagHandler(state));

  try {
    const env = {
      ...process.env,
      PLUGIN_DATA: dataDir,
      MAGPIE_BASE_URL: gateway.baseUrl,
      MAGPIE_API_KEY: "test-key",
    };

    const { swarmId, snapshot: failedSnap } = await startMagpieSwarm(
      {
        title: "Persisted Marker Guard Test",
        workspaceRoot: repoDir,
        model: "mock/test-model",
        endpoint: "chat",
        allowWrite: true,
        isolatedWorktree: true,
        autoMergeWorktrees: false,
        inheritWorkspaceRules: false,
        background: false,
        workers: [
          { name: "A", task: "Create a.txt", isolatedWorktree: true },
          { name: "C", task: "Create c.txt", isolatedWorktree: true },
        ],
      },
      env,
    );
    assert.equal(failedSnap.status, "failed");
    assert.equal(failedSnap.canRetryLive, true);

    // Simulate an out-of-band persisted partialMergeFinalized marker while Process A still holds the live runtime
    const snapPath = path.join(dataDir, "swarms", `${swarmId}.json`);
    const diskJson = JSON.parse(await fsp.readFile(snapPath, "utf8"));
    diskJson.partialMergeFinalized = true;
    await fsp.writeFile(snapPath, JSON.stringify(diskJson, null, 2), "utf8");

    state.failC = false;
    await assert.rejects(
      () => retryFailedWorkers(swarmId, {}, env),
      /finalized partial merge already merged and cleaned up upstream worktrees/i,
    );
    const snapAfter = await getMagpieSwarmSnapshot(swarmId, env);
    assert.equal(snapAfter.status, "failed");
    assert.equal(snapAfter.partialMergeFinalized, true);
    assert.equal(snapAfter.canRetryLive, false);
  } finally {
    await gateway.close().catch(() => {});
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }

  // Also verify that if a remote runtime owner does not support /swarm/merge, cross-process allowPartialFinalize is refused
  const {
    tmpRoot: tmpRoot2,
    repoDir: repoDir2,
    dataDir: dataDir2,
  } = await initTempGitRepo("magpie-partial-dag-unsupported-ipc-");
  const mockOwnerToken = "mock-owner-token";
  const mockOwnerServer = http.createServer((req, res) => {
    const reqPath = String(req.url || "").split("?")[0];
    if (reqPath === "/swarm/live-status") {
      const body = JSON.stringify({ ok: true, hasLiveRuntime: true, canRetryLive: true });
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
      res.end(body);
      return;
    }
    const notFound = JSON.stringify({ ok: false, error: "Not found" });
    res.writeHead(404, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(notFound) });
    res.end(notFound);
  });

  try {
    await new Promise((resolve) => mockOwnerServer.listen(0, "127.0.0.1", resolve));
    const { port } = mockOwnerServer.address();
    const resolvedDataDir2 = path.resolve(dataDir2);
    const ipcDir = path.join(resolvedDataDir2, "runtime-ipc");
    const swarmsDir = path.join(resolvedDataDir2, "swarms");
    await fsp.mkdir(ipcDir, { recursive: true });
    await fsp.mkdir(swarmsDir, { recursive: true });

    // Register a mock remote owner with a different alive PID (parent PID) that lacks /swarm/merge
    const foreignAlivePid = process.ppid > 0 && process.ppid !== process.pid ? process.ppid : 1;
    await fsp.writeFile(
      path.join(ipcDir, `ipc-${foreignAlivePid}.json`),
      JSON.stringify({
        pid: foreignAlivePid,
        port,
        token: mockOwnerToken,
        dataDir: resolvedDataDir2,
        startedAt: new Date().toISOString(),
      }),
      "utf8",
    );

    const swarmId2 = "swarm-unsupported-cross-proc";
    const fakeWtPath = path.join(tmpRoot2, "wt-a");
    await fsp.mkdir(fakeWtPath, { recursive: true });
    await fsp.writeFile(
      path.join(swarmsDir, `${swarmId2}.json`),
      JSON.stringify({
        swarmId: swarmId2,
        title: "Unsupported IPC Merge Test",
        status: "failed",
        workspaceRoot: repoDir2,
        partialMergeFinalized: false,
        canRetryLive: true,
        workers: [
          { name: "A", status: "done", isolatedWorktree: true, worktreePath: fakeWtPath },
          { name: "C", status: "failed", isolatedWorktree: true, worktreePath: null },
        ],
        board: [],
      }),
      "utf8",
    );

    await assert.rejects(
      () =>
        mergeMagpieSwarmWorktrees(
          swarmId2,
          { ...process.env, PLUGIN_DATA: resolvedDataDir2 },
          { allowPartialFinalize: true },
        ),
      /did not support or complete the cross-process merge request/i,
    );
    // Worktree and disk marker must remain untouched
    assert.equal(fs.existsSync(fakeWtPath), true);
    const untouchedDisk = JSON.parse(await fsp.readFile(path.join(swarmsDir, `${swarmId2}.json`), "utf8"));
    assert.equal(untouchedDisk.partialMergeFinalized, false);
  } finally {
    await new Promise((resolve) => mockOwnerServer.close(resolve)).catch(() => {});
    await fsp.rm(tmpRoot2, { recursive: true, force: true }).catch(() => {});
  }
});

for (const firstOrder of ["true-first", "false-first"]) {
  test(`concurrent runtime merges with allowPartialFinalize true vs false (${firstOrder}) do not coalesce`, async () => {
    const { tmpRoot, repoDir, dataDir } = await initTempGitRepo(`magpie-partial-conc-live-${firstOrder}-`);
    const state = { failC: true, cWrote: false, dReadOutputs: [] };
    const gateway = await startScriptedMockGateway(createFourWorkerDagHandler(state));

    try {
      const env = {
        ...process.env,
        PLUGIN_DATA: dataDir,
        MAGPIE_BASE_URL: gateway.baseUrl,
        MAGPIE_API_KEY: "test-key",
      };

      const { swarmId, snapshot: failedSnap } = await startMagpieSwarm(
        {
          title: `Concurrent Runtime Partial Finalize (${firstOrder})`,
          workspaceRoot: repoDir,
          model: "mock/test-model",
          endpoint: "chat",
          allowWrite: true,
          isolatedWorktree: true,
          autoMergeWorktrees: false,
          inheritWorkspaceRules: false,
          background: false,
          workers: [
            { name: "A", task: "Create a.txt", isolatedWorktree: true },
            { name: "B", task: "Create b.txt", dependsOn: ["A"], isolatedWorktree: true },
            { name: "C", task: "Create c.txt", isolatedWorktree: true },
            {
              name: "D",
              task: "Verify b.txt and c.txt, then create d.txt",
              dependsOn: ["B", "C"],
              isolatedWorktree: true,
            },
          ],
        },
        env,
      );

      assert.equal(failedSnap.status, "failed");
      assert.equal(failedSnap.canRetryLive, true);

      const selection = ["A", "B"];
      const reqTrue = () => mergeMagpieSwarmWorktrees(swarmId, env, { workers: selection, allowPartialFinalize: true });
      const reqFalse = () =>
        mergeMagpieSwarmWorktrees(swarmId, env, { workers: selection, allowPartialFinalize: false });

      const [resTrue, resFalse] =
        firstOrder === "true-first"
          ? await Promise.all([reqTrue(), reqFalse()])
          : (await Promise.all([reqFalse(), reqTrue()])).reverse();

      assert.equal(resTrue.mergeResult.ok, true);
      assert.equal(resTrue.mergeResult.partialMergeFinalized, true);
      assert.deepEqual([...resTrue.mergeResult.mergedWorkers].sort(), ["A", "B"]);
      assert.deepEqual([...resTrue.mergeResult.filesApplied].sort(), ["a.txt", "b.txt"]);

      assert.equal(resFalse.mergeResult.ok, false);
      assert.notEqual(resFalse.mergeResult.partialMergeFinalized, true);
      assert.equal(resFalse.mergeResult.filesApplied.length, 0);
      if (firstOrder === "false-first") {
        assert.equal(resFalse.mergeResult.partialMergeBlocked, true);
      } else {
        assert.notEqual(resFalse.mergeResult.partialMergeBlocked, true);
      }

      assert.equal(await fsp.readFile(path.join(repoDir, "a.txt"), "utf8"), "from-A\n");
      assert.equal(await fsp.readFile(path.join(repoDir, "b.txt"), "utf8"), "from-B\n");
      const finalSnap = await getMagpieSwarmSnapshot(swarmId, env);
      assert.equal(finalSnap.partialMergeFinalized, true);
      assert.equal(finalSnap.canRetryLive, false);
    } finally {
      await gateway.close().catch(() => {});
      await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
    }
  });

  test(`concurrent disk-only merges with allowPartialFinalize true vs false (${firstOrder}) do not coalesce`, async () => {
    const { tmpRoot, repoDir, dataDir } = await initTempGitRepo(`magpie-partial-conc-disk-${firstOrder}-`);
    const state = { failC: true, cWrote: false, dReadOutputs: [] };
    const gateway = await startScriptedMockGateway(createFourWorkerDagHandler(state));

    try {
      const env = {
        ...process.env,
        PLUGIN_DATA: dataDir,
        MAGPIE_BASE_URL: gateway.baseUrl,
        MAGPIE_API_KEY: "test-key",
      };

      const { swarmId, snapshot: failedSnap } = await startMagpieSwarm(
        {
          title: `Concurrent Disk Partial Finalize (${firstOrder})`,
          workspaceRoot: repoDir,
          model: "mock/test-model",
          endpoint: "chat",
          allowWrite: true,
          isolatedWorktree: true,
          autoMergeWorktrees: false,
          inheritWorkspaceRules: false,
          background: false,
          workers: [
            { name: "A", task: "Create a.txt", isolatedWorktree: true },
            { name: "B", task: "Create b.txt", dependsOn: ["A"], isolatedWorktree: true },
            { name: "C", task: "Create c.txt", isolatedWorktree: true },
            {
              name: "D",
              task: "Verify b.txt and c.txt, then create d.txt",
              dependsOn: ["B", "C"],
              isolatedWorktree: true,
            },
          ],
        },
        env,
      );

      assert.equal(failedSnap.status, "failed");

      // Run both concurrent merges in a separate Node process with _localOnly: true
      // so there is no live runtime in memory and the disk entry point is exercised directly.
      // Hold the .worktree-merge lock while issuing the first call so its pre-lock disk read
      // completes and registers in worktreeMergeInFlight before the second call arrives,
      // deterministically exercising both true-first and false-first overlap without libuv read races.
      const diskConcurrentScript = `
        import path from "node:path";
        const { mergeMagpieSwarmWorktrees } = await import(${JSON.stringify(SWARM_ENGINE_URL)});
        const { withJsonFileLock } = await import(${JSON.stringify(new URL("./json-store.mjs", import.meta.url).href)});
        const swarmId = process.env.TEST_SWARM_ID;
        const firstOrder = process.env.TEST_FIRST_ORDER;
        const lockTarget = path.join(process.env.PLUGIN_DATA, "swarms", \`\${swarmId}.json.worktree-merge\`);
        const selection = ["A", "B"];
        const reqTrue = () => mergeMagpieSwarmWorktrees(swarmId, process.env, {
          workers: selection,
          allowPartialFinalize: true,
          _localOnly: true,
        });
        const reqFalse = () => mergeMagpieSwarmWorktrees(swarmId, process.env, {
          workers: selection,
          allowPartialFinalize: false,
          _localOnly: true,
        });
        let releaseLock;
        const lockGate = new Promise((resolve) => { releaseLock = resolve; });
        let lockAcquired;
        const lockReady = new Promise((resolve) => { lockAcquired = resolve; });
        const holder = withJsonFileLock(lockTarget, async () => {
          lockAcquired();
          await lockGate;
        });
        await lockReady;
        const firstPromise = firstOrder === "true-first" ? reqTrue() : reqFalse();
        await new Promise((resolve) => setTimeout(resolve, 40));
        const secondPromise = firstOrder === "true-first" ? reqFalse() : reqTrue();
        await new Promise((resolve) => setTimeout(resolve, 40));
        releaseLock();
        await holder;
        const [firstRes, secondRes] = await Promise.all([firstPromise, secondPromise]);
        const [resTrue, resFalse] = firstOrder === "true-first" ? [firstRes, secondRes] : [secondRes, firstRes];
        process.stdout.write(JSON.stringify({ resTrue, resFalse }));
      `;

      const { stdout } = await execFileAsync(process.execPath, ["--input-type=module", "-e", diskConcurrentScript], {
        env: {
          ...env,
          TEST_SWARM_ID: swarmId,
          TEST_FIRST_ORDER: firstOrder,
        },
        timeout: 20_000,
      });
      const { resTrue, resFalse } = JSON.parse(stdout);

      assert.equal(resTrue.mergeResult.ok, true);
      assert.equal(resTrue.mergeResult.partialMergeFinalized, true);
      assert.deepEqual([...resTrue.mergeResult.mergedWorkers].sort(), ["A", "B"]);
      assert.deepEqual([...resTrue.mergeResult.filesApplied].sort(), ["a.txt", "b.txt"]);

      assert.equal(resFalse.mergeResult.ok, false);
      assert.notEqual(resFalse.mergeResult.partialMergeFinalized, true);
      assert.equal(resFalse.mergeResult.filesApplied.length, 0);
      if (firstOrder === "false-first") {
        assert.equal(resFalse.mergeResult.partialMergeBlocked, true);
      } else {
        assert.notEqual(resFalse.mergeResult.partialMergeBlocked, true);
      }

      assert.equal(await fsp.readFile(path.join(repoDir, "a.txt"), "utf8"), "from-A\n");
      assert.equal(await fsp.readFile(path.join(repoDir, "b.txt"), "utf8"), "from-B\n");
      const diskRaw = JSON.parse(await fsp.readFile(path.join(dataDir, "swarms", `${swarmId}.json`), "utf8"));
      assert.equal(diskRaw.partialMergeFinalized, true);
      assert.equal(diskRaw.canRetryLive, false);
    } finally {
      await gateway.close().catch(() => {});
      await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
    }
  });
}

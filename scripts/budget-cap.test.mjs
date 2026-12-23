import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runMagpieAgentTask } from "./agent-loop.mjs";
import { parseCliCommand, runCli } from "./cli.mjs";
import { formatAgentTaskMarkdown, formatSwarmSnapshotMarkdown, MagpieMcpServer } from "./mcp-server.mjs";
import { getMagpieSwarmDeltaSnapshot, startMagpieSwarm, stopMagpieSwarm } from "./swarm-engine.mjs";
import { assertOptionalMaxBudgetUsd, formatUsd } from "./usage-accounting.mjs";

function runGit(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

async function createTempGitRepo(prefix) {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  const repoDir = path.join(tmpRoot, "repo");
  const dataDir = path.join(tmpRoot, "data");
  await fsp.mkdir(repoDir, { recursive: true });
  await fsp.mkdir(dataDir, { recursive: true });

  runGit(["init"], repoDir);
  runGit(["config", "user.email", "test@magpie.local"], repoDir);
  runGit(["config", "user.name", "Magpie Test"], repoDir);
  runGit(["config", "core.autocrlf", "false"], repoDir);
  await fsp.writeFile(path.join(repoDir, "README.md"), "# budget test\n", "utf8");
  runGit(["add", "."], repoDir);
  runGit(["commit", "-m", "init"], repoDir);

  return { tmpRoot, repoDir, dataDir };
}

async function createMockGateway({ models, onChatCompletion }) {
  const server = http.createServer((req, res) => {
    if (req.url?.includes("/v1/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: models }));
      return;
    }

    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        const reply = await onChatCompletion(body, req);
        const { usage, ...message } = reply;
        res.writeHead(200, { "Content-Type": "application/json" });
        const payload = {
          choices: [{ message, finish_reason: message.tool_calls ? "tool_calls" : "stop" }],
        };
        if (usage !== undefined) {
          payload.usage = usage;
        }
        res.end(JSON.stringify(payload));
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: err instanceof Error ? err.message : String(err) } }));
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

function getWorkerNameFromMessages(messages) {
  const systemText = String(messages?.[0]?.content || "");
  const match = systemText.match(/You are worker @([^\s(]+)/);
  return match ? match[1] : "unknown";
}

test("invalid maxBudgetUsd values fail fast across helper, CLI, agent loop, swarm engine, and MCP server", async () => {
  assert.equal(assertOptionalMaxBudgetUsd(undefined), undefined);
  assert.equal(assertOptionalMaxBudgetUsd(1.5), 1.5);
  assert.equal(formatUsd(0), "$0.00");
  assert.equal(formatUsd(0.0025), "$0.0025");
  assert.equal(formatUsd(1.5), "$1.50");

  for (const bad of [0, -1, -0.01, Number.NaN, Number.POSITIVE_INFINITY, "1.5", "", null, true, {}]) {
    assert.throws(() => assertOptionalMaxBudgetUsd(bad, "maxBudgetUsd"), /finite positive number/i);
  }

  // CLI validation
  for (const badFlag of ["0", "-1", "abc", "", "1.5abc"]) {
    assert.throws(
      () => parseCliCommand(["agent", `--max-budget-usd=${badFlag}`, "do work"]),
      /Invalid value for --max-budget-usd/i,
    );
  }
  let capturedCall = null;
  const cliExit = await runCli(["agent", "--max-budget-usd", "1.5", "do work"], {
    server: {
      async handleToolCall(toolName, toolArgs) {
        capturedCall = { toolName, toolArgs };
        return { text: "ok", structuredContent: { ok: true } };
      },
    },
    extractToolText: (r) => r.text,
    stdout: { write() {} },
    stderr: { write() {} },
  });
  assert.equal(cliExit, 0);
  assert.equal(capturedCall?.toolName, "magpie_agent_task");
  assert.equal(capturedCall?.toolArgs?.maxBudgetUsd, 1.5);

  // Agent loop & swarm engine entry points
  await assert.rejects(() => runMagpieAgentTask({ task: "hi", maxBudgetUsd: 0 }), /finite positive number/i);
  await assert.rejects(
    () => startMagpieSwarm({ maxBudgetUsd: -2, workers: [{ name: "a", task: "x" }] }),
    /finite positive number/i,
  );
  await assert.rejects(
    () => startMagpieSwarm({ workers: [{ name: "a", task: "x", maxBudgetUsd: 0 }] }),
    /Worker "a".*finite positive number/i,
  );

  // MCP server entry points
  const server = new MagpieMcpServer();
  await assert.rejects(
    () => server.handleToolCall("magpie_agent_task", { task: "hi", maxBudgetUsd: -0.5 }),
    /finite positive number/i,
  );
  await assert.rejects(
    () => server.handleToolCall("magpie_swarm", { maxBudgetUsd: 0, workers: [{ name: "a", task: "x" }] }),
    /finite positive number/i,
  );
  await assert.rejects(
    () => server.handleToolCall("magpie_swarm", { workers: [{ name: "a", task: "x", maxBudgetUsd: "bad" }] }),
    /Worker "a".*finite positive number/i,
  );
});

test("runMagpieAgentTask halts on maxBudgetUsd with exhaustedBudget=true and zero extra wrap-up calls", async () => {
  const { tmpRoot, repoDir, dataDir } = await createTempGitRepo("magpie-budget-agent-");
  let llmCalls = 0;

  // Pricing: $0.00001/prompt token + $0.00002/completion token
  // Each call with 60,000 prompt + 10,000 completion = $0.60 + $0.20 = $0.80
  const gw = await createMockGateway({
    models: [
      {
        id: "codex/gpt-6.2-budget",
        owned_by: "codex",
        display_name: "GPT-6.2 Budget",
        tool_call: true,
        pricing: { prompt: 0.00001, completion: 0.00002 },
      },
    ],
    onChatCompletion: async () => {
      llmCalls += 1;
      return {
        role: "assistant",
        content: `Partial findings from step ${llmCalls}`,
        tool_calls: [
          {
            id: `call_${llmCalls}`,
            type: "function",
            function: {
              name: "list_dir",
              arguments: JSON.stringify({ path: "." }),
            },
          },
        ],
        usage: { prompt_tokens: 60_000, completion_tokens: 10_000 },
      };
    },
  });

  try {
    const env = { ...process.env, MAGPIE_BRIDGE_DATA_DIR: dataDir };
    const res = await runMagpieAgentTask(
      {
        task: "Inspect the repository thoroughly",
        model: "codex/gpt-6.2-budget",
        endpoint: "chat",
        workspaceRoot: repoDir,
        maxSteps: 6,
        maxBudgetUsd: 1.5,
        configOverrides: { baseUrl: gw.baseUrl, apiKey: "test-key" },
      },
      env,
    );

    assert.equal(llmCalls, 2, "Should halt after 2 calls ($1.60 >= $1.50) without issuing a 3rd step or wrap-up call");
    assert.equal(res.exhaustedBudget, true);
    assert.equal(res.exhaustedSteps, false);
    assert.equal(res.maxBudgetUsd, 1.5);
    assert.equal(res.estimatedCostUsd, 1.6);
    assert.equal(res.budgetWarning, null);
    assert.match(res.finalAnswer, /Partial findings from step 2/);

    // Resuming the same session with the same $1.50 cap must halt immediately with 0 new model calls
    const resumed = await runMagpieAgentTask(
      {
        resumeAgentId: res.agentId,
        task: "Continue inspecting",
        endpoint: "chat",
        maxSteps: 4,
        maxBudgetUsd: 1.5,
        configOverrides: { baseUrl: gw.baseUrl, apiKey: "test-key" },
      },
      env,
    );
    assert.equal(llmCalls, 2, "Resumed session already over budget must make 0 additional LLM calls");
    assert.equal(resumed.exhaustedBudget, true);
    assert.equal(resumed.estimatedCostUsd, 1.6);
  } finally {
    await gw.close();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("runMagpieAgentTask emits explicit budgetWarning when model lacks pricing metadata", async () => {
  const { tmpRoot, repoDir, dataDir } = await createTempGitRepo("magpie-budget-unpriced-");
  const gw = await createMockGateway({
    models: [
      {
        id: "codex/gpt-6.2-unpriced",
        owned_by: "codex",
        display_name: "GPT-6.2 Unpriced",
        tool_call: true,
      },
    ],
    onChatCompletion: async () => ({
      role: "assistant",
      content: "Done without pricing metadata.",
      usage: { prompt_tokens: 1000, completion_tokens: 500 },
    }),
  });

  try {
    const env = { ...process.env, MAGPIE_BRIDGE_DATA_DIR: dataDir };
    const res = await runMagpieAgentTask(
      {
        task: "Quick check",
        model: "codex/gpt-6.2-unpriced",
        endpoint: "chat",
        workspaceRoot: repoDir,
        maxBudgetUsd: 1.0,
        configOverrides: { baseUrl: gw.baseUrl, apiKey: "test-key" },
      },
      env,
    );

    assert.equal(res.estimatedCostUsd, null);
    assert.equal(res.exhaustedBudget, false);
    assert.ok(res.budgetWarning, "Expected explicit budgetWarning when pricing metadata is absent");
    assert.match(res.budgetWarning, /pricing metadata|usage cost/i);

    const md = formatAgentTaskMarkdown(res);
    assert.match(md, /\*\*Budget\*\*: N\/A \/ \$1\.00/);
    assert.match(md, /pricing metadata/i);
  } finally {
    await gw.close();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("swarm-level maxBudgetUsd stops swarm, posts board notice, and preserves isolated worktrees", async () => {
  const { tmpRoot, repoDir, dataDir } = await createTempGitRepo("magpie-budget-swarm-");
  const callsByWorker = new Map();

  // Pricing: $0.00001/prompt token + $0.00002/completion token
  // Call 1: 50,000 prompt ($0.50) -> writes file in isolated worktree
  // Call 2: 60,000 prompt ($0.60) -> total $1.10 >= $1.00 swarm cap -> stops swarm!
  const gw = await createMockGateway({
    models: [
      {
        id: "codex/gpt-6.2-swarm",
        owned_by: "codex",
        display_name: "GPT-6.2 Swarm",
        tool_call: true,
        pricing: { prompt: 0.00001, completion: 0.00002 },
      },
    ],
    onChatCompletion: async (body) => {
      const wName = getWorkerNameFromMessages(body.messages);
      const count = (callsByWorker.get(wName) || 0) + 1;
      callsByWorker.set(wName, count);

      if (wName === "author" && count === 1) {
        return {
          role: "assistant",
          content: "Writing partial output",
          tool_calls: [
            {
              id: "wt_write_1",
              type: "function",
              function: {
                name: "write_file",
                arguments: JSON.stringify({ path: "partial.txt", content: "preserved partial work\n" }),
              },
            },
          ],
          usage: { prompt_tokens: 50_000, completion_tokens: 0 },
        };
      }

      return {
        role: "assistant",
        content: "Continuing work",
        tool_calls: [
          {
            id: `wt_read_${count}`,
            type: "function",
            function: {
              name: "list_dir",
              arguments: JSON.stringify({ path: "." }),
            },
          },
        ],
        usage: { prompt_tokens: 60_000, completion_tokens: 0 },
      };
    },
  });

  let swarmId = null;
  const env = { ...process.env, MAGPIE_BRIDGE_DATA_DIR: dataDir };
  try {
    const started = await startMagpieSwarm(
      {
        title: "Budget-Capped DAG Swarm",
        workspaceRoot: repoDir,
        model: "codex/gpt-6.2-swarm",
        endpoint: "chat",
        allowWrite: true,
        isolatedWorktree: true,
        maxBudgetUsd: 1.0,
        configOverrides: { baseUrl: gw.baseUrl, apiKey: "test-key" },
        workers: [
          { name: "author", role: "author", task: "Create partial.txt and keep working" },
          { name: "verifier", role: "verifier", dependsOn: ["author"], task: "Verify partial.txt" },
        ],
      },
      env,
    );
    swarmId = started.swarmId;
    const snap = started.snapshot;

    assert.equal(snap.status, "stopped");
    assert.equal(snap.budgetExceeded, true);
    assert.equal(snap.maxBudgetUsd, 1.0);
    assert.equal(snap.estimatedCostUsd, 1.1);
    assert.match(snap.budgetStopReason || "", /\$1\.00/);
    assert.equal(callsByWorker.get("author"), 2);
    assert.equal(callsByWorker.get("verifier") || 0, 0, "Downstream verifier must not run after swarm cap triggers");

    const author = snap.workers.find((w) => w.name === "author");
    assert.ok(author?.worktreePath, "Author isolated worktree path must be recorded");
    assert.equal(fs.existsSync(author.worktreePath), true, "Isolated worktree must be preserved on budget stop");
    assert.equal(
      fs.readFileSync(path.join(author.worktreePath, "partial.txt"), "utf8"),
      "preserved partial work\n",
      "Partial edits in isolated worktree must remain intact",
    );

    const budgetBoardMsg = snap.board.find((m) => m.from === "system" && /USD budget cap/i.test(m.text));
    assert.ok(budgetBoardMsg, "Expected system budget-limit notice on swarm board");

    // Verify delta snapshot carries budget and USD spend fields
    const delta = getMagpieSwarmDeltaSnapshot(swarmId, 0, env);
    assert.ok(delta?.delta);
    assert.equal(delta.delta.estimatedCostUsd, 1.1);
    assert.equal(delta.delta.maxBudgetUsd, 1.0);
    assert.equal(delta.delta.budgetExceeded, true);

    // Verify markdown report includes swarm USD spend, cap, per-worker USD spend, and notice
    const md = formatSwarmSnapshotMarkdown(snap);
    assert.match(md, /\*\*Budget\*\*: \$1\.10 \/ \$1\.00/);
    assert.match(md, /Budget cap reached/i);
    assert.match(md, /\$1\.10/);
  } finally {
    if (swarmId) {
      try {
        await stopMagpieSwarm(swarmId, env, { cleanupWorktrees: true });
      } catch {
        // ignore cleanup error in teardown
      }
    }
    await gw.close();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("per-worker maxBudgetUsd stops affected worker while sibling worker completes", async () => {
  const { tmpRoot, repoDir, dataDir } = await createTempGitRepo("magpie-budget-worker-");
  const callsByWorker = new Map();

  const gw = await createMockGateway({
    models: [
      {
        id: "codex/gpt-6.2-worker",
        owned_by: "codex",
        display_name: "GPT-6.2 Worker",
        tool_call: true,
        pricing: { prompt: 0.00001, completion: 0.00002 },
      },
    ],
    onChatCompletion: async (body) => {
      const wName = getWorkerNameFromMessages(body.messages);
      const count = (callsByWorker.get(wName) || 0) + 1;
      callsByWorker.set(wName, count);

      if (wName === "capped") {
        // $0.60 per call > $0.50 per-worker cap -> stops after 1 call
        return {
          role: "assistant",
          content: "Capped worker partial step",
          tool_calls: [
            {
              id: `cap_${count}`,
              type: "function",
              function: { name: "list_dir", arguments: JSON.stringify({ path: "." }) },
            },
          ],
          usage: { prompt_tokens: 60_000, completion_tokens: 0 },
        };
      }

      // Sibling worker completes cleanly at $0.10
      return {
        role: "assistant",
        content: "Uncapped worker finished cleanly.",
        usage: { prompt_tokens: 10_000, completion_tokens: 0 },
      };
    },
  });

  const env = { ...process.env, MAGPIE_BRIDGE_DATA_DIR: dataDir };
  try {
    const started = await startMagpieSwarm(
      {
        title: "Per-Worker Budget Cap Test",
        workspaceRoot: repoDir,
        model: "codex/gpt-6.2-worker",
        endpoint: "chat",
        maxBudgetUsd: 5.0,
        configOverrides: { baseUrl: gw.baseUrl, apiKey: "test-key" },
        workers: [
          { name: "capped", role: "researcher", maxBudgetUsd: 0.5, task: "Keep exploring" },
          { name: "sibling", role: "researcher", task: "Finish quickly" },
        ],
      },
      env,
    );

    const snap = started.snapshot;
    const capped = snap.workers.find((w) => w.name === "capped");
    const sibling = snap.workers.find((w) => w.name === "sibling");

    assert.equal(callsByWorker.get("capped"), 1);
    assert.equal(capped.status, "stopped");
    assert.equal(capped.exhaustedBudget, true);
    assert.equal(capped.maxBudgetUsd, 0.5);
    assert.equal(capped.tokens.estimatedCostUsd, 0.6);

    assert.equal(sibling.status, "done");
    assert.equal(sibling.exhaustedBudget, false);
    assert.equal(sibling.tokens.estimatedCostUsd, 0.1);

    assert.equal(snap.status, "stopped");
    assert.equal(snap.budgetExceeded, true);
    assert.equal(snap.estimatedCostUsd, 0.7);
    assert.ok(
      snap.board.some((m) => m.from === "system" && /@capped.*per-worker USD budget cap/i.test(m.text)),
      "Expected per-worker budget notice on board",
    );

    const md = formatSwarmSnapshotMarkdown(snap);
    assert.match(md, /\*\*Budget\*\*: \$0\.70 \/ \$5\.00/);
    assert.match(md, /\$0\.60 \/ \$0\.50 cap \(budget reached\)/);
    assert.match(md, /\$0\.10/);
  } finally {
    await gw.close();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("swarm-only cap crossed on a response blocks tool dispatch and verification immediately", async () => {
  const { tmpRoot, repoDir, dataDir } = await createTempGitRepo("magpie-budget-immediate-");
  let llmCalls = 0;

  const gw = await createMockGateway({
    models: [
      {
        id: "codex/gpt-6.2-immediate",
        owned_by: "codex",
        display_name: "GPT-6.2 Immediate",
        tool_call: true,
        pricing: { prompt: 0.00001, completion: 0.00002 },
      },
    ],
    onChatCompletion: async (body) => {
      llmCalls += 1;
      const wName = getWorkerNameFromMessages(body.messages);
      if (wName === "tool_worker") {
        // $0.60 >= $0.50 swarm cap on response that tries to write a file
        return {
          role: "assistant",
          content: "Attempting tool write",
          tool_calls: [
            {
              id: "blocked_write_1",
              type: "function",
              function: {
                name: "write_file",
                arguments: JSON.stringify({ path: "should-not-exist.txt", content: "blocked\n" }),
              },
            },
          ],
          usage: { prompt_tokens: 60_000, completion_tokens: 0 },
        };
      }
      // $0.60 >= $0.50 swarm cap on text response that would otherwise trigger verifyCommand
      return {
        role: "assistant",
        content: "Finished text response",
        usage: { prompt_tokens: 60_000, completion_tokens: 0 },
      };
    },
  });

  const env = { ...process.env, MAGPIE_BRIDGE_DATA_DIR: dataDir };
  try {
    // Case 1: tool dispatch must be blocked before executing write_file
    const toolSwarm = await startMagpieSwarm(
      {
        title: "Swarm-Only Cap Blocks Tools",
        workspaceRoot: repoDir,
        model: "codex/gpt-6.2-immediate",
        endpoint: "chat",
        allowWrite: true,
        maxBudgetUsd: 0.5,
        configOverrides: { baseUrl: gw.baseUrl, apiKey: "test-key" },
        workers: [{ name: "tool_worker", role: "author", task: "Write a file" }],
      },
      env,
    );

    assert.equal(llmCalls, 1);
    assert.equal(toolSwarm.snapshot.status, "stopped");
    assert.equal(toolSwarm.snapshot.budgetExceeded, true);
    assert.equal(toolSwarm.snapshot.estimatedCostUsd, 0.6);
    assert.equal(
      fs.existsSync(path.join(repoDir, "should-not-exist.txt")),
      false,
      "Tool call from response that crossed swarm-only cap must not execute",
    );
    assert.equal(toolSwarm.snapshot.workers[0].stepsExecuted, 0);

    // Case 2: auto-verification must be blocked before running verifyCommand
    const verifySwarm = await startMagpieSwarm(
      {
        title: "Swarm-Only Cap Blocks Verification",
        workspaceRoot: repoDir,
        model: "codex/gpt-6.2-immediate",
        endpoint: "chat",
        allowShell: true,
        maxBudgetUsd: 0.5,
        configOverrides: { baseUrl: gw.baseUrl, apiKey: "test-key" },
        workers: [
          {
            name: "verify_worker",
            role: "author",
            allowShell: true,
            verifyCommand: "node -e \"require('node:fs').writeFileSync('verify-ran.txt','ran')\"",
            task: "Finish and trigger verify",
          },
        ],
      },
      env,
    );

    assert.equal(llmCalls, 2);
    assert.equal(verifySwarm.snapshot.status, "stopped");
    assert.equal(verifySwarm.snapshot.budgetExceeded, true);
    assert.equal(verifySwarm.snapshot.estimatedCostUsd, 0.6);
    assert.equal(
      fs.existsSync(path.join(repoDir, "verify-ran.txt")),
      false,
      "verifyCommand must not run after response crosses swarm-only cap",
    );
    assert.equal(verifySwarm.snapshot.workers[0].verifyResult, null);
  } finally {
    await gw.close();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("single-agent maxBudgetUsd crossed during wrap-up response sets exhaustedBudget=true", async () => {
  const { tmpRoot, repoDir, dataDir } = await createTempGitRepo("magpie-budget-wrapup-");
  let llmCalls = 0;

  const gw = await createMockGateway({
    models: [
      {
        id: "codex/gpt-6.2-wrapup",
        owned_by: "codex",
        display_name: "GPT-6.2 Wrapup",
        tool_call: true,
        pricing: { prompt: 0.00001, completion: 0.00002 },
      },
    ],
    onChatCompletion: async () => {
      llmCalls += 1;
      if (llmCalls === 1) {
        // Step 1: $0.60 < $1.00 cap, uses a tool and exhausts maxSteps=1
        return {
          role: "assistant",
          content: "Listing files",
          tool_calls: [
            {
              id: "wrap_list_1",
              type: "function",
              function: { name: "list_files", arguments: JSON.stringify({}) },
            },
          ],
          usage: { prompt_tokens: 60_000, completion_tokens: 0 },
        };
      }
      // Wrap-up call: $0.50 -> total $1.10 >= $1.00 cap
      return {
        role: "assistant",
        content: "Wrap-up summary after step limit.",
        usage: { prompt_tokens: 50_000, completion_tokens: 0 },
      };
    },
  });

  try {
    const env = { ...process.env, MAGPIE_BRIDGE_DATA_DIR: dataDir };
    const res = await runMagpieAgentTask(
      {
        task: "Inspect repository",
        model: "codex/gpt-6.2-wrapup",
        endpoint: "chat",
        workspaceRoot: repoDir,
        maxSteps: 1,
        maxBudgetUsd: 1.0,
        configOverrides: { baseUrl: gw.baseUrl, apiKey: "test-key" },
      },
      env,
    );

    assert.equal(llmCalls, 2);
    assert.equal(res.exhaustedSteps, true);
    assert.equal(res.exhaustedBudget, true);
    assert.equal(res.estimatedCostUsd, 1.1);
    assert.equal(res.maxBudgetUsd, 1.0);
    assert.equal(res.finalAnswer, "Wrap-up summary after step limit.");
  } finally {
    await gw.close();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("message queued during an exhausted worker's final call does not leave an idle swarm running", async () => {
  const { tmpRoot, repoDir, dataDir } = await createTempGitRepo("magpie-budget-inbox-");
  const callsByWorker = new Map();

  let releaseCappedCall;
  const cappedGate = new Promise((resolve) => {
    releaseCappedCall = resolve;
  });
  let cappedStarted;
  const cappedStartedPromise = new Promise((resolve) => {
    cappedStarted = resolve;
  });

  const gw = await createMockGateway({
    models: [
      {
        id: "codex/gpt-6.2-inbox",
        owned_by: "codex",
        display_name: "GPT-6.2 Inbox",
        tool_call: true,
        pricing: { prompt: 0.00001, completion: 0.00002 },
      },
    ],
    onChatCompletion: async (body) => {
      const wName = getWorkerNameFromMessages(body.messages);
      const count = (callsByWorker.get(wName) || 0) + 1;
      callsByWorker.set(wName, count);

      if (wName === "capped") {
        cappedStarted();
        // Wait until sibling has posted a message into capped's inbox while capped is mid-call
        await cappedGate;
        // Resolve with $0.60 >= $0.50 per-worker cap
        return {
          role: "assistant",
          content: "Capped final partial response",
          usage: { prompt_tokens: 60_000, completion_tokens: 0 },
        };
      }

      if (wName === "sibling" && count === 1) {
        // Ensure capped is actively in-flight before posting to @capped
        await cappedStartedPromise;
        return {
          role: "assistant",
          content: "Messaging @capped",
          tool_calls: [
            {
              id: "sib_post_1",
              type: "function",
              function: {
                name: "board_post",
                arguments: JSON.stringify({
                  to: ["@capped"],
                  kind: "message",
                  text: "Follow up on this message @capped",
                }),
              },
            },
          ],
          usage: { prompt_tokens: 10_000, completion_tokens: 0 },
        };
      }

      // Sibling's 2nd call: board_post has already queued into capped.inbox -> release capped and finish
      releaseCappedCall();
      return {
        role: "assistant",
        content: "Sibling finished cleanly.",
        usage: { prompt_tokens: 10_000, completion_tokens: 0 },
      };
    },
  });

  const env = { ...process.env, MAGPIE_BRIDGE_DATA_DIR: dataDir };
  try {
    const started = await startMagpieSwarm(
      {
        title: "Exhausted Worker Inbox Settlement Test",
        workspaceRoot: repoDir,
        model: "codex/gpt-6.2-inbox",
        endpoint: "chat",
        concurrency: 2,
        maxBudgetUsd: 5.0,
        configOverrides: { baseUrl: gw.baseUrl, apiKey: "test-key" },
        workers: [
          { name: "capped", role: "researcher", maxBudgetUsd: 0.5, task: "Do capped research" },
          { name: "sibling", role: "researcher", task: "Notify @capped and finish" },
        ],
      },
      env,
    );

    const snap = started.snapshot;
    const capped = snap.workers.find((w) => w.name === "capped");
    const sibling = snap.workers.find((w) => w.name === "sibling");

    assert.equal(snap.status, "stopped");
    assert.equal(snap.budgetExceeded, true);
    assert.equal(callsByWorker.get("capped"), 1, "Exhausted worker must not be woken by queued inbox messages");
    assert.equal(capped.status, "stopped");
    assert.equal(capped.exhaustedBudget, true);
    assert.equal(sibling.status, "done");
    assert.equal(sibling.exhaustedBudget, false);
  } finally {
    releaseCappedCall?.();
    await gw.close();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("mixed pricing (priced + unpriced worker with tokens) emits budgetWarning even with numeric partial sum and missingUsageCalls=0", async () => {
  const { tmpRoot, repoDir, dataDir } = await createTempGitRepo("magpie-budget-mixed-");
  const gw = await createMockGateway({
    models: [
      {
        id: "codex/gpt-6.2-priced",
        owned_by: "codex",
        display_name: "GPT-6.2 Priced",
        tool_call: true,
        pricing: { prompt: 0.00001, completion: 0.00002 },
      },
      {
        id: "codex/gpt-6.2-unpriced",
        owned_by: "codex",
        display_name: "GPT-6.2 Unpriced",
        tool_call: true,
      },
    ],
    onChatCompletion: async (body) => {
      if (body.model === "codex/gpt-6.2-priced") {
        // $0.50
        return {
          role: "assistant",
          content: "Priced response completed.",
          usage: { prompt_tokens: 50_000, completion_tokens: 0 },
        };
      }
      // Unpriced model still returns token counts -> missingUsageCalls=0, estimatedCostUsd=null
      return {
        role: "assistant",
        content: "Unpriced response completed.",
        usage: { prompt_tokens: 20_000, completion_tokens: 5_000 },
      };
    },
  });

  const env = { ...process.env, MAGPIE_BRIDGE_DATA_DIR: dataDir };
  try {
    const started = await startMagpieSwarm(
      {
        title: "Mixed Pricing Swarm",
        workspaceRoot: repoDir,
        model: "codex/gpt-6.2-priced",
        endpoint: "chat",
        maxBudgetUsd: 1.0,
        configOverrides: { baseUrl: gw.baseUrl, apiKey: "test-key" },
        workers: [
          { name: "priced", role: "researcher", model: "codex/gpt-6.2-priced", task: "Priced task" },
          { name: "unpriced", role: "researcher", model: "codex/gpt-6.2-unpriced", task: "Unpriced task" },
        ],
      },
      env,
    );

    const snap = started.snapshot;
    const priced = snap.workers.find((w) => w.name === "priced");
    const unpriced = snap.workers.find((w) => w.name === "unpriced");

    assert.equal(snap.status, "completed");
    assert.equal(snap.estimatedCostUsd, 0.5, "Partial sum should remain numeric ($0.50)");
    assert.equal(snap.usage.missingUsageCalls, 0, "Both workers reported token usage");
    assert.equal(snap.usage.reportedUsageCalls, 2);
    assert.equal(snap.usage.unpricedCalls, 1);
    assert.equal(priced.tokens.estimatedCostUsd, 0.5);
    assert.equal(priced.tokens.unpricedCalls, 0);
    assert.equal(unpriced.tokens.estimatedCostUsd, null);
    assert.equal(unpriced.tokens.missingUsageCalls, 0);
    assert.equal(unpriced.tokens.unpricedCalls, 1);

    assert.ok(snap.budgetWarning, "Expected explicit budgetWarning for mixed pricing with numeric partial sum");
    assert.match(snap.budgetWarning, /@unpriced/);
    assert.match(snap.budgetWarning, /\$0\.50/);
    assert.match(snap.budgetWarning, /pricing metadata/i);

    const delta = getMagpieSwarmDeltaSnapshot(started.swarmId, 0, env);
    assert.ok(delta?.delta?.budgetWarning, "Delta snapshot must carry mixed-pricing budgetWarning");
    assert.match(delta.delta.budgetWarning, /@unpriced/);

    const md = formatSwarmSnapshotMarkdown(snap);
    assert.match(md, /@unpriced/);
    assert.match(md, /pricing metadata/i);

    // Single-agent mixed pricing across turns (priced turn 1 -> unpriced turn 2 on resume)
    const turn1 = await runMagpieAgentTask(
      {
        task: "Priced turn 1",
        model: "codex/gpt-6.2-priced",
        endpoint: "chat",
        workspaceRoot: repoDir,
        maxBudgetUsd: 1.0,
        configOverrides: { baseUrl: gw.baseUrl, apiKey: "test-key" },
      },
      env,
    );
    assert.equal(turn1.estimatedCostUsd, 0.5);
    assert.equal(turn1.budgetWarning, null);

    const turn2 = await runMagpieAgentTask(
      {
        resumeAgentId: turn1.agentId,
        task: "Unpriced turn 2",
        model: "codex/gpt-6.2-unpriced",
        endpoint: "chat",
        maxBudgetUsd: 1.0,
        configOverrides: { baseUrl: gw.baseUrl, apiKey: "test-key" },
      },
      env,
    );
    assert.equal(turn2.estimatedCostUsd, 0.5);
    assert.equal(turn2.usage.missingUsageCalls, 0);
    assert.equal(turn2.usage.unpricedCalls, 1);
    assert.ok(turn2.budgetWarning, "Expected single-agent budgetWarning on mixed-pricing resume");
    assert.match(turn2.budgetWarning, /only accounts for priced calls|pricing metadata/i);
  } finally {
    await gw.close();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

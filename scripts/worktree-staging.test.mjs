import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  _swarmPersistInternals,
  getMagpieSwarmSnapshot,
  mergeMagpieSwarmWorktrees,
  retryFailedWorkers,
  startMagpieSwarm,
  stopMagpieSwarm,
} from "./swarm-engine.mjs";
import {
  cleanupSwarmWorktrees,
  createWorkerWorktree,
  mergeSwarmWorktrees,
  snapshotWorkerWorktree,
} from "./worktree-manager.mjs";

function runGitSync(args, cwd) {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed (exit ${res.status}): ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

async function initTempGitRepo(prefix = "magpie-stage-test-") {
  const repoDir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), `${prefix}data-`));
  runGitSync(["init"], repoDir);
  runGitSync(["config", "user.email", "test@magpie.local"], repoDir);
  runGitSync(["config", "user.name", "Magpie Test"], repoDir);
  runGitSync(["config", "core.autocrlf", "false"], repoDir);
  await fsp.writeFile(path.join(repoDir, "README.md"), "# Baseline\n", "utf8");
  runGitSync(["add", "."], repoDir);
  runGitSync(["commit", "-m", "initial"], repoDir);
  return { repoDir, dataDir };
}

function makeToolCallResponse(toolCalls) {
  return {
    id: `chatcmpl-${Math.random().toString(36).slice(2, 8)}`,
    object: "chat.completion",
    model: "mock/test-model",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: null,
          tool_calls: toolCalls.map((tc, idx) => ({
            id: `call_${idx}_${Math.random().toString(36).slice(2, 6)}`,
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
    usage: { prompt_tokens: 12, completion_tokens: 8 },
  };
}

function extractWorkerName(messages) {
  const sys = (messages || []).find((m) => m.role === "system")?.content || "";
  const match = String(sys).match(/You are worker @([^\s(]+)/);
  return match ? match[1] : "unknown";
}

async function startScriptedGateway(handler) {
  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "mock/test-model", tool_call: true }] }));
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
          const payload = await handler({ workerName, messages, parsed });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(payload));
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
  const addr = server.address();
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test("Probe P6: isolated producer stages artifact.txt into read-only downstream consumer without ENOENT and refreshes prelisted files", async () => {
  const { repoDir, dataDir } = await initTempGitRepo("magpie-p6-");
  const consumerPrompts = [];
  const consumerToolResults = [];
  const stepCounts = new Map();

  const gateway = await startScriptedGateway(async ({ workerName, messages }) => {
    const step = (stepCounts.get(workerName) || 0) + 1;
    stepCounts.set(workerName, step);

    if (workerName === "producer") {
      if (step === 1) {
        return makeToolCallResponse([
          {
            name: "write_file",
            arguments: { path: "artifact.txt", content: "produced-by-isolated-worker\n" },
          },
        ]);
      }
      return makeToolCallResponse([{ name: "finish_task", arguments: { summary: "Created artifact.txt" } }]);
    }

    if (workerName === "consumer") {
      if (step === 1) {
        const userMsg = messages.find((m) => m.role === "user");
        consumerPrompts.push(String(userMsg?.content || ""));
        return makeToolCallResponse([{ name: "read_file", arguments: { path: "artifact.txt" } }]);
      }
      const lastTool = [...messages].reverse().find((m) => m.role === "tool");
      consumerToolResults.push(String(lastTool?.content || ""));
      return makeToolCallResponse([
        { name: "finish_task", arguments: { summary: `Read artifact: ${String(lastTool?.content || "").trim()}` } },
      ]);
    }

    return makeToolCallResponse([{ name: "finish_task", arguments: { summary: "Done" } }]);
  });

  try {
    const res = await startMagpieSwarm(
      {
        title: "Probe P6 Linear Pipeline",
        model: "mock/test-model",
        endpoint: "chat",
        workspaceRoot: repoDir,
        isolatedWorktree: true,
        autoMergeWorktrees: true,
        configOverrides: { baseUrl: gateway.baseUrl, stream: false, apiKey: "test-key" },
        workers: [
          {
            name: "producer",
            role: "author",
            allowWrite: true,
            task: "Create artifact.txt",
          },
          {
            name: "consumer",
            role: "verifier",
            allowWrite: false,
            dependsOn: ["producer"],
            task: "Read artifact.txt created by producer",
          },
        ],
      },
      { ...process.env, PLUGIN_DATA: dataDir },
    );

    assert.equal(res.snapshot.status, "completed");
    assert.equal(res.snapshot.worktreeMergeSummary?.ok, true);
    assert.deepEqual(res.snapshot.worktreeMergeSummary?.conflicts, []);
    assert.deepEqual(res.snapshot.worktreeMergeSummary?.filesApplied, ["artifact.txt"]);

    // Consumer must see artifact.txt in its prelisted file map and read it without ENOENT
    assert.equal(consumerPrompts.length, 1);
    assert.ok(
      consumerPrompts[0].includes("artifact.txt"),
      `Expected consumer prelisted workspace files to include artifact.txt, got:\n${consumerPrompts[0]}`,
    );
    assert.equal(consumerToolResults.length, 1);
    assert.equal(consumerToolResults[0].includes("ENOENT"), false);
    assert.ok(consumerToolResults[0].includes("produced-by-isolated-worker"));

    // Main repo has artifact.txt after final merge and zero leftover magpie-swarm/* branches
    assert.equal(await fsp.readFile(path.join(repoDir, "artifact.txt"), "utf8"), "produced-by-isolated-worker\n");
    assert.equal(runGitSync(["branch", "--list", "magpie-swarm/*"], repoDir), "");
  } finally {
    await gateway.close();
    await fsp.rm(repoDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("Diamond DAG: parallel disjoint upstream writers stage cleanly into downstream fan-in integrator", async () => {
  const { repoDir, dataDir } = await initTempGitRepo("magpie-diamond-ok-");
  const stepCounts = new Map();
  let phase0Active = 0;
  let phase0Peak = 0;
  let releasePhase0;
  const phase0Gate = new Promise((resolve) => {
    releasePhase0 = resolve;
  });
  const integratorReads = [];

  const gateway = await startScriptedGateway(async ({ workerName, messages }) => {
    const step = (stepCounts.get(workerName) || 0) + 1;
    stepCounts.set(workerName, step);

    if (workerName === "left" || workerName === "right") {
      if (step === 1) {
        phase0Active++;
        if (phase0Active > phase0Peak) phase0Peak = phase0Active;
        if (phase0Active >= 2) releasePhase0();
        await Promise.race([phase0Gate, new Promise((r) => setTimeout(r, 2000))]);
        phase0Active--;
        return makeToolCallResponse([
          {
            name: "write_file",
            arguments: { path: `${workerName}.txt`, content: `from-${workerName}\n` },
          },
        ]);
      }
      return makeToolCallResponse([{ name: "finish_task", arguments: { summary: `Wrote ${workerName}.txt` } }]);
    }

    if (workerName === "integrator") {
      if (step === 1) {
        return makeToolCallResponse([
          { name: "read_file", arguments: { path: "left.txt" } },
          { name: "read_file", arguments: { path: "right.txt" } },
        ]);
      }
      if (step === 2) {
        const toolMsgs = messages.filter((m) => m.role === "tool").map((m) => String(m.content || ""));
        integratorReads.push(...toolMsgs);
        return makeToolCallResponse([
          {
            name: "write_file",
            arguments: { path: "combined.txt", content: "left+right\n" },
          },
        ]);
      }
      return makeToolCallResponse([{ name: "finish_task", arguments: { summary: "Integrated left and right" } }]);
    }

    return makeToolCallResponse([{ name: "finish_task", arguments: { summary: "Done" } }]);
  });

  try {
    const res = await startMagpieSwarm(
      {
        title: "Diamond Disjoint DAG",
        model: "mock/test-model",
        endpoint: "chat",
        workspaceRoot: repoDir,
        allowWrite: true,
        isolatedWorktree: true,
        autoMergeWorktrees: true,
        concurrency: 3,
        configOverrides: { baseUrl: gateway.baseUrl, stream: false, apiKey: "test-key" },
        workers: [
          { name: "left", task: "Write left.txt" },
          { name: "right", task: "Write right.txt" },
          {
            name: "integrator",
            dependsOn: ["left", "right"],
            task: "Read left.txt and right.txt and write combined.txt",
          },
        ],
      },
      { ...process.env, PLUGIN_DATA: dataDir },
    );

    assert.equal(res.snapshot.status, "completed");
    assert.equal(phase0Peak, 2, "Expected independent Phase 0 branches left and right to run in parallel");
    assert.ok(
      integratorReads.some((t) => t.includes("from-left")),
      "Integrator must read left.txt",
    );
    assert.ok(
      integratorReads.some((t) => t.includes("from-right")),
      "Integrator must read right.txt",
    );
    assert.equal(res.snapshot.worktreeMergeSummary?.ok, true);
    assert.deepEqual(res.snapshot.worktreeMergeSummary?.conflicts, []);
    assert.deepEqual(res.snapshot.worktreeMergeSummary?.filesApplied, ["combined.txt", "left.txt", "right.txt"]);

    assert.equal(await fsp.readFile(path.join(repoDir, "left.txt"), "utf8"), "from-left\n");
    assert.equal(await fsp.readFile(path.join(repoDir, "right.txt"), "utf8"), "from-right\n");
    assert.equal(await fsp.readFile(path.join(repoDir, "combined.txt"), "utf8"), "left+right\n");
    assert.equal(runGitSync(["branch", "--list", "magpie-swarm/*"], repoDir), "");
  } finally {
    await gateway.close();
    await fsp.rm(repoDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("Diamond DAG: conflicting edits to the same file fail downstream worker with structured conflict error", async () => {
  const { repoDir, dataDir } = await initTempGitRepo("magpie-diamond-conflict-");
  const stepCounts = new Map();
  let integratorInvoked = false;

  const gateway = await startScriptedGateway(async ({ workerName }) => {
    const step = (stepCounts.get(workerName) || 0) + 1;
    stepCounts.set(workerName, step);

    if (workerName === "left" || workerName === "right") {
      if (step === 1) {
        return makeToolCallResponse([
          {
            name: "write_file",
            arguments: { path: "shared.txt", content: `edited-by-${workerName}\n` },
          },
        ]);
      }
      return makeToolCallResponse([
        { name: "finish_task", arguments: { summary: `Edited shared.txt as ${workerName}` } },
      ]);
    }

    if (workerName === "integrator") {
      integratorInvoked = true;
    }

    return makeToolCallResponse([{ name: "finish_task", arguments: { summary: "Done" } }]);
  });

  const worktreesToCleanup = [];
  try {
    const res = await startMagpieSwarm(
      {
        title: "Diamond Conflict DAG",
        model: "mock/test-model",
        endpoint: "chat",
        workspaceRoot: repoDir,
        allowWrite: true,
        isolatedWorktree: true,
        autoMergeWorktrees: true,
        concurrency: 3,
        configOverrides: { baseUrl: gateway.baseUrl, stream: false, apiKey: "test-key" },
        workers: [
          { name: "left", task: "Edit shared.txt" },
          { name: "right", task: "Edit shared.txt" },
          { name: "integrator", dependsOn: ["left", "right"], task: "Integrate shared.txt" },
          { name: "finalizer", dependsOn: ["integrator"], task: "Finalize after integrator" },
        ],
      },
      { ...process.env, PLUGIN_DATA: dataDir },
    );

    for (const w of res.snapshot.workers) {
      if (w.worktreePath) worktreesToCleanup.push({ worktreePath: w.worktreePath, branch: w.branch });
    }

    assert.equal(res.snapshot.status, "failed");
    assert.equal(integratorInvoked, false, "Conflicting downstream worker must fail before invoking LLM");

    const integrator = res.snapshot.workers.find((w) => w.name === "integrator");
    assert.equal(integrator?.status, "failed");
    assert.match(integrator?.error || "", /shared\.txt/i);
    assert.match(integrator?.error || "", /worker-overlap/i);
    assert.deepEqual(integrator?.stagingConflicts, [
      { file: "shared.txt", reason: "worker-overlap", workers: ["left", "right"] },
    ]);

    const finalizer = res.snapshot.workers.find((w) => w.name === "finalizer");
    assert.equal(finalizer?.status, "failed");
    assert.match(finalizer?.error || "", /integrator/);

    // Main repo must remain untouched
    assert.equal(fs.existsSync(path.join(repoDir, "shared.txt")), false);
    assert.equal(runGitSync(["status", "--porcelain"], repoDir), "");
  } finally {
    if (worktreesToCleanup.length > 0) {
      await cleanupSwarmWorktrees({ workspaceRoot: repoDir, worktrees: worktreesToCleanup }).catch(() => {});
    }
    await gateway.close();
    await fsp.rm(repoDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("Two-stage writer chain: downstream edits and deletions supersede upstream versions with zero worker-overlap conflicts", async () => {
  const { repoDir, dataDir } = await initTempGitRepo("magpie-chain-edit-");
  const stepCounts = new Map();
  let refinerSawV1 = false;

  const gateway = await startScriptedGateway(async ({ workerName, messages }) => {
    const step = (stepCounts.get(workerName) || 0) + 1;
    stepCounts.set(workerName, step);

    if (workerName === "generator") {
      if (step === 1) {
        return makeToolCallResponse([
          { name: "write_file", arguments: { path: "doc.txt", content: "v1-generated\n" } },
          { name: "write_file", arguments: { path: "ephemeral.txt", content: "temporary\n" } },
        ]);
      }
      return makeToolCallResponse([
        { name: "finish_task", arguments: { summary: "Generated doc.txt and ephemeral.txt" } },
      ]);
    }

    if (workerName === "refiner") {
      if (step === 1) {
        return makeToolCallResponse([{ name: "read_file", arguments: { path: "doc.txt" } }]);
      }
      if (step === 2) {
        const lastTool = [...messages].reverse().find((m) => m.role === "tool");
        refinerSawV1 = String(lastTool?.content || "").includes("v1-generated");
        const removeEphemeralCmd =
          process.platform === "win32" ? "Remove-Item -LiteralPath ./ephemeral.txt -Force" : "rm -f ephemeral.txt";
        return makeToolCallResponse([
          { name: "write_file", arguments: { path: "doc.txt", content: "v2-refined\n" } },
          { name: "run_command", arguments: { command: removeEphemeralCmd } },
        ]);
      }
      return makeToolCallResponse([
        { name: "finish_task", arguments: { summary: "Refined doc.txt to v2 and removed ephemeral.txt" } },
      ]);
    }

    return makeToolCallResponse([{ name: "finish_task", arguments: { summary: "Done" } }]);
  });

  try {
    const res = await startMagpieSwarm(
      {
        title: "Two-Stage Writer Chain",
        model: "mock/test-model",
        endpoint: "chat",
        workspaceRoot: repoDir,
        allowWrite: true,
        allowShell: true,
        deniedCommands: [],
        isolatedWorktree: true,
        autoMergeWorktrees: true,
        configOverrides: { baseUrl: gateway.baseUrl, stream: false, apiKey: "test-key" },
        workers: [
          { name: "generator", task: "Create doc.txt v1 and ephemeral.txt" },
          { name: "refiner", dependsOn: ["generator"], task: "Edit doc.txt to v2 and delete ephemeral.txt" },
        ],
      },
      { ...process.env, PLUGIN_DATA: dataDir },
    );

    assert.equal(res.snapshot.status, "completed");
    assert.equal(refinerSawV1, true, "Refiner must see v1 generated by upstream worker");
    assert.equal(res.snapshot.worktreeMergeSummary?.ok, true);
    assert.deepEqual(res.snapshot.worktreeMergeSummary?.conflicts, []);
    assert.deepEqual(res.snapshot.worktreeMergeSummary?.mergedWorkers, ["generator", "refiner"]);
    assert.deepEqual(res.snapshot.worktreeMergeSummary?.filesApplied, ["doc.txt", "ephemeral.txt"]);

    // Final repo state matches refiner's version
    assert.equal(await fsp.readFile(path.join(repoDir, "doc.txt"), "utf8"), "v2-refined\n");
    assert.equal(fs.existsSync(path.join(repoDir, "ephemeral.txt")), false);
    assert.equal(runGitSync(["branch", "--list", "magpie-swarm/*"], repoDir), "");
  } finally {
    await gateway.close();
    await fsp.rm(repoDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("autoMergeWorktrees: false keeps main repo clean during & after swarm while downstream sees upstream edits, and deferred disk merge succeeds", async () => {
  const { repoDir, dataDir } = await initTempGitRepo("magpie-no-automerge-");
  const stepCounts = new Map();
  let consumerSawArtifact = false;

  const gateway = await startScriptedGateway(async ({ workerName, messages }) => {
    const step = (stepCounts.get(workerName) || 0) + 1;
    stepCounts.set(workerName, step);

    if (workerName === "producer") {
      if (step === 1) {
        return makeToolCallResponse([
          { name: "write_file", arguments: { path: "staged.txt", content: "staged-content\n" } },
        ]);
      }
      return makeToolCallResponse([{ name: "finish_task", arguments: { summary: "Wrote staged.txt" } }]);
    }

    if (workerName === "consumer") {
      if (step === 1) {
        return makeToolCallResponse([{ name: "read_file", arguments: { path: "staged.txt" } }]);
      }
      const lastTool = [...messages].reverse().find((m) => m.role === "tool");
      consumerSawArtifact = String(lastTool?.content || "").includes("staged-content");
      return makeToolCallResponse([{ name: "finish_task", arguments: { summary: "Verified staged.txt" } }]);
    }

    return makeToolCallResponse([{ name: "finish_task", arguments: { summary: "Done" } }]);
  });

  const baseEnv = { ...process.env, PLUGIN_DATA: dataDir };
  try {
    const res = await startMagpieSwarm(
      {
        title: "No AutoMerge Verification",
        model: "mock/test-model",
        endpoint: "chat",
        workspaceRoot: repoDir,
        isolatedWorktree: true,
        autoMergeWorktrees: false,
        configOverrides: { baseUrl: gateway.baseUrl, stream: false, apiKey: "test-key" },
        workers: [
          { name: "producer", allowWrite: true, task: "Write staged.txt" },
          { name: "consumer", allowWrite: false, dependsOn: ["producer"], task: "Read staged.txt" },
        ],
      },
      baseEnv,
    );

    assert.equal(res.snapshot.status, "completed");
    assert.equal(consumerSawArtifact, true, "Consumer must see staged.txt even when autoMergeWorktrees is false");
    assert.equal(res.snapshot.worktreeMergeSummary, null);

    // Main repo working tree must remain completely clean
    assert.equal(fs.existsSync(path.join(repoDir, "staged.txt")), false);
    assert.equal(runGitSync(["status", "--porcelain"], repoDir), "");

    // Simulate process restart by evicting from in-memory activeSwarms, then merge from disk snapshot
    _swarmPersistInternals.activeSwarms.delete(res.swarmId);
    const merged = await mergeMagpieSwarmWorktrees(res.swarmId, baseEnv);
    assert.equal(merged.mergeResult.ok, true);
    assert.deepEqual(merged.mergeResult.conflicts, []);
    assert.deepEqual(merged.mergeResult.filesApplied, ["staged.txt"]);
    assert.equal(await fsp.readFile(path.join(repoDir, "staged.txt"), "utf8"), "staged-content\n");
    assert.equal(runGitSync(["branch", "--list", "magpie-swarm/*"], repoDir), "");
  } finally {
    await gateway.close();
    await fsp.rm(repoDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("snapshotWorkerWorktree and createWorkerWorktree block symlinks and preserve magpie-swarm/* branch cleanup", async () => {
  const { repoDir, dataDir } = await initTempGitRepo("magpie-stage-symlink-");
  const outsideDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-stage-outside-"));
  const worktrees = [];

  try {
    const secretFile = path.join(outsideDir, "secret.txt");
    await fsp.writeFile(secretFile, "TOP_SECRET", "utf8");

    const wtUp = await createWorkerWorktree({
      swarmId: "swarm-sec",
      workerName: "upstream",
      workspaceRoot: repoDir,
      dataDir,
    });
    worktrees.push(wtUp);

    await fsp.writeFile(path.join(wtUp.worktreePath, "legit.txt"), "safe-content\n", "utf8");
    await fsp.symlink(secretFile, path.join(wtUp.worktreePath, "evil_link.txt"));

    const snap = await snapshotWorkerWorktree({
      worktreePath: wtUp.worktreePath,
      baseCommit: wtUp.baseCommit,
      workerName: "upstream",
    });
    assert.deepEqual(snap.modifiedFiles, ["legit.txt"]);
    assert.ok(
      snap.blocked.some((b) => b.file === "evil_link.txt" && b.reason === "symlink-blocked"),
      "Expected snapshotWorkerWorktree to block evil_link.txt",
    );

    const wtDown = await createWorkerWorktree({
      swarmId: "swarm-sec",
      workerName: "downstream",
      workspaceRoot: repoDir,
      dataDir,
      upstreamWorktrees: [
        {
          name: "upstream",
          worktreePath: wtUp.worktreePath,
          baseCommit: wtUp.baseCommit,
          snapshotCommit: snap.snapshotCommit,
          dependsOn: [],
        },
      ],
    });
    worktrees.push(wtDown);

    assert.equal(await fsp.readFile(path.join(wtDown.worktreePath, "legit.txt"), "utf8"), "safe-content\n");
    assert.equal(fs.existsSync(path.join(wtDown.worktreePath, "evil_link.txt")), false);
    assert.ok(wtDown.branch.startsWith("magpie-swarm/"));

    const clean = await cleanupSwarmWorktrees({ workspaceRoot: repoDir, worktrees });
    assert.deepEqual(clean.errors, []);
    assert.equal(runGitSync(["branch", "--list", "magpie-swarm/*"], repoDir), "");
  } finally {
    await fsp.rm(repoDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(outsideDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("staged linear DAG separates baseCommit from mainBaseCommit and protects concurrently updated main files", async () => {
  const { repoDir, dataDir } = await initTempGitRepo("magpie-stage-main-drift-linear-");
  const stepCounts = new Map();
  let mainAdvanced = false;
  let worktreesToCleanup = [];

  try {
    await fsp.writeFile(path.join(repoDir, "shared.txt"), "main-v0\n", "utf8");
    await fsp.writeFile(path.join(repoDir, "unrelated.txt"), "unrelated-v0\n", "utf8");
    runGitSync(["add", "."], repoDir);
    runGitSync(["commit", "-m", "baseline files"], repoDir);
    const initialMainHead = runGitSync(["rev-parse", "HEAD"], repoDir);

    const gateway = await startScriptedGateway(async ({ workerName }) => {
      const step = (stepCounts.get(workerName) || 0) + 1;
      stepCounts.set(workerName, step);

      if (workerName === "producer") {
        if (step === 1) {
          return makeToolCallResponse([
            { name: "write_file", arguments: { path: "shared.txt", content: "producer-v1\n" } },
            { name: "write_file", arguments: { path: "artifact.txt", content: "from-producer\n" } },
          ]);
        }
        return makeToolCallResponse([{ name: "finish_task", arguments: { summary: "Producer done" } }]);
      }

      if (workerName === "editor") {
        if (step === 1) {
          // Advance main concurrently while the staged downstream worker is running
          if (!mainAdvanced) {
            mainAdvanced = true;
            await fsp.writeFile(path.join(repoDir, "shared.txt"), "main-v1-concurrent\n", "utf8");
            await fsp.writeFile(path.join(repoDir, "unrelated.txt"), "unrelated-v1-main\n", "utf8");
            runGitSync(["add", "shared.txt", "unrelated.txt"], repoDir);
            runGitSync(["commit", "-m", "concurrent main update"], repoDir);
          }
          return makeToolCallResponse([
            { name: "write_file", arguments: { path: "shared.txt", content: "editor-v2\n" } },
            { name: "write_file", arguments: { path: "downstream.txt", content: "from-editor\n" } },
          ]);
        }
        return makeToolCallResponse([{ name: "finish_task", arguments: { summary: "Editor done" } }]);
      }

      return makeToolCallResponse([{ name: "finish_task", arguments: { summary: "Done" } }]);
    });

    try {
      const baseEnv = { ...process.env, PLUGIN_DATA: dataDir };
      const res = await startMagpieSwarm(
        {
          title: "Staged Linear Main Drift",
          model: "mock/test-model",
          endpoint: "chat",
          workspaceRoot: repoDir,
          isolatedWorktree: true,
          autoMergeWorktrees: false,
          configOverrides: { baseUrl: gateway.baseUrl, stream: false, apiKey: "test-key" },
          workers: [
            { name: "producer", role: "author", allowWrite: true, task: "Edit shared.txt and create artifact.txt" },
            {
              name: "editor",
              role: "author",
              allowWrite: true,
              dependsOn: ["producer"],
              task: "Edit shared.txt and create downstream.txt",
            },
          ],
        },
        baseEnv,
      );

      assert.equal(res.snapshot.status, "completed");
      const producerSnap = res.snapshot.workers.find((w) => w.name === "producer");
      const editorSnap = res.snapshot.workers.find((w) => w.name === "editor");
      worktreesToCleanup = res.snapshot.workers
        .filter((w) => w.worktreePath)
        .map((w) => ({ worktreePath: w.worktreePath, branch: w.branch }));

      // Staged downstream worker distinguishes its staged start commit (baseCommit) from main's original baseline (mainBaseCommit)
      assert.equal(producerSnap.baseCommit, initialMainHead);
      assert.equal(producerSnap.mainBaseCommit, initialMainHead);
      assert.notEqual(producerSnap.snapshotCommit, initialMainHead);
      assert.equal(editorSnap.baseCommit, producerSnap.snapshotCommit);
      assert.equal(editorSnap.mainBaseCommit, initialMainHead);

      // Simulate cold-start merge from persisted disk snapshot
      _swarmPersistInternals.activeSwarms.delete(res.swarmId);
      const { mergeResult } = await mergeMagpieSwarmWorktrees(res.swarmId, baseEnv);

      assert.equal(mergeResult.ok, false);
      assert.deepEqual(mergeResult.mergedWorkers, []);
      assert.deepEqual(mergeResult.conflicts, [{ file: "shared.txt", reason: "main-advanced", workers: ["editor"] }]);
      assert.deepEqual(mergeResult.filesApplied, []);

      // Concurrent main updates must NOT be overwritten and no partial staged files may be applied
      assert.equal(await fsp.readFile(path.join(repoDir, "shared.txt"), "utf8"), "main-v1-concurrent\n");
      assert.equal(await fsp.readFile(path.join(repoDir, "unrelated.txt"), "utf8"), "unrelated-v1-main\n");
      assert.equal(fs.existsSync(path.join(repoDir, "artifact.txt")), false);
      assert.equal(fs.existsSync(path.join(repoDir, "downstream.txt")), false);
      // All worktrees remain intact on disk for retry
      assert.equal(fs.existsSync(producerSnap.worktreePath), true);
      assert.equal(fs.existsSync(editorSnap.worktreePath), true);
    } finally {
      await gateway.close();
    }
  } finally {
    if (worktreesToCleanup.length > 0) {
      await cleanupSwarmWorktrees({ workspaceRoot: repoDir, worktrees: worktreesToCleanup }).catch(() => {});
    }
    await fsp.rm(repoDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("staged fan-in DAG roots on common upstream mainBaseCommit and protects files updated on main before fan-in starts", async () => {
  const { repoDir, dataDir } = await initTempGitRepo("magpie-stage-main-drift-fanin-");
  const worktrees = [];

  try {
    await fsp.writeFile(path.join(repoDir, "shared.txt"), "main-v0\n", "utf8");
    runGitSync(["add", "."], repoDir);
    runGitSync(["commit", "-m", "baseline"], repoDir);
    const initialMainHead = runGitSync(["rev-parse", "HEAD"], repoDir);

    const wtLeft = await createWorkerWorktree({
      swarmId: "swarm-fanin-drift",
      workerName: "left",
      workspaceRoot: repoDir,
      dataDir,
    });
    worktrees.push(wtLeft);
    const wtRight = await createWorkerWorktree({
      swarmId: "swarm-fanin-drift",
      workerName: "right",
      workspaceRoot: repoDir,
      dataDir,
    });
    worktrees.push(wtRight);

    await fsp.writeFile(path.join(wtLeft.worktreePath, "left.txt"), "left-ok\n", "utf8");
    await fsp.writeFile(path.join(wtLeft.worktreePath, "shared.txt"), "left-v1\n", "utf8");
    await fsp.writeFile(path.join(wtRight.worktreePath, "right.txt"), "right-ok\n", "utf8");

    const snapLeft = await snapshotWorkerWorktree({
      worktreePath: wtLeft.worktreePath,
      baseCommit: wtLeft.baseCommit,
      workerName: "left",
    });
    const snapRight = await snapshotWorkerWorktree({
      worktreePath: wtRight.worktreePath,
      baseCommit: wtRight.baseCommit,
      workerName: "right",
    });

    // Advance main on shared.txt BEFORE the fan-in worker is even created
    await fsp.writeFile(path.join(repoDir, "shared.txt"), "main-v1-before-fanin\n", "utf8");
    runGitSync(["add", "shared.txt"], repoDir);
    runGitSync(["commit", "-m", "main advanced shared.txt"], repoDir);
    const advancedMainHead = runGitSync(["rev-parse", "HEAD"], repoDir);
    assert.notEqual(advancedMainHead, initialMainHead);

    const wtFanIn = await createWorkerWorktree({
      swarmId: "swarm-fanin-drift",
      workerName: "integrator",
      workspaceRoot: repoDir,
      dataDir,
      upstreamWorktrees: [
        {
          name: "left",
          worktreePath: wtLeft.worktreePath,
          baseCommit: wtLeft.baseCommit,
          mainBaseCommit: wtLeft.mainBaseCommit,
          snapshotCommit: snapLeft.snapshotCommit,
          dependsOn: [],
        },
        {
          name: "right",
          worktreePath: wtRight.worktreePath,
          baseCommit: wtRight.baseCommit,
          mainBaseCommit: wtRight.mainBaseCommit,
          snapshotCommit: snapRight.snapshotCommit,
          dependsOn: [],
        },
      ],
    });
    worktrees.push(wtFanIn);

    // Fan-in baseCommit is the combined staged commit, while mainBaseCommit remains initialMainHead (NOT advancedMainHead)
    assert.notEqual(wtFanIn.baseCommit, initialMainHead);
    assert.notEqual(wtFanIn.baseCommit, advancedMainHead);
    assert.equal(wtFanIn.mainBaseCommit, initialMainHead);

    await fsp.writeFile(path.join(wtFanIn.worktreePath, "shared.txt"), "integrator-v2\n", "utf8");
    await fsp.writeFile(path.join(wtFanIn.worktreePath, "summary.txt"), "integrated\n", "utf8");
    await snapshotWorkerWorktree({
      worktreePath: wtFanIn.worktreePath,
      baseCommit: wtFanIn.baseCommit,
      workerName: "integrator",
    });

    const mergeRes = await mergeSwarmWorktrees({
      workspaceRoot: repoDir,
      workers: [
        {
          name: "left",
          worktreePath: wtLeft.worktreePath,
          branch: wtLeft.branch,
          baseCommit: wtLeft.baseCommit,
          mainBaseCommit: wtLeft.mainBaseCommit,
          dependsOn: [],
        },
        {
          name: "right",
          worktreePath: wtRight.worktreePath,
          branch: wtRight.branch,
          baseCommit: wtRight.baseCommit,
          mainBaseCommit: wtRight.mainBaseCommit,
          dependsOn: [],
        },
        {
          name: "integrator",
          worktreePath: wtFanIn.worktreePath,
          branch: wtFanIn.branch,
          baseCommit: wtFanIn.baseCommit,
          mainBaseCommit: wtFanIn.mainBaseCommit,
          dependsOn: ["left", "right"],
        },
      ],
    });

    assert.equal(mergeRes.ok, false);
    assert.deepEqual(mergeRes.conflicts, [{ file: "shared.txt", reason: "main-advanced", workers: ["integrator"] }]);
    assert.deepEqual(mergeRes.mergedWorkers, []);
    assert.deepEqual(mergeRes.filesApplied, []);
    assert.equal(await fsp.readFile(path.join(repoDir, "shared.txt"), "utf8"), "main-v1-before-fanin\n");
    assert.equal(fs.existsSync(path.join(repoDir, "left.txt")), false);
    assert.equal(fs.existsSync(path.join(repoDir, "right.txt")), false);
    assert.equal(fs.existsSync(path.join(repoDir, "summary.txt")), false);
  } finally {
    if (worktrees.length > 0) {
      await cleanupSwarmWorktrees({ workspaceRoot: repoDir, worktrees }).catch(() => {});
    }
    await fsp.rm(repoDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("staged DAG merges cleanly with zero false main-advanced conflicts when main advances on an unrelated file", async () => {
  const { repoDir, dataDir } = await initTempGitRepo("magpie-stage-main-unrelated-");
  const stepCounts = new Map();
  let mainAdvanced = false;

  try {
    await fsp.writeFile(path.join(repoDir, "unrelated.txt"), "u0\n", "utf8");
    runGitSync(["add", "."], repoDir);
    runGitSync(["commit", "-m", "baseline"], repoDir);

    const gateway = await startScriptedGateway(async ({ workerName }) => {
      const step = (stepCounts.get(workerName) || 0) + 1;
      stepCounts.set(workerName, step);

      if (workerName === "producer") {
        if (step === 1) {
          return makeToolCallResponse([{ name: "write_file", arguments: { path: "doc.txt", content: "v1\n" } }]);
        }
        return makeToolCallResponse([{ name: "finish_task", arguments: { summary: "v1 done" } }]);
      }

      if (workerName === "editor") {
        if (step === 1) {
          if (!mainAdvanced) {
            mainAdvanced = true;
            await fsp.writeFile(path.join(repoDir, "unrelated.txt"), "u1-from-main\n", "utf8");
            runGitSync(["add", "unrelated.txt"], repoDir);
            runGitSync(["commit", "-m", "unrelated main update"], repoDir);
          }
          return makeToolCallResponse([{ name: "write_file", arguments: { path: "doc.txt", content: "v2\n" } }]);
        }
        return makeToolCallResponse([{ name: "finish_task", arguments: { summary: "v2 done" } }]);
      }

      return makeToolCallResponse([{ name: "finish_task", arguments: { summary: "Done" } }]);
    });

    try {
      const res = await startMagpieSwarm(
        {
          title: "Unrelated Main Advance",
          model: "mock/test-model",
          endpoint: "chat",
          workspaceRoot: repoDir,
          isolatedWorktree: true,
          autoMergeWorktrees: true,
          configOverrides: { baseUrl: gateway.baseUrl, stream: false, apiKey: "test-key" },
          workers: [
            { name: "producer", role: "author", allowWrite: true, task: "Create doc.txt" },
            { name: "editor", role: "author", allowWrite: true, dependsOn: ["producer"], task: "Edit doc.txt" },
          ],
        },
        { ...process.env, PLUGIN_DATA: dataDir },
      );

      assert.equal(res.snapshot.status, "completed");
      assert.equal(res.snapshot.worktreeMergeSummary?.ok, true);
      assert.deepEqual(res.snapshot.worktreeMergeSummary?.conflicts, []);
      assert.deepEqual(res.snapshot.worktreeMergeSummary?.filesApplied, ["doc.txt"]);
      assert.equal(await fsp.readFile(path.join(repoDir, "doc.txt"), "utf8"), "v2\n");
      assert.equal(await fsp.readFile(path.join(repoDir, "unrelated.txt"), "utf8"), "u1-from-main\n");
      assert.equal(runGitSync(["branch", "--list", "magpie-swarm/*"], repoDir), "");
    } finally {
      await gateway.close();
    }
  } finally {
    await fsp.rm(repoDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("stopMagpieSwarm prevents downstream staging and cleans up all worktrees and branches", async () => {
  const { repoDir, dataDir } = await initTempGitRepo("magpie-stage-stop-");
  const createCalls = [];
  let consumerActorCalls = 0;
  let resolveConsumerEnteringStaging;
  const consumerEnteringStaging = new Promise((resolve) => {
    resolveConsumerEnteringStaging = resolve;
  });
  let releaseConsumerStaging;
  const consumerStagingGate = new Promise((resolve) => {
    releaseConsumerStaging = resolve;
  });

  const stepCounts = new Map();
  const gateway = await startScriptedGateway(async ({ workerName }) => {
    const step = (stepCounts.get(workerName) || 0) + 1;
    stepCounts.set(workerName, step);

    if (workerName === "producer") {
      if (step === 1) {
        return makeToolCallResponse([
          { name: "write_file", arguments: { path: "artifact.txt", content: "staged-before-stop\n" } },
        ]);
      }
      return makeToolCallResponse([{ name: "finish_task", arguments: { summary: "Producer done" } }]);
    }

    if (workerName === "consumer") {
      consumerActorCalls++;
      return makeToolCallResponse([{ name: "finish_task", arguments: { summary: "Should never run" } }]);
    }

    return makeToolCallResponse([{ name: "finish_task", arguments: { summary: "Done" } }]);
  });

  try {
    const baseEnv = { ...process.env, PLUGIN_DATA: dataDir };
    const { swarmId } = await startMagpieSwarm(
      {
        title: "Stop During Staging",
        model: "mock/test-model",
        endpoint: "chat",
        workspaceRoot: repoDir,
        isolatedWorktree: true,
        autoMergeWorktrees: false,
        background: true,
        configOverrides: { baseUrl: gateway.baseUrl, stream: false, apiKey: "test-key" },
        workers: [
          { name: "producer", role: "author", allowWrite: true, task: "Create artifact.txt" },
          { name: "consumer", role: "verifier", allowWrite: false, dependsOn: ["producer"], task: "Read artifact.txt" },
        ],
        _createWorkerWorktree: async (args) => {
          createCalls.push({ workerName: args.workerName, upstreamCount: (args.upstreamWorktrees || []).length });
          if (args.workerName === "consumer") {
            resolveConsumerEnteringStaging();
            await consumerStagingGate;
          }
          return createWorkerWorktree(args);
        },
      },
      baseEnv,
    );

    await consumerEnteringStaging;

    // Trigger stop while consumer is about to stage upstream changes, then release the gate
    const stopPromise = stopMagpieSwarm(swarmId, baseEnv, { cleanupWorktrees: true });
    releaseConsumerStaging();
    const stopped = await stopPromise;

    assert.equal(stopped.status, "stopped");
    assert.equal(stopped.worktreesCleanedUp, true);
    assert.deepEqual(stopped.worktreeCleanupErrors, []);
    assert.equal(consumerActorCalls, 0, "Stopped downstream worker must never start its actor");

    const consumerSnap = stopped.workers.find((w) => w.name === "consumer");
    assert.equal(consumerSnap?.status, "stopped");
    assert.equal(consumerSnap?.worktreePath, null, "Aborted staging must not leave consumer worktreePath");

    // Zero worktrees and zero magpie-swarm/* branches remain on disk
    assert.equal(fs.existsSync(path.join(dataDir, "worktrees", swarmId)), false);
    assert.equal(runGitSync(["branch", "--list", "magpie-swarm/*"], repoDir), "");
    assert.equal(
      createCalls.some((c) => c.workerName === "consumer" && c.upstreamCount === 1),
      true,
    );
  } finally {
    releaseConsumerStaging();
    await gateway.close();
    await fsp.rm(repoDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

function buildNodeVerifyCommand(script, platform = process.platform, execPath = process.execPath) {
  if (platform === "win32") {
    const psQuote = (value) => `'${String(value).replace(/'/g, "''")}'`;
    return `& ${psQuote(execPath)} -e ${psQuote(script)}`;
  }
  const shQuote = (value) => `'${String(value).replace(/'/g, "'\\''")}'`;
  return `${shQuote(execPath)} -e ${shQuote(script)}`;
}

async function waitForSwarmStatus(swarmId, env, targetStatuses, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  const targets = new Set(targetStatuses);
  while (Date.now() < deadline) {
    const snap = await getMagpieSwarmSnapshot(swarmId, env);
    if (snap && targets.has(snap.status)) {
      return snap;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for swarm ${swarmId} to reach ${Array.from(targets).join("/")}`);
}

test("failed upstream verifyCommand blocks downstream and merge, then explicit retry stages fresh upstream snapshot into downstream", async () => {
  const { repoDir, dataDir } = await initTempGitRepo("magpie-stage-verify-retry-");
  const stepCounts = new Map();
  let allowProducerFix = false;
  let producerRetrySteps = 0;
  let consumerActorCalls = 0;
  let consumerReadContent = null;
  let consumerSawWriteAfterRetry = false;

  const gateway = await startScriptedGateway(async ({ workerName, messages }) => {
    const step = (stepCounts.get(workerName) || 0) + 1;
    stepCounts.set(workerName, step);

    if (workerName === "producer") {
      if (!allowProducerFix) {
        // Attempt 1: write broken artifact and conclude via text so post-turn verification fails
        if (step === 1) {
          return makeToolCallResponse([
            { name: "write_file", arguments: { path: "artifact.txt", content: "BROKEN_V1\n" } },
          ]);
        }
        return {
          id: "chatcmpl-producer-fail",
          object: "chat.completion",
          model: "mock/test-model",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "Wrote initial artifact." },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        };
      }
      // Attempt 2 (after explicit retryFailedWorkers): fix artifact.txt and call finish_task
      producerRetrySteps++;
      if (producerRetrySteps === 1) {
        return makeToolCallResponse([
          { name: "write_file", arguments: { path: "artifact.txt", content: "VERIFIED_V2\n" } },
        ]);
      }
      return makeToolCallResponse([
        { name: "finish_task", arguments: { summary: "Fixed artifact.txt and passed verification." } },
      ]);
    }

    if (workerName === "consumer") {
      consumerActorCalls++;
      if (step === 1) {
        return makeToolCallResponse([{ name: "read_file", arguments: { path: "artifact.txt" } }]);
      }
      const lastToolMsg = [...messages].reverse().find((m) => m.role === "tool");
      if (step === 2) {
        consumerReadContent = String(lastToolMsg?.content || "");
        consumerSawWriteAfterRetry = consumerReadContent.includes("VERIFIED_V2");
        return makeToolCallResponse([
          {
            name: "write_file",
            arguments: {
              path: "consumer-report.txt",
              content: consumerSawWriteAfterRetry ? "verified:VERIFIED_V2\n" : "unexpected\n",
            },
          },
        ]);
      }
      return makeToolCallResponse([
        { name: "finish_task", arguments: { summary: "Verified downstream read from fresh upstream snapshot." } },
      ]);
    }

    return makeToolCallResponse([{ name: "finish_task", arguments: { summary: "Done" } }]);
  });

  try {
    const baseEnv = { ...process.env, PLUGIN_DATA: dataDir };
    const verifyCommand = buildNodeVerifyCommand(
      "const fs = require('node:fs'); const v = fs.existsSync('artifact.txt') ? fs.readFileSync('artifact.txt', 'utf8').trim() : ''; process.exit(v === 'VERIFIED_V2' ? 0 : 1);",
    );

    const { swarmId, snapshot: failedSnap } = await startMagpieSwarm(
      {
        title: "Verify Failure Gate + Retry + Fresh Upstream Snapshot",
        model: "mock/test-model",
        endpoint: "chat",
        workspaceRoot: repoDir,
        isolatedWorktree: true,
        autoMergeWorktrees: true,
        configOverrides: { baseUrl: gateway.baseUrl, stream: false, apiKey: "test-key" },
        workers: [
          {
            name: "producer",
            role: "author",
            allowWrite: true,
            allowShell: true,
            maxSteps: 2,
            verifyCommand,
            task: "Create artifact.txt passing verification",
          },
          {
            name: "consumer",
            role: "author",
            allowWrite: true,
            dependsOn: ["producer"],
            task: "Read artifact.txt and write consumer-report.txt",
          },
        ],
      },
      baseEnv,
    );

    // 1. Upstream verification failure must fail producer, block downstream, and skip snapshot/merge
    assert.equal(failedSnap.status, "failed");
    const failedProducer = failedSnap.workers.find((w) => w.name === "producer");
    const cascadedConsumer = failedSnap.workers.find((w) => w.name === "consumer");

    assert.equal(failedProducer?.status, "failed");
    assert.match(String(failedProducer?.error || ""), /Verification failed \(exit code 1\)/);
    assert.equal(
      failedProducer?.snapshotCommit,
      failedProducer?.baseCommit,
      "Failed verification must not commit a snapshot of unverified upstream edits",
    );

    assert.equal(cascadedConsumer?.status, "failed");
    assert.match(String(cascadedConsumer?.error || ""), /Skipped because upstream dependency "producer" failed/);
    assert.equal(cascadedConsumer?.worktreePath, null, "Blocked downstream must not create a worktree");
    assert.equal(consumerActorCalls, 0, "Blocked downstream must never be unlocked or invoked");
    assert.equal(fs.existsSync(path.join(repoDir, "artifact.txt")), false, "Failed edits must not reach main repo");

    // 2. Explicit merge before retry must reject non-done producer (#30) and preserve its worktree
    const { mergeResult: preRetryMerge } = await mergeMagpieSwarmWorktrees(swarmId, baseEnv);
    assert.equal(preRetryMerge.ok, false);
    assert.deepEqual(preRetryMerge.mergedWorkers, []);
    assert.equal(
      preRetryMerge.skippedWorkers.some((w) => w.name === "producer" && w.status === "failed"),
      true,
    );
    assert.equal(fs.existsSync(path.join(repoDir, "artifact.txt")), false);
    assert.equal(fs.existsSync(failedProducer.worktreePath), true);

    // 3. Explicit retry recovers producer, creates a new snapshot, unlocks consumer with that snapshot, and merges cleanly
    allowProducerFix = true;
    await retryFailedWorkers(
      swarmId,
      { workers: ["producer"], text: "Update artifact.txt to VERIFIED_V2 so verification passes." },
      baseEnv,
    );

    const completedSnap = await waitForSwarmStatus(swarmId, baseEnv, ["completed", "failed"]);
    assert.equal(completedSnap.status, "completed");

    const doneProducer = completedSnap.workers.find((w) => w.name === "producer");
    const doneConsumer = completedSnap.workers.find((w) => w.name === "consumer");
    assert.equal(doneProducer?.status, "done");
    assert.equal(doneConsumer?.status, "done");
    assert.ok(doneProducer?.snapshotCommit);
    assert.notEqual(
      doneProducer.snapshotCommit,
      doneProducer.baseCommit,
      "Retried producer must create a new snapshot commit after passing verification",
    );
    assert.equal(
      doneConsumer?.baseCommit,
      doneProducer.snapshotCommit,
      "Downstream consumer must stage from the retried producer's new snapshotCommit",
    );
    assert.equal(doneConsumer?.mainBaseCommit, doneProducer.mainBaseCommit);
    assert.equal(consumerActorCalls > 0, true);
    assert.equal(
      consumerSawWriteAfterRetry,
      true,
      `Expected consumer to read VERIFIED_V2, got: ${consumerReadContent}`,
    );
    assert.equal(
      String(consumerReadContent || "").includes("BROKEN_V1"),
      false,
      "Downstream consumer must not see stale unverified BROKEN_V1 content",
    );

    assert.equal(completedSnap.worktreeMergeSummary?.ok, true);
    assert.deepEqual(completedSnap.worktreeMergeSummary?.conflicts, []);
    assert.deepEqual([...(completedSnap.worktreeMergeSummary?.mergedWorkers || [])].sort(), ["consumer", "producer"]);
    assert.equal(await fsp.readFile(path.join(repoDir, "artifact.txt"), "utf8"), "VERIFIED_V2\n");
    assert.equal(await fsp.readFile(path.join(repoDir, "consumer-report.txt"), "utf8"), "verified:VERIFIED_V2\n");
    assert.equal(runGitSync(["branch", "--list", "magpie-swarm/*"], repoDir), "");
  } finally {
    await gateway.close();
    await fsp.rm(repoDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("fan-in createWorkerWorktree rejects symlink-blocked and unresolved-base-commit upstreams without creating stale worktree or branch", async () => {
  const { repoDir, dataDir } = await initTempGitRepo("magpie-stage-fanin-blocked-");
  const outsideDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-stage-fanin-outside-"));
  const worktrees = [];

  try {
    const secretFile = path.join(outsideDir, "secret.txt");
    await fsp.writeFile(secretFile, "TOP_SECRET", "utf8");

    const wtA = await createWorkerWorktree({
      swarmId: "swarm-fanin-blocked",
      workerName: "upA",
      workspaceRoot: repoDir,
      dataDir,
    });
    worktrees.push(wtA);
    await fsp.writeFile(path.join(wtA.worktreePath, "a.txt"), "from-a\n", "utf8");

    const wtB = await createWorkerWorktree({
      swarmId: "swarm-fanin-blocked",
      workerName: "upB",
      workspaceRoot: repoDir,
      dataDir,
    });
    worktrees.push(wtB);
    await fsp.writeFile(path.join(wtB.worktreePath, "b.txt"), "from-b\n", "utf8");
    await fsp.symlink(secretFile, path.join(wtB.worktreePath, "evil_link.txt"));

    // 1. Fan-in with symlink-blocked upstream must fail before creating worktree or branch
    await assert.rejects(
      () =>
        createWorkerWorktree({
          swarmId: "swarm-fanin-blocked",
          workerName: "fanin-symlink",
          workspaceRoot: repoDir,
          dataDir,
          upstreamWorktrees: [
            {
              name: "upA",
              worktreePath: wtA.worktreePath,
              baseCommit: wtA.baseCommit,
              dependsOn: [],
            },
            {
              name: "upB",
              worktreePath: wtB.worktreePath,
              baseCommit: wtB.baseCommit,
              dependsOn: [],
            },
          ],
        }),
      (err) => {
        assert.equal(err?.code, "WORKTREE_STAGING_CONFLICT");
        assert.deepEqual(err?.conflicts, [
          {
            file: "evil_link.txt",
            reason: "symlink-blocked",
            workers: ["upB"],
          },
        ]);
        return true;
      },
    );

    const symlinkWorktreeDir = path.join(dataDir, "worktrees", "swarm-fanin-blocked", "fanin-symlink");
    assert.equal(fs.existsSync(symlinkWorktreeDir), false, "Failed fan-in must not leave a stale worktree directory");
    assert.equal(
      runGitSync(["branch", "--list", "magpie-swarm/swarm-fanin-blocked/fanin-symlink"], repoDir),
      "",
      "Failed fan-in must not leave a stale git branch",
    );

    // 2. Remove symlink and verify unresolved-base-commit upstream is also rejected cleanly
    await fsp.rm(path.join(wtB.worktreePath, "evil_link.txt"), { force: true });

    await assert.rejects(
      () =>
        createWorkerWorktree({
          swarmId: "swarm-fanin-blocked",
          workerName: "fanin-bad-base",
          workspaceRoot: repoDir,
          dataDir,
          upstreamWorktrees: [
            {
              name: "upA",
              worktreePath: wtA.worktreePath,
              baseCommit: wtA.baseCommit,
              dependsOn: [],
            },
            {
              name: "upB",
              worktreePath: wtB.worktreePath,
              baseCommit: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
              dependsOn: [],
            },
          ],
        }),
      (err) => {
        assert.equal(err?.code, "WORKTREE_STAGING_CONFLICT");
        assert.deepEqual(err?.conflicts, [
          {
            file: "*",
            reason: "unresolved-base-commit",
            workers: ["upB"],
          },
        ]);
        return true;
      },
    );

    const badBaseWorktreeDir = path.join(dataDir, "worktrees", "swarm-fanin-blocked", "fanin-bad-base");
    assert.equal(fs.existsSync(badBaseWorktreeDir), false, "Failed fan-in must not leave a stale worktree directory");
    assert.equal(
      runGitSync(["branch", "--list", "magpie-swarm/swarm-fanin-blocked/fanin-bad-base"], repoDir),
      "",
      "Failed fan-in must not leave a stale git branch",
    );

    const clean = await cleanupSwarmWorktrees({ workspaceRoot: repoDir, worktrees });
    assert.deepEqual(clean.errors, []);
    assert.equal(runGitSync(["branch", "--list", "magpie-swarm/*"], repoDir), "");
  } finally {
    await fsp.rm(repoDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(outsideDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("startMagpieSwarm fails worker with structured stagingConflicts when snapshot detects blocked symlink", async () => {
  const { repoDir, dataDir } = await initTempGitRepo("magpie-stage-snapshot-blocked-");
  const outsideDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-stage-snapshot-outside-"));
  const stepCounts = new Map();
  let consumerCalls = 0;

  const secretFile = path.join(outsideDir, "secret.txt");
  await fsp.writeFile(secretFile, "TOP_SECRET", "utf8");

  const gateway = await startScriptedGateway(async ({ workerName }) => {
    const step = (stepCounts.get(workerName) || 0) + 1;
    stepCounts.set(workerName, step);

    if (workerName === "producer") {
      if (step === 1) {
        return makeToolCallResponse([{ name: "write_file", arguments: { path: "legit.txt", content: "safe\n" } }]);
      }
      // Plant a blocked symlink in the isolated producer worktree right before finish_task triggers snapshotting
      const worktreesBase = path.join(dataDir, "worktrees");
      const swarmDirs = await fsp.readdir(worktreesBase);
      for (const sDir of swarmDirs) {
        const producerWt = path.join(worktreesBase, sDir, "producer");
        if (fs.existsSync(producerWt)) {
          await fsp.symlink(secretFile, path.join(producerWt, "evil_link.txt"));
          break;
        }
      }
      return makeToolCallResponse([{ name: "finish_task", arguments: { summary: "Producer done" } }]);
    }

    if (workerName === "consumer") {
      consumerCalls++;
      return makeToolCallResponse([{ name: "finish_task", arguments: { summary: "Consumer done" } }]);
    }

    return makeToolCallResponse([{ name: "finish_task", arguments: { summary: "Done" } }]);
  });

  try {
    const baseEnv = { ...process.env, PLUGIN_DATA: dataDir };

    const { snapshot: snap } = await startMagpieSwarm(
      {
        title: "Reject blocked snapshot changes",
        model: "mock/test-model",
        endpoint: "chat",
        workspaceRoot: repoDir,
        isolatedWorktree: true,
        autoMergeWorktrees: true,
        configOverrides: { baseUrl: gateway.baseUrl, stream: false, apiKey: "test-key" },
        workers: [
          {
            name: "producer",
            role: "author",
            allowWrite: true,
            task: "Write legit.txt and finish",
          },
          {
            name: "consumer",
            role: "author",
            allowWrite: true,
            dependsOn: ["producer"],
            task: "Consume producer output",
          },
        ],
      },
      baseEnv,
    );

    assert.equal(snap.status, "failed");
    const producer = snap.workers.find((w) => w.name === "producer");
    const consumer = snap.workers.find((w) => w.name === "consumer");

    assert.equal(producer?.status, "failed");
    assert.match(String(producer?.error || ""), /evil_link\.txt.*symlink-blocked/);
    assert.deepEqual(producer?.stagingConflicts, [
      {
        file: "evil_link.txt",
        reason: "symlink-blocked",
        workers: ["producer"],
      },
    ]);
    assert.equal(
      producer?.snapshotCommit,
      producer?.baseCommit,
      "Blocked snapshot must not advance worker.snapshotCommit",
    );

    assert.equal(consumer?.status, "failed");
    assert.match(String(consumer?.error || ""), /Skipped because upstream dependency "producer" failed/);
    assert.equal(consumerCalls, 0, "Downstream consumer must not run when upstream snapshot is blocked");
    assert.equal(fs.existsSync(path.join(repoDir, "legit.txt")), false, "Blocked worker edits must not merge to main");
    assert.equal(fs.existsSync(path.join(repoDir, "evil_link.txt")), false);

    if (producer?.worktreePath) {
      const clean = await cleanupSwarmWorktrees({
        workspaceRoot: repoDir,
        worktrees: [{ worktreePath: producer.worktreePath, branch: producer.branch }],
      });
      assert.deepEqual(clean.errors, []);
    }
    assert.equal(runGitSync(["branch", "--list", "magpie-swarm/*"], repoDir), "");
  } finally {
    await gateway.close();
    await fsp.rm(repoDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(outsideDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("mergeSwarmWorktrees handles single-level and nested directory-to-file replacements without EISDIR", async () => {
  const { repoDir, dataDir } = await initTempGitRepo("magpie-dir-to-file-merge-");
  const worktrees = [];

  try {
    await fsp.mkdir(path.join(repoDir, "foo"), { recursive: true });
    await fsp.writeFile(path.join(repoDir, "foo", "bar.txt"), "tracked-single\n", "utf8");
    await fsp.mkdir(path.join(repoDir, "nested", "sub", "deep"), { recursive: true });
    await fsp.writeFile(path.join(repoDir, "nested", "sub", "deep", "leaf.txt"), "tracked-deep\n", "utf8");
    await fsp.writeFile(path.join(repoDir, "nested", "sibling.txt"), "tracked-sibling\n", "utf8");
    runGitSync(["add", "."], repoDir);
    runGitSync(["commit", "-m", "add tracked directories"], repoDir);

    const wt = await createWorkerWorktree({
      swarmId: "swarm-dir-to-file",
      workerName: "replacer",
      workspaceRoot: repoDir,
      dataDir,
    });
    worktrees.push(wt);

    // Replace both single-level `foo/` and nested `nested/` directories with regular files
    await fsp.rm(path.join(wt.worktreePath, "foo"), { recursive: true, force: true });
    await fsp.writeFile(path.join(wt.worktreePath, "foo"), "replaced-single-file\n", "utf8");
    await fsp.rm(path.join(wt.worktreePath, "nested"), { recursive: true, force: true });
    await fsp.writeFile(path.join(wt.worktreePath, "nested"), "replaced-nested-file\n", "utf8");

    const mergeRes = await mergeSwarmWorktrees({
      workspaceRoot: repoDir,
      workers: [
        {
          name: "replacer",
          worktreePath: wt.worktreePath,
          branch: wt.branch,
          baseCommit: wt.baseCommit,
          mainBaseCommit: wt.mainBaseCommit,
          dependsOn: [],
        },
      ],
    });

    assert.equal(mergeRes.ok, true);
    assert.deepEqual(mergeRes.conflicts, []);
    assert.deepEqual(mergeRes.mergedWorkers, ["replacer"]);
    assert.deepEqual(mergeRes.filesApplied, [
      "foo",
      "foo/bar.txt",
      "nested",
      "nested/sibling.txt",
      "nested/sub/deep/leaf.txt",
    ]);

    assert.equal((await fsp.lstat(path.join(repoDir, "foo"))).isFile(), true);
    assert.equal(await fsp.readFile(path.join(repoDir, "foo"), "utf8"), "replaced-single-file\n");
    assert.equal((await fsp.lstat(path.join(repoDir, "nested"))).isFile(), true);
    assert.equal(await fsp.readFile(path.join(repoDir, "nested"), "utf8"), "replaced-nested-file\n");
  } finally {
    if (worktrees.length > 0) {
      await cleanupSwarmWorktrees({ workspaceRoot: repoDir, worktrees }).catch(() => {});
    }
    await fsp.rm(repoDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("fan-in createWorkerWorktree stages single-level and nested directory-to-file replacements cleanly", async () => {
  const { repoDir, dataDir } = await initTempGitRepo("magpie-dir-to-file-fanin-");
  const worktrees = [];

  try {
    await fsp.mkdir(path.join(repoDir, "foo"), { recursive: true });
    await fsp.writeFile(path.join(repoDir, "foo", "bar.txt"), "single-v0\n", "utf8");
    await fsp.mkdir(path.join(repoDir, "nested", "a", "b"), { recursive: true });
    await fsp.writeFile(path.join(repoDir, "nested", "a", "b", "leaf.txt"), "nested-v0\n", "utf8");
    runGitSync(["add", "."], repoDir);
    runGitSync(["commit", "-m", "baseline dirs"], repoDir);

    const wtLeft = await createWorkerWorktree({
      swarmId: "swarm-fanin-d2f",
      workerName: "left",
      workspaceRoot: repoDir,
      dataDir,
    });
    worktrees.push(wtLeft);

    const wtRight = await createWorkerWorktree({
      swarmId: "swarm-fanin-d2f",
      workerName: "right",
      workspaceRoot: repoDir,
      dataDir,
    });
    worktrees.push(wtRight);

    // Left replaces `foo/` and `nested/` directories with regular files; right writes an independent file
    await fsp.rm(path.join(wtLeft.worktreePath, "foo"), { recursive: true, force: true });
    await fsp.writeFile(path.join(wtLeft.worktreePath, "foo"), "foo-file-from-left\n", "utf8");
    await fsp.rm(path.join(wtLeft.worktreePath, "nested"), { recursive: true, force: true });
    await fsp.writeFile(path.join(wtLeft.worktreePath, "nested"), "nested-file-from-left\n", "utf8");
    await fsp.writeFile(path.join(wtRight.worktreePath, "right.txt"), "from-right\n", "utf8");

    const snapLeft = await snapshotWorkerWorktree({
      worktreePath: wtLeft.worktreePath,
      baseCommit: wtLeft.baseCommit,
      workerName: "left",
    });
    const snapRight = await snapshotWorkerWorktree({
      worktreePath: wtRight.worktreePath,
      baseCommit: wtRight.baseCommit,
      workerName: "right",
    });

    const wtFanIn = await createWorkerWorktree({
      swarmId: "swarm-fanin-d2f",
      workerName: "integrator",
      workspaceRoot: repoDir,
      dataDir,
      upstreamWorktrees: [
        {
          name: "left",
          worktreePath: wtLeft.worktreePath,
          baseCommit: wtLeft.baseCommit,
          mainBaseCommit: wtLeft.mainBaseCommit,
          snapshotCommit: snapLeft.snapshotCommit,
          dependsOn: [],
        },
        {
          name: "right",
          worktreePath: wtRight.worktreePath,
          baseCommit: wtRight.baseCommit,
          mainBaseCommit: wtRight.mainBaseCommit,
          snapshotCommit: snapRight.snapshotCommit,
          dependsOn: [],
        },
      ],
    });
    worktrees.push(wtFanIn);

    // Fan-in worktree must have committed both directory-to-file replacements cleanly
    assert.equal((await fsp.lstat(path.join(wtFanIn.worktreePath, "foo"))).isFile(), true);
    assert.equal(await fsp.readFile(path.join(wtFanIn.worktreePath, "foo"), "utf8"), "foo-file-from-left\n");
    assert.equal((await fsp.lstat(path.join(wtFanIn.worktreePath, "nested"))).isFile(), true);
    assert.equal(await fsp.readFile(path.join(wtFanIn.worktreePath, "nested"), "utf8"), "nested-file-from-left\n");
    assert.equal(await fsp.readFile(path.join(wtFanIn.worktreePath, "right.txt"), "utf8"), "from-right\n");
    assert.equal(runGitSync(["status", "--porcelain"], wtFanIn.worktreePath), "");

    // Downstream integrator edits `foo` and merges everything cleanly into main repo
    await fsp.writeFile(path.join(wtFanIn.worktreePath, "foo"), "foo-refined-by-integrator\n", "utf8");
    const mergeRes = await mergeSwarmWorktrees({
      workspaceRoot: repoDir,
      workers: [
        {
          name: "left",
          worktreePath: wtLeft.worktreePath,
          branch: wtLeft.branch,
          baseCommit: wtLeft.baseCommit,
          mainBaseCommit: wtLeft.mainBaseCommit,
          dependsOn: [],
        },
        {
          name: "right",
          worktreePath: wtRight.worktreePath,
          branch: wtRight.branch,
          baseCommit: wtRight.baseCommit,
          mainBaseCommit: wtRight.mainBaseCommit,
          dependsOn: [],
        },
        {
          name: "integrator",
          worktreePath: wtFanIn.worktreePath,
          branch: wtFanIn.branch,
          baseCommit: wtFanIn.baseCommit,
          mainBaseCommit: wtFanIn.mainBaseCommit,
          dependsOn: ["left", "right"],
        },
      ],
    });

    assert.equal(mergeRes.ok, true);
    assert.deepEqual(mergeRes.conflicts, []);
    assert.equal((await fsp.lstat(path.join(repoDir, "foo"))).isFile(), true);
    assert.equal(await fsp.readFile(path.join(repoDir, "foo"), "utf8"), "foo-refined-by-integrator\n");
    assert.equal((await fsp.lstat(path.join(repoDir, "nested"))).isFile(), true);
    assert.equal(await fsp.readFile(path.join(repoDir, "nested"), "utf8"), "nested-file-from-left\n");
    assert.equal(await fsp.readFile(path.join(repoDir, "right.txt"), "utf8"), "from-right\n");
  } finally {
    if (worktrees.length > 0) {
      await cleanupSwarmWorktrees({ workspaceRoot: repoDir, worktrees }).catch(() => {});
    }
    await fsp.rm(repoDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("mergeSwarmWorktrees preserves untracked files and rolls back replaced directories on mid-merge failure", async () => {
  const { repoDir, dataDir } = await initTempGitRepo("magpie-dir-to-file-rollback-");
  const worktrees = [];
  const prevUmask = process.platform !== "win32" ? process.umask(0o022) : null;

  try {
    await fsp.mkdir(path.join(repoDir, "foo"), { recursive: true });
    await fsp.writeFile(path.join(repoDir, "foo", "bar.txt"), "original-bar\n", "utf8");
    runGitSync(["add", "."], repoDir);
    runGitSync(["commit", "-m", "baseline foo/bar.txt"], repoDir);

    const wt = await createWorkerWorktree({
      swarmId: "swarm-d2f-rollback",
      workerName: "worker",
      workspaceRoot: repoDir,
      dataDir,
    });
    worktrees.push(wt);

    // Worker replaces `foo/` with regular file `foo`, creates regular file `empty-dir`, and creates regular file `zzz`
    await fsp.rm(path.join(wt.worktreePath, "foo"), { recursive: true, force: true });
    await fsp.writeFile(path.join(wt.worktreePath, "foo"), "new-file-foo\n", "utf8");
    await fsp.writeFile(path.join(wt.worktreePath, "empty-dir"), "new-file-empty-dir\n", "utf8");
    await fsp.writeFile(path.join(wt.worktreePath, "zzz"), "new-file-zzz\n", "utf8");

    // In main repo: pre-existing empty directory tree at `empty-dir/`, plus non-empty directory `zzz/` with untracked file
    await fsp.mkdir(path.join(repoDir, "empty-dir", "nested-empty"), { recursive: true });
    await fsp.mkdir(path.join(repoDir, "zzz"), { recursive: true });
    await fsp.writeFile(path.join(repoDir, "zzz", "keep-untracked.txt"), "do-not-delete\n", "utf8");

    if (process.platform !== "win32") {
      await fsp.chmod(path.join(repoDir, "foo"), 0o700);
      await fsp.chmod(path.join(repoDir, "empty-dir"), 0o700);
      await fsp.chmod(path.join(repoDir, "empty-dir", "nested-empty"), 0o750);
    }

    await assert.rejects(
      () =>
        mergeSwarmWorktrees({
          workspaceRoot: repoDir,
          workers: [
            {
              name: "worker",
              worktreePath: wt.worktreePath,
              branch: wt.branch,
              baseCommit: wt.baseCommit,
              mainBaseCommit: wt.mainBaseCommit,
              dependsOn: [],
            },
          ],
        }),
      (err) => err && err.code === "ENOTEMPTY" && !err.rollbackFailures,
    );

    // Untracked file in `zzz/` must be preserved untouched
    assert.equal((await fsp.lstat(path.join(repoDir, "zzz"))).isDirectory(), true);
    assert.equal(await fsp.readFile(path.join(repoDir, "zzz", "keep-untracked.txt"), "utf8"), "do-not-delete\n");

    // Replaced `foo/` directory and deleted `foo/bar.txt` must be fully restored with original directory mode
    const fooStat = await fsp.lstat(path.join(repoDir, "foo"));
    assert.equal(fooStat.isDirectory(), true);
    assert.equal(await fsp.readFile(path.join(repoDir, "foo", "bar.txt"), "utf8"), "original-bar\n");

    // Replaced pre-existing empty directory tree at `empty-dir/` must be restored with original modes
    const emptyDirStat = await fsp.lstat(path.join(repoDir, "empty-dir"));
    const nestedEmptyStat = await fsp.lstat(path.join(repoDir, "empty-dir", "nested-empty"));
    assert.equal(emptyDirStat.isDirectory(), true);
    assert.equal(nestedEmptyStat.isDirectory(), true);

    if (process.platform !== "win32") {
      assert.equal(fooStat.mode & 0o777, 0o700);
      assert.equal(emptyDirStat.mode & 0o777, 0o700);
      assert.equal(nestedEmptyStat.mode & 0o777, 0o750);
    }
  } finally {
    if (prevUmask !== null) {
      process.umask(prevUmask);
    }
    if (worktrees.length > 0) {
      await cleanupSwarmWorktrees({ workspaceRoot: repoDir, worktrees }).catch(() => {});
    }
    await fsp.rm(repoDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("mergeSwarmWorktrees restores nested directory modes on rollback when empty-dir removal fails partway through", async () => {
  const { repoDir, dataDir } = await initTempGitRepo("magpie-dir-partial-rmdir-rollback-");
  const worktrees = [];
  const originalRmdir = fsp.rmdir;
  const prevUmask = process.platform !== "win32" ? process.umask(0o022) : null;

  try {
    await fsp.mkdir(path.join(repoDir, "deep", "mid"), { recursive: true });
    await fsp.writeFile(path.join(repoDir, "deep", "mid", "leaf.txt"), "original-leaf\n", "utf8");
    runGitSync(["add", "."], repoDir);
    runGitSync(["commit", "-m", "baseline deep/mid/leaf.txt"], repoDir);

    const wt = await createWorkerWorktree({
      swarmId: "swarm-partial-rmdir",
      workerName: "worker",
      workspaceRoot: repoDir,
      dataDir,
    });
    worktrees.push(wt);

    // Worker deletes `deep/mid/leaf.txt` and replaces both `deep/` and `empty-tree/` with regular files
    await fsp.rm(path.join(wt.worktreePath, "deep"), { recursive: true, force: true });
    await fsp.writeFile(path.join(wt.worktreePath, "deep"), "file-replacing-deep\n", "utf8");
    await fsp.writeFile(path.join(wt.worktreePath, "empty-tree"), "file-replacing-empty-tree\n", "utf8");

    // Pre-existing nested empty directory tree at `empty-tree/`
    await fsp.mkdir(path.join(repoDir, "empty-tree", "a", "inner"), { recursive: true });
    await fsp.mkdir(path.join(repoDir, "empty-tree", "b"), { recursive: true });

    if (process.platform !== "win32") {
      await fsp.chmod(path.join(repoDir, "deep", "mid"), 0o710);
      await fsp.chmod(path.join(repoDir, "deep"), 0o700);
      await fsp.chmod(path.join(repoDir, "empty-tree", "a", "inner"), 0o750);
      await fsp.chmod(path.join(repoDir, "empty-tree", "a"), 0o710);
      await fsp.chmod(path.join(repoDir, "empty-tree", "b"), 0o700);
      await fsp.chmod(path.join(repoDir, "empty-tree"), 0o700);
    }

    // Let the first rmdir inside `empty-tree/` succeed, then fail the second rmdir inside `empty-tree/`
    const emptyTreeRoot = path.resolve(path.join(repoDir, "empty-tree"));
    let emptyTreeRmdirCount = 0;
    fsp.rmdir = async (target, ...rest) => {
      const resolved = path.resolve(String(target));
      if (resolved === emptyTreeRoot || resolved.startsWith(`${emptyTreeRoot}${path.sep}`)) {
        emptyTreeRmdirCount += 1;
        if (emptyTreeRmdirCount === 2) {
          const err = new Error(`EACCES: simulated partway rmdir failure at ${resolved}`);
          err.code = "EACCES";
          throw err;
        }
      }
      return originalRmdir.call(fsp, target, ...rest);
    };

    await assert.rejects(
      () =>
        mergeSwarmWorktrees({
          workspaceRoot: repoDir,
          workers: [
            {
              name: "worker",
              worktreePath: wt.worktreePath,
              branch: wt.branch,
              baseCommit: wt.baseCommit,
              mainBaseCommit: wt.mainBaseCommit,
              dependsOn: [],
            },
          ],
        }),
      (err) => err && err.code === "EACCES" && !err.rollbackFailures,
    );

    assert.equal(emptyTreeRmdirCount, 2);

    // Pruned nested parent directories and deleted file must be fully restored with original modes
    const deepStat = await fsp.lstat(path.join(repoDir, "deep"));
    const midStat = await fsp.lstat(path.join(repoDir, "deep", "mid"));
    assert.equal(deepStat.isDirectory(), true);
    assert.equal(midStat.isDirectory(), true);
    assert.equal(await fsp.readFile(path.join(repoDir, "deep", "mid", "leaf.txt"), "utf8"), "original-leaf\n");

    // Partially removed nested empty directory tree must be fully restored with original modes
    const emptyTreeStat = await fsp.lstat(path.join(repoDir, "empty-tree"));
    const emptyAStat = await fsp.lstat(path.join(repoDir, "empty-tree", "a"));
    const emptyInnerStat = await fsp.lstat(path.join(repoDir, "empty-tree", "a", "inner"));
    const emptyBStat = await fsp.lstat(path.join(repoDir, "empty-tree", "b"));
    assert.equal(emptyTreeStat.isDirectory(), true);
    assert.equal(emptyAStat.isDirectory(), true);
    assert.equal(emptyInnerStat.isDirectory(), true);
    assert.equal(emptyBStat.isDirectory(), true);

    if (process.platform !== "win32") {
      assert.equal(deepStat.mode & 0o777, 0o700);
      assert.equal(midStat.mode & 0o777, 0o710);
      assert.equal(emptyTreeStat.mode & 0o777, 0o700);
      assert.equal(emptyAStat.mode & 0o777, 0o710);
      assert.equal(emptyInnerStat.mode & 0o777, 0o750);
      assert.equal(emptyBStat.mode & 0o777, 0o700);
    }
  } finally {
    fsp.rmdir = originalRmdir;
    if (prevUmask !== null) {
      process.umask(prevUmask);
    }
    if (worktrees.length > 0) {
      await cleanupSwarmWorktrees({ workspaceRoot: repoDir, worktrees }).catch(() => {});
    }
    await fsp.rm(repoDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("mergeSwarmWorktrees refuses to overwrite directory containing untracked file and restores deleted sibling", async () => {
  const { repoDir, dataDir } = await initTempGitRepo("magpie-dir-untracked-preserve-");
  const worktrees = [];

  try {
    await fsp.mkdir(path.join(repoDir, "foo"), { recursive: true });
    await fsp.writeFile(path.join(repoDir, "foo", "bar.txt"), "tracked-bar\n", "utf8");
    runGitSync(["add", "."], repoDir);
    runGitSync(["commit", "-m", "baseline foo/bar.txt"], repoDir);

    const wt = await createWorkerWorktree({
      swarmId: "swarm-untracked",
      workerName: "worker",
      workspaceRoot: repoDir,
      dataDir,
    });
    worktrees.push(wt);

    // Worker deletes `foo/bar.txt` and creates regular file `foo`
    await fsp.rm(path.join(wt.worktreePath, "foo"), { recursive: true, force: true });
    await fsp.writeFile(path.join(wt.worktreePath, "foo"), "file-foo\n", "utf8");

    // User has an untracked file inside `foo/` in the main repo
    await fsp.writeFile(path.join(repoDir, "foo", "untracked.txt"), "precious-untracked\n", "utf8");

    await assert.rejects(
      () =>
        mergeSwarmWorktrees({
          workspaceRoot: repoDir,
          workers: [
            {
              name: "worker",
              worktreePath: wt.worktreePath,
              branch: wt.branch,
              baseCommit: wt.baseCommit,
              mainBaseCommit: wt.mainBaseCommit,
              dependsOn: [],
            },
          ],
        }),
      (err) => err && err.code === "ENOTEMPTY" && !err.rollbackFailures,
    );

    // Both the untracked file and the rolled-back tracked file must remain intact
    assert.equal((await fsp.lstat(path.join(repoDir, "foo"))).isDirectory(), true);
    assert.equal(await fsp.readFile(path.join(repoDir, "foo", "untracked.txt"), "utf8"), "precious-untracked\n");
    assert.equal(await fsp.readFile(path.join(repoDir, "foo", "bar.txt"), "utf8"), "tracked-bar\n");
  } finally {
    if (worktrees.length > 0) {
      await cleanupSwarmWorktrees({ workspaceRoot: repoDir, worktrees }).catch(() => {});
    }
    await fsp.rm(repoDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

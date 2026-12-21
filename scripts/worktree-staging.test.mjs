import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  cleanupSwarmWorktrees,
  createWorkerWorktree,
  mergeSwarmWorktrees,
  snapshotWorkerWorktree
} from "./worktree-manager.mjs";
import {
  _swarmPersistInternals,
  mergeMagpieSwarmWorktrees,
  startMagpieSwarm
} from "./swarm-engine.mjs";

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
              arguments: JSON.stringify(tc.arguments || {})
            }
          }))
        },
        finish_reason: "tool_calls"
      }
    ],
    usage: { prompt_tokens: 12, completion_tokens: 8 }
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
    }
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
            arguments: { path: "artifact.txt", content: "produced-by-isolated-worker\n" }
          }
        ]);
      }
      return makeToolCallResponse([
        { name: "finish_task", arguments: { summary: "Created artifact.txt" } }
      ]);
    }

    if (workerName === "consumer") {
      if (step === 1) {
        const userMsg = messages.find((m) => m.role === "user");
        consumerPrompts.push(String(userMsg?.content || ""));
        return makeToolCallResponse([
          { name: "read_file", arguments: { path: "artifact.txt" } }
        ]);
      }
      const lastTool = [...messages].reverse().find((m) => m.role === "tool");
      consumerToolResults.push(String(lastTool?.content || ""));
      return makeToolCallResponse([
        { name: "finish_task", arguments: { summary: `Read artifact: ${String(lastTool?.content || "").trim()}` } }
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
            task: "Create artifact.txt"
          },
          {
            name: "consumer",
            role: "verifier",
            allowWrite: false,
            dependsOn: ["producer"],
            task: "Read artifact.txt created by producer"
          }
        ]
      },
      { ...process.env, PLUGIN_DATA: dataDir }
    );

    assert.equal(res.snapshot.status, "completed");
    assert.equal(res.snapshot.worktreeMergeSummary?.ok, true);
    assert.deepEqual(res.snapshot.worktreeMergeSummary?.conflicts, []);
    assert.deepEqual(res.snapshot.worktreeMergeSummary?.filesApplied, ["artifact.txt"]);

    // Consumer must see artifact.txt in its prelisted file map and read it without ENOENT
    assert.equal(consumerPrompts.length, 1);
    assert.ok(
      consumerPrompts[0].includes("artifact.txt"),
      `Expected consumer prelisted workspace files to include artifact.txt, got:\n${consumerPrompts[0]}`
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
            arguments: { path: `${workerName}.txt`, content: `from-${workerName}\n` }
          }
        ]);
      }
      return makeToolCallResponse([
        { name: "finish_task", arguments: { summary: `Wrote ${workerName}.txt` } }
      ]);
    }

    if (workerName === "integrator") {
      if (step === 1) {
        return makeToolCallResponse([
          { name: "read_file", arguments: { path: "left.txt" } },
          { name: "read_file", arguments: { path: "right.txt" } }
        ]);
      }
      if (step === 2) {
        const toolMsgs = messages.filter((m) => m.role === "tool").map((m) => String(m.content || ""));
        integratorReads.push(...toolMsgs);
        return makeToolCallResponse([
          {
            name: "write_file",
            arguments: { path: "combined.txt", content: "left+right\n" }
          }
        ]);
      }
      return makeToolCallResponse([
        { name: "finish_task", arguments: { summary: "Integrated left and right" } }
      ]);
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
          { name: "integrator", dependsOn: ["left", "right"], task: "Read left.txt and right.txt and write combined.txt" }
        ]
      },
      { ...process.env, PLUGIN_DATA: dataDir }
    );

    assert.equal(res.snapshot.status, "completed");
    assert.equal(phase0Peak, 2, "Expected independent Phase 0 branches left and right to run in parallel");
    assert.ok(integratorReads.some((t) => t.includes("from-left")), "Integrator must read left.txt");
    assert.ok(integratorReads.some((t) => t.includes("from-right")), "Integrator must read right.txt");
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
            arguments: { path: "shared.txt", content: `edited-by-${workerName}\n` }
          }
        ]);
      }
      return makeToolCallResponse([
        { name: "finish_task", arguments: { summary: `Edited shared.txt as ${workerName}` } }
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
          { name: "finalizer", dependsOn: ["integrator"], task: "Finalize after integrator" }
        ]
      },
      { ...process.env, PLUGIN_DATA: dataDir }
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
      { file: "shared.txt", reason: "worker-overlap", workers: ["left", "right"] }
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
          { name: "write_file", arguments: { path: "ephemeral.txt", content: "temporary\n" } }
        ]);
      }
      return makeToolCallResponse([
        { name: "finish_task", arguments: { summary: "Generated doc.txt and ephemeral.txt" } }
      ]);
    }

    if (workerName === "refiner") {
      if (step === 1) {
        return makeToolCallResponse([
          { name: "read_file", arguments: { path: "doc.txt" } }
        ]);
      }
      if (step === 2) {
        const lastTool = [...messages].reverse().find((m) => m.role === "tool");
        refinerSawV1 = String(lastTool?.content || "").includes("v1-generated");
        return makeToolCallResponse([
          { name: "write_file", arguments: { path: "doc.txt", content: "v2-refined\n" } },
          { name: "run_command", arguments: { command: "rm -f ephemeral.txt" } }
        ]);
      }
      return makeToolCallResponse([
        { name: "finish_task", arguments: { summary: "Refined doc.txt to v2 and removed ephemeral.txt" } }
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
        isolatedWorktree: true,
        autoMergeWorktrees: true,
        configOverrides: { baseUrl: gateway.baseUrl, stream: false, apiKey: "test-key" },
        workers: [
          { name: "generator", task: "Create doc.txt v1 and ephemeral.txt" },
          { name: "refiner", dependsOn: ["generator"], task: "Edit doc.txt to v2 and delete ephemeral.txt" }
        ]
      },
      { ...process.env, PLUGIN_DATA: dataDir }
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
          { name: "write_file", arguments: { path: "staged.txt", content: "staged-content\n" } }
        ]);
      }
      return makeToolCallResponse([{ name: "finish_task", arguments: { summary: "Wrote staged.txt" } }]);
    }

    if (workerName === "consumer") {
      if (step === 1) {
        return makeToolCallResponse([
          { name: "read_file", arguments: { path: "staged.txt" } }
        ]);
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
          { name: "consumer", allowWrite: false, dependsOn: ["producer"], task: "Read staged.txt" }
        ]
      },
      baseEnv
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
      dataDir
    });
    worktrees.push(wtUp);

    await fsp.writeFile(path.join(wtUp.worktreePath, "legit.txt"), "safe-content\n", "utf8");
    await fsp.symlink(secretFile, path.join(wtUp.worktreePath, "evil_link.txt"));

    const snap = await snapshotWorkerWorktree({
      worktreePath: wtUp.worktreePath,
      baseCommit: wtUp.baseCommit,
      workerName: "upstream"
    });
    assert.deepEqual(snap.modifiedFiles, ["legit.txt"]);
    assert.ok(
      snap.blocked.some((b) => b.file === "evil_link.txt" && b.reason === "symlink-blocked"),
      "Expected snapshotWorkerWorktree to block evil_link.txt"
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
          dependsOn: []
        }
      ]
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

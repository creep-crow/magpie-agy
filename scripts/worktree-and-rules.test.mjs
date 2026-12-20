import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { performance } from "node:perf_hooks";
import {
  cleanupSwarmWorktrees,
  createWorkerWorktree,
  mergeSwarmWorktrees
} from "./worktree-manager.mjs";
import { startMagpieSwarm } from "./swarm-engine.mjs";
import { loadWorkspaceRules } from "./workspace-rules.mjs";

function runGitSync(args, cwd) {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed (exit ${res.status}): ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

async function initTempGitRepo(prefix = "magpie-wt-test-") {
  const repoDir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), `${prefix}data-`));
  runGitSync(["init"], repoDir);
  runGitSync(["config", "user.email", "test@magpie.local"], repoDir);
  runGitSync(["config", "user.name", "Magpie Test"], repoDir);
  runGitSync(["config", "core.autocrlf", "false"], repoDir);
  return { repoDir, dataDir };
}

async function startMockGateway() {
  const capturedSystems = [];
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
        try {
          const parsed = JSON.parse(body);
          const sysMsg = (parsed.messages || []).find((m) => m.role === "system");
          capturedSystems.push(String(sysMsg?.content || ""));
        } catch {
          // ignore
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: "chatcmpl-mock",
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
                      id: "call_finish_1",
                      type: "function",
                      function: {
                        name: "finish_task",
                        arguments: JSON.stringify({ summary: "Mock worker completed." })
                      }
                    }
                  ]
                },
                finish_reason: "tool_calls"
              }
            ],
            usage: { prompt_tokens: 10, completion_tokens: 5 }
          })
        );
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
    capturedSystems,
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

test("mergeSwarmWorktrees inspects 8 worktrees concurrently with bounded parallelism and deterministic output", async () => {
  const { repoDir, dataDir } = await initTempGitRepo("magpie-wt-merge8-");
  const origLstat = fsp.lstat;
  try {
    await fsp.mkdir(path.join(repoDir, "src"), { recursive: true });
    for (let i = 0; i < 8; i++) {
      await fsp.writeFile(path.join(repoDir, "src", `file-${i}.js`), `export const v = ${i};\n`, "utf8");
    }
    await fsp.writeFile(path.join(repoDir, "src", "to-delete.js"), "export const gone = true;\n", "utf8");
    runGitSync(["add", "."], repoDir);
    runGitSync(["commit", "-m", "initial"], repoDir);

    const workers = [];
    for (let i = 0; i < 8; i++) {
      const wt = await createWorkerWorktree({
        swarmId: "swarm-merge8",
        workerName: `worker-${i}`,
        workspaceRoot: repoDir,
        dataDir
      });
      await fsp.writeFile(path.join(wt.worktreePath, "src", `file-${i}.js`), `export const v = ${i + 100};\n`, "utf8");
      await fsp.writeFile(path.join(wt.worktreePath, "src", `added-${i}.js`), `export const a = ${i};\n`, "utf8");
      if (i === 0) {
        await fsp.rm(path.join(wt.worktreePath, "src", "to-delete.js"));
      }
      workers.push({
        name: `worker-${i}`,
        worktreePath: wt.worktreePath,
        branch: wt.branch,
        baseCommit: wt.baseCommit
      });
    }

    // Instrument fsp.lstat with a small delay to deterministically assert parallel execution
    // (fails immediately if mergeSwarmWorktrees reverts to sequential collection or sync lstatSync)
    let activeLstat = 0;
    let peakLstat = 0;
    let lstatCalls = 0;
    fsp.lstat = async (...args) => {
      lstatCalls++;
      activeLstat++;
      if (activeLstat > peakLstat) peakLstat = activeLstat;
      try {
        await new Promise((r) => setTimeout(r, 15));
        return await origLstat.apply(fsp, args);
      } finally {
        activeLstat--;
      }
    };

    const t0 = performance.now();
    const res = await mergeSwarmWorktrees({ workspaceRoot: repoDir, workers });
    const elapsedMs = performance.now() - t0;

    assert.equal(res.ok, true);
    assert.deepEqual(
      res.mergedWorkers,
      ["worker-0", "worker-1", "worker-2", "worker-3", "worker-4", "worker-5", "worker-6", "worker-7"]
    );
    assert.deepEqual(res.conflicts, []);
    assert.equal(res.filesApplied.length, 17); // 8 modified + 8 added + 1 deleted
    assert.ok(lstatCalls >= 16, `Expected async fsp.lstat calls for changed files, got ${lstatCalls}`);
    assert.ok(peakLstat >= 2, `Expected concurrent fsp.lstat execution (peak >= 2), got ${peakLstat}`);
    assert.ok(
      elapsedMs < lstatCalls * 15,
      `Expected parallel wall time (${elapsedMs.toFixed(1)}ms) < sequential bound (${lstatCalls * 15}ms)`
    );

    // Verify disk contents in main repo
    for (let i = 0; i < 8; i++) {
      const mod = await fsp.readFile(path.join(repoDir, "src", `file-${i}.js`), "utf8");
      assert.equal(mod, `export const v = ${i + 100};\n`);
      const added = await fsp.readFile(path.join(repoDir, "src", `added-${i}.js`), "utf8");
      assert.equal(added, `export const a = ${i};\n`);
    }
    assert.equal(fs.existsSync(path.join(repoDir, "src", "to-delete.js")), false);

    // Cleanup all 8 worktrees
    const clean = await cleanupSwarmWorktrees({ workspaceRoot: repoDir, worktrees: workers });
    assert.deepEqual(clean.errors, []);
    assert.equal(clean.removed.length, 8);
  } finally {
    fsp.lstat = origLstat;
    await fsp.rm(repoDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("mergeSwarmWorktrees preserves deterministic conflict ordering for worker-overlap and dirty-main", async () => {
  const { repoDir, dataDir } = await initTempGitRepo("magpie-wt-conflicts-");
  try {
    await fsp.writeFile(path.join(repoDir, "shared.js"), "export const s = 0;\n", "utf8");
    await fsp.writeFile(path.join(repoDir, "dirty.js"), "export const d = 0;\n", "utf8");
    await fsp.writeFile(path.join(repoDir, "clean.js"), "export const c = 0;\n", "utf8");
    runGitSync(["add", "."], repoDir);
    runGitSync(["commit", "-m", "initial"], repoDir);

    const names = ["w-c", "w-dirty", "w-a", "w-clean", "w-b"];
    const workers = [];
    for (const name of names) {
      const wt = await createWorkerWorktree({
        swarmId: "swarm-conflict",
        workerName: name,
        workspaceRoot: repoDir,
        dataDir
      });
      if (name === "w-c" || name === "w-a" || name === "w-b") {
        await fsp.writeFile(path.join(wt.worktreePath, "shared.js"), `export const s = "${name}";\n`, "utf8");
      } else if (name === "w-dirty") {
        await fsp.writeFile(path.join(wt.worktreePath, "dirty.js"), 'export const d = "worker";\n', "utf8");
      } else if (name === "w-clean") {
        await fsp.writeFile(path.join(wt.worktreePath, "clean.js"), 'export const c = "clean";\n', "utf8");
      }
      workers.push({
        name,
        worktreePath: wt.worktreePath,
        branch: wt.branch,
        baseCommit: wt.baseCommit
      });
    }

    // Dirty dirty.js in main repo before merge
    await fsp.writeFile(path.join(repoDir, "dirty.js"), 'export const d = "main-dirty";\n', "utf8");

    const res = await mergeSwarmWorktrees({ workspaceRoot: repoDir, workers });
    assert.equal(res.ok, false);
    assert.deepEqual(res.mergedWorkers, ["w-clean"]);
    assert.deepEqual(res.filesApplied, ["clean.js"]);
    assert.deepEqual(res.conflicts, [
      { file: "shared.js", reason: "worker-overlap", workers: ["w-c", "w-a", "w-b"] },
      { file: "dirty.js", reason: "dirty-main", workers: ["w-dirty"] }
    ]);

    // Verify main repo files: clean applied, conflicted untouched
    assert.equal(await fsp.readFile(path.join(repoDir, "clean.js"), "utf8"), 'export const c = "clean";\n');
    assert.equal(await fsp.readFile(path.join(repoDir, "shared.js"), "utf8"), "export const s = 0;\n");
    assert.equal(await fsp.readFile(path.join(repoDir, "dirty.js"), "utf8"), 'export const d = "main-dirty";\n');

    await cleanupSwarmWorktrees({ workspaceRoot: repoDir, worktrees: workers });
  } finally {
    await fsp.rm(repoDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("cleanupSwarmWorktrees removes 8 worktrees & branches cleanly, prunes parent dir, and handles batch branch fallback", async () => {
  const { repoDir, dataDir } = await initTempGitRepo("magpie-wt-cleanup8-");
  try {
    await fsp.writeFile(path.join(repoDir, "index.js"), "export const x = 1;\n", "utf8");
    runGitSync(["add", "."], repoDir);
    runGitSync(["commit", "-m", "initial"], repoDir);

    const swarmId = "swarm-clean8";
    const created = [];
    for (let i = 0; i < 8; i++) {
      const wt = await createWorkerWorktree({
        swarmId,
        workerName: `w-${i}`,
        workspaceRoot: repoDir,
        dataDir
      });
      created.push(wt);
    }

    // Mix explicit branch objects and bare path strings (forces rev-parse branch detection)
    const input = created.map((wt, idx) =>
      idx % 2 === 0 ? { worktreePath: wt.worktreePath, branch: wt.branch } : wt.worktreePath
    );

    const origRm = fsp.rm;
    let activeRm = 0;
    let peakRm = 0;
    fsp.rm = async (...args) => {
      activeRm++;
      if (activeRm > peakRm) peakRm = activeRm;
      try {
        await new Promise((r) => setTimeout(r, 15));
        return await origRm.apply(fsp, args);
      } finally {
        activeRm--;
      }
    };

    let res;
    try {
      res = await cleanupSwarmWorktrees({ workspaceRoot: repoDir, worktrees: input });
    } finally {
      fsp.rm = origRm;
    }

    assert.deepEqual(res.errors, []);
    assert.deepEqual(
      res.removed,
      created.map((wt) => path.resolve(wt.worktreePath))
    );
    assert.ok(peakRm >= 2, `Expected concurrent worktree cleanup (peak fsp.rm >= 2), got ${peakRm}`);

    // Parent swarm directory should be pruned
    const swarmParentDir = path.dirname(created[0].worktreePath);
    assert.equal(fs.existsSync(swarmParentDir), false, "Expected empty swarm parent dir to be removed");

    // No magpie-swarm/* branches should remain
    const remainingBranches = runGitSync(["branch", "--list", "magpie-swarm/*"], repoDir);
    assert.equal(remainingBranches, "");

    // Fallback test: batch `git branch -D` fails when one branch is already gone,
    // but the remaining valid branch must still be deleted cleanly.
    const wtA = await createWorkerWorktree({
      swarmId: "swarm-fallback",
      workerName: "a",
      workspaceRoot: repoDir,
      dataDir
    });
    const wtB = await createWorkerWorktree({
      swarmId: "swarm-fallback",
      workerName: "b",
      workspaceRoot: repoDir,
      dataDir
    });
    const fallbackRes = await cleanupSwarmWorktrees({
      workspaceRoot: repoDir,
      worktrees: [
        { worktreePath: wtA.worktreePath, branch: wtA.branch },
        { worktreePath: null, branch: "magpie-swarm/swarm-fallback/nonexistent" },
        { worktreePath: wtB.worktreePath, branch: wtB.branch }
      ]
    });
    assert.deepEqual(fallbackRes.errors, []);
    assert.equal(runGitSync(["branch", "--list", "magpie-swarm/*"], repoDir), "");
  } finally {
    await fsp.rm(repoDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("runSwarm preloads workspace rules once for shared root, zero times when disabled, and separately for customWorkspaceRoot", async () => {
  const gateway = await startMockGateway();
  const rootA = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-rules-rootA-"));
  const rootB = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-rules-rootB-"));
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-rules-data-"));
  const origReadFile = fsp.readFile;

  try {
    await fsp.mkdir(path.join(rootA, ".agents", "rules"), { recursive: true });
    await fsp.writeFile(
      path.join(rootA, "AGENTS.md"),
      "# Root A Rules\nMARKER_SWARM_ROOT_A\n",
      "utf8"
    );
    await fsp.writeFile(
      path.join(rootA, ".agents", "rules", "js-glob.md"),
      '---\ntrigger: glob\nglobs: "src/**/*.js"\ndescription: JS rule\n---\nGLOB_JS_MARKER\n',
      "utf8"
    );
    await fsp.writeFile(
      path.join(rootB, "AGENTS.md"),
      "# Root B Rules\nMARKER_CUSTOM_ROOT_B\n",
      "utf8"
    );

    const realAgentsA = fs.realpathSync(path.join(rootA, "AGENTS.md"));
    const realAgentsB = fs.realpathSync(path.join(rootB, "AGENTS.md"));

    let readsA = 0;
    let readsB = 0;
    fsp.readFile = async (filePath, ...rest) => {
      if (typeof filePath === "string") {
        try {
          const resolved = path.resolve(filePath);
          if (resolved === realAgentsA) readsA++;
          if (resolved === realAgentsB) readsB++;
        } catch {
          // ignore
        }
      }
      return origReadFile.call(fsp, filePath, ...rest);
    };

    const baseEnv = { ...process.env, PLUGIN_DATA: dataDir };
    const cfgOverrides = { baseUrl: gateway.baseUrl, stream: false, apiKey: "test-key" };

    // Case 1: 8 workers sharing rootA -> loadWorkspaceRules executes ONCE
    readsA = 0;
    readsB = 0;
    gateway.capturedSystems.length = 0;
    const snap1 = await startMagpieSwarm(
      {
        title: "Shared Root 8 Workers",
        model: "mock/test-model",
        endpoint: "chat",
        workspaceRoot: rootA,
        concurrency: 8,
        configOverrides: cfgOverrides,
        workers: Array.from({ length: 8 }, (_, i) => ({
          name: `w-${i}`,
          task: `Task ${i}`
        }))
      },
      baseEnv
    );
    assert.equal(snap1.snapshot.status, "completed");
    assert.equal(readsA, 1, `Expected AGENTS.md in rootA to be read once for 8 workers, got ${readsA}`);
    assert.equal(gateway.capturedSystems.length, 8);
    for (const sys of gateway.capturedSystems) {
      assert.ok(sys.includes("MARKER_SWARM_ROOT_A"), "Shared-root worker missing preloaded static rule");
    }

    // Case 2: All workers set inheritWorkspaceRules: false -> loadWorkspaceRules executes ZERO times
    readsA = 0;
    readsB = 0;
    gateway.capturedSystems.length = 0;
    const snap2 = await startMagpieSwarm(
      {
        title: "Rules Disabled",
        model: "mock/test-model",
        endpoint: "chat",
        workspaceRoot: rootA,
        inheritWorkspaceRules: false,
        concurrency: 4,
        configOverrides: cfgOverrides,
        workers: Array.from({ length: 4 }, (_, i) => ({
          name: `off-${i}`,
          task: `Task ${i}`
        }))
      },
      baseEnv
    );
    assert.equal(snap2.snapshot.status, "completed");
    assert.equal(readsA, 0, `Expected 0 AGENTS.md reads when inheritWorkspaceRules=false, got ${readsA}`);
    assert.equal(gateway.capturedSystems.length, 4);
    for (const sys of gateway.capturedSystems) {
      assert.equal(sys.includes("MARKER_SWARM_ROOT_A"), false);
    }

    // Case 3: Mixed workers (3 on swarm rootA + 1 on customWorkspaceRoot rootB)
    readsA = 0;
    readsB = 0;
    gateway.capturedSystems.length = 0;
    const snap3 = await startMagpieSwarm(
      {
        title: "Custom Root Isolation",
        model: "mock/test-model",
        endpoint: "chat",
        workspaceRoot: rootA,
        concurrency: 4,
        configOverrides: cfgOverrides,
        workers: [
          { name: "shared-1", task: "Task 1" },
          { name: "shared-2", task: "Task 2" },
          { name: "shared-3", task: "Task 3" },
          { name: "custom-1", workspaceRoot: rootB, task: "Task custom" }
        ]
      },
      baseEnv
    );
    assert.equal(snap3.snapshot.status, "completed");
    assert.equal(readsA, 1, `Expected rootA AGENTS.md read once, got ${readsA}`);
    assert.equal(readsB, 1, `Expected rootB AGENTS.md read once, got ${readsB}`);
    assert.equal(gateway.capturedSystems.length, 4);
    const systemsWithA = gateway.capturedSystems.filter((s) => s.includes("MARKER_SWARM_ROOT_A"));
    const systemsWithB = gateway.capturedSystems.filter((s) => s.includes("MARKER_CUSTOM_ROOT_B"));
    assert.equal(systemsWithA.length, 3, "Expected exactly 3 workers to receive rootA rules");
    assert.equal(systemsWithB.length, 1, "Expected exactly 1 worker to receive rootB rules");
    assert.equal(
      systemsWithB[0].includes("MARKER_SWARM_ROOT_A"),
      false,
      "Custom-root worker must not inherit swarm rootA preloaded rules"
    );

    // Case 4: Shared preloadedRules keeps per-actor activatedGlobRules sets isolated
    const rules = await loadWorkspaceRules(rootA);
    const set1 = new Set();
    const set2 = new Set();
    const hits1 = rules.matchGlobRules("src/app.js", set1);
    const hits2 = rules.matchGlobRules("src/app.js", set2);
    assert.equal(hits1.length, 1);
    assert.equal(hits2.length, 1);
    assert.equal(rules.matchGlobRules("src/app.js", set1).length, 0);
  } finally {
    fsp.readFile = origReadFile;
    await gateway.close();
    await fsp.rm(rootA, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(rootB, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

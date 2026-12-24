import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { MagpieMcpServer } from "./mcp-server.mjs";
import { mergeMagpieSwarmWorktrees, startMagpieSwarm } from "./swarm-engine.mjs";
import { loadWorkspaceRules } from "./workspace-rules.mjs";
import {
  cleanupSwarmWorktrees,
  createWorkerWorktree,
  getWorktreeSummary,
  mergeSwarmWorktrees,
} from "./worktree-manager.mjs";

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
                        arguments: JSON.stringify({ summary: "Mock worker completed." }),
                      },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }),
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
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function normalizePathForCompare(targetPath) {
  const abs = path.resolve(targetPath);
  let canonical = abs;
  try {
    canonical = typeof fs.realpathSync.native === "function" ? fs.realpathSync.native(abs) : fs.realpathSync(abs);
  } catch {
    canonical = abs;
  }
  return process.platform === "win32" || process.platform === "darwin" ? canonical.toLowerCase() : canonical;
}

function createConcurrencyGate(targetCount, { settleMs = 25, timeoutMs = 5000 } = {}) {
  let released = false;
  let releaseFn;
  let settleTimer = null;
  let safetyTimer = null;

  const promise = new Promise((resolve) => {
    releaseFn = () => {
      if (released) return;
      released = true;
      if (settleTimer) clearTimeout(settleTimer);
      if (safetyTimer) clearTimeout(safetyTimer);
      resolve();
    };
  });

  return {
    async arrive(activeCount) {
      if (released) return;
      if (!safetyTimer) {
        safetyTimer = setTimeout(releaseFn, timeoutMs);
      }
      if (activeCount >= targetCount && !settleTimer) {
        if (settleMs > 0) {
          settleTimer = setTimeout(releaseFn, settleMs);
        } else {
          releaseFn();
        }
      }
      await promise;
    },
    release: releaseFn,
  };
}

test("mergeSwarmWorktrees inspects 8 worktrees concurrently with bounded parallelism and deterministic output", async () => {
  const { repoDir, dataDir } = await initTempGitRepo("magpie-wt-merge8-");
  const origAccess = fsp.access;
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
    const worktreePaths = new Set();
    for (let i = 0; i < 8; i++) {
      const wt = await createWorkerWorktree({
        swarmId: "swarm-merge8",
        workerName: `worker-${i}`,
        workspaceRoot: repoDir,
        dataDir,
      });
      await fsp.writeFile(path.join(wt.worktreePath, "src", `file-${i}.js`), `export const v = ${i + 100};\n`, "utf8");
      await fsp.writeFile(path.join(wt.worktreePath, "src", `added-${i}.js`), `export const a = ${i};\n`, "utf8");
      if (i === 0) {
        await fsp.rm(path.join(wt.worktreePath, "src", "to-delete.js"));
      }
      worktreePaths.add(normalizePathForCompare(wt.worktreePath));
      workers.push({
        name: `worker-${i}`,
        worktreePath: wt.worktreePath,
        branch: wt.branch,
        baseCommit: wt.baseCommit,
      });
    }

    // Use controlled synchronization barriers instead of wall-clock budgets to verify
    // both concurrent overlap and the bounded concurrency limit (6) across platforms.
    const EXPECTED_CONCURRENCY = 6;
    const accessGate = createConcurrencyGate(EXPECTED_CONCURRENCY, { settleMs: 25, timeoutMs: 5000 });
    let activeAccess = 0;
    let peakAccess = 0;
    let accessCalls = 0;
    fsp.access = async (targetPath, ...rest) => {
      const isTracked = typeof targetPath === "string" && worktreePaths.has(normalizePathForCompare(targetPath));
      if (!isTracked) {
        return origAccess.call(fsp, targetPath, ...rest);
      }
      accessCalls++;
      activeAccess++;
      if (activeAccess > peakAccess) peakAccess = activeAccess;
      try {
        await accessGate.arrive(activeAccess);
        return await origAccess.call(fsp, targetPath, ...rest);
      } finally {
        activeAccess--;
      }
    };

    const lstatGate = createConcurrencyGate(2, { settleMs: 0, timeoutMs: 5000 });
    let activeLstat = 0;
    let peakLstat = 0;
    let lstatCalls = 0;
    fsp.lstat = async (...args) => {
      lstatCalls++;
      activeLstat++;
      if (activeLstat > peakLstat) peakLstat = activeLstat;
      try {
        await lstatGate.arrive(activeLstat);
        return await origLstat.apply(fsp, args);
      } finally {
        activeLstat--;
      }
    };

    const res = await mergeSwarmWorktrees({ workspaceRoot: repoDir, workers });

    assert.equal(res.ok, true);
    assert.deepEqual(res.mergedWorkers, [
      "worker-0",
      "worker-1",
      "worker-2",
      "worker-3",
      "worker-4",
      "worker-5",
      "worker-6",
      "worker-7",
    ]);
    assert.deepEqual(res.conflicts, []);
    assert.equal(res.filesApplied.length, 17); // 8 modified + 8 added + 1 deleted
    assert.equal(accessCalls, 8, `Expected fsp.access for all 8 worktrees, got ${accessCalls}`);
    assert.equal(
      peakAccess,
      EXPECTED_CONCURRENCY,
      `Expected bounded worktree concurrency peak of ${EXPECTED_CONCURRENCY}, got ${peakAccess}`,
    );
    assert.ok(lstatCalls >= 16, `Expected async fsp.lstat calls for changed files, got ${lstatCalls}`);
    assert.ok(peakLstat >= 2, `Expected concurrent fsp.lstat execution (peak >= 2), got ${peakLstat}`);

    // Restore hooks before cleanup
    fsp.access = origAccess;
    fsp.lstat = origLstat;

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
    fsp.access = origAccess;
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
        dataDir,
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
        baseCommit: wt.baseCommit,
      });
    }

    // Dirty dirty.js in main repo before merge
    await fsp.writeFile(path.join(repoDir, "dirty.js"), 'export const d = "main-dirty";\n', "utf8");

    const res = await mergeSwarmWorktrees({ workspaceRoot: repoDir, workers });
    assert.equal(res.ok, false);
    assert.deepEqual(res.mergedWorkers, []);
    assert.deepEqual(res.filesApplied, []);
    assert.deepEqual(res.conflicts, [
      { file: "shared.js", reason: "worker-overlap", workers: ["w-c", "w-a", "w-b"] },
      { file: "dirty.js", reason: "dirty-main", workers: ["w-dirty"] },
    ]);

    // Atomic all-or-nothing: zero files written to main repo when conflicts exist
    assert.equal(await fsp.readFile(path.join(repoDir, "clean.js"), "utf8"), "export const c = 0;\n");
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
        dataDir,
      });
      created.push(wt);
    }

    // Mix explicit branch objects and bare path strings (forces rev-parse branch detection)
    const input = created.map((wt, idx) =>
      idx % 2 === 0 ? { worktreePath: wt.worktreePath, branch: wt.branch } : wt.worktreePath,
    );

    const origRm = fsp.rm;
    const EXPECTED_CONCURRENCY = 6;
    const rmGate = createConcurrencyGate(EXPECTED_CONCURRENCY, { settleMs: 25, timeoutMs: 5000 });
    const trackedWorktreePaths = new Set(created.map((wt) => normalizePathForCompare(wt.worktreePath)));
    let activeRm = 0;
    let peakRm = 0;
    fsp.rm = async (targetPath, ...rest) => {
      const isTracked = typeof targetPath === "string" && trackedWorktreePaths.has(normalizePathForCompare(targetPath));
      if (!isTracked) {
        return origRm.call(fsp, targetPath, ...rest);
      }
      activeRm++;
      if (activeRm > peakRm) peakRm = activeRm;
      try {
        await rmGate.arrive(activeRm);
        return await origRm.call(fsp, targetPath, ...rest);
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
      created.map((wt) => path.resolve(wt.worktreePath)),
    );
    assert.equal(
      peakRm,
      EXPECTED_CONCURRENCY,
      `Expected bounded cleanup concurrency peak of ${EXPECTED_CONCURRENCY}, got ${peakRm}`,
    );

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
      dataDir,
    });
    const wtB = await createWorkerWorktree({
      swarmId: "swarm-fallback",
      workerName: "b",
      workspaceRoot: repoDir,
      dataDir,
    });
    const fallbackRes = await cleanupSwarmWorktrees({
      workspaceRoot: repoDir,
      worktrees: [
        { worktreePath: wtA.worktreePath, branch: wtA.branch },
        { worktreePath: null, branch: "magpie-swarm/swarm-fallback/nonexistent" },
        { worktreePath: wtB.worktreePath, branch: wtB.branch },
      ],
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
    await fsp.writeFile(path.join(rootA, "AGENTS.md"), "# Root A Rules\nMARKER_SWARM_ROOT_A\n", "utf8");
    await fsp.writeFile(
      path.join(rootA, ".agents", "rules", "js-glob.md"),
      '---\ntrigger: glob\nglobs: "src/**/*.js"\ndescription: JS rule\n---\nGLOB_JS_MARKER\n',
      "utf8",
    );
    await fsp.writeFile(path.join(rootB, "AGENTS.md"), "# Root B Rules\nMARKER_CUSTOM_ROOT_B\n", "utf8");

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
          task: `Task ${i}`,
        })),
      },
      baseEnv,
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
          task: `Task ${i}`,
        })),
      },
      baseEnv,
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
          { name: "custom-1", workspaceRoot: rootB, task: "Task custom" },
        ],
      },
      baseEnv,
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
      "Custom-root worker must not inherit swarm rootA preloaded rules",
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

test("isolated worktree workers load committed rules from their own worktree instead of uncommitted main workspace rules", async () => {
  const gateway = await startMockGateway();
  const { repoDir, dataDir } = await initTempGitRepo("magpie-rules-wt-");
  const origReadFile = fsp.readFile;
  const worktreesToCleanup = [];

  try {
    // Commit baseline AGENTS.md in git HEAD
    await fsp.writeFile(path.join(repoDir, "AGENTS.md"), "# Committed Rules\nMARKER_COMMITTED_WORKTREE_RULE\n", "utf8");
    runGitSync(["add", "."], repoDir);
    runGitSync(["commit", "-m", "initial committed rules"], repoDir);

    // Overwrite AGENTS.md in main working tree without committing
    await fsp.writeFile(
      path.join(repoDir, "AGENTS.md"),
      "# Uncommitted Main Rules\nMARKER_UNCOMMITTED_MAIN_RULE\n",
      "utf8",
    );

    const realMainAgents = normalizePathForCompare(path.join(repoDir, "AGENTS.md"));
    const realWorktreesRoot = normalizePathForCompare(path.join(dataDir, "worktrees"));

    let readsMain = 0;
    let readsWorktree = 0;
    fsp.readFile = async (filePath, ...rest) => {
      if (typeof filePath === "string" && path.basename(filePath) === "AGENTS.md") {
        try {
          const resolved = normalizePathForCompare(filePath);
          if (resolved === realMainAgents) {
            readsMain++;
          } else if (resolved.startsWith(realWorktreesRoot + path.sep)) {
            readsWorktree++;
          }
        } catch {
          // ignore
        }
      }
      return origReadFile.call(fsp, filePath, ...rest);
    };

    const baseEnv = { ...process.env, PLUGIN_DATA: dataDir };
    const cfgOverrides = { baseUrl: gateway.baseUrl, stream: false, apiKey: "test-key" };

    // Case 1: All workers isolated -> main workspace AGENTS.md is not preloaded; each worktree reads its committed AGENTS.md
    readsMain = 0;
    readsWorktree = 0;
    gateway.capturedSystems.length = 0;
    const snapAllIso = await startMagpieSwarm(
      {
        title: "All Isolated Worktrees",
        model: "mock/test-model",
        endpoint: "chat",
        workspaceRoot: repoDir,
        allowWrite: true,
        isolatedWorktree: true,
        autoMergeWorktrees: false,
        concurrency: 2,
        configOverrides: cfgOverrides,
        workers: [
          { name: "iso-1", task: "Task 1" },
          { name: "iso-2", task: "Task 2" },
        ],
      },
      baseEnv,
    );
    for (const w of snapAllIso.snapshot.workers) {
      if (w.worktreePath) worktreesToCleanup.push(w.worktreePath);
    }

    assert.equal(snapAllIso.snapshot.status, "completed");
    assert.equal(
      readsMain,
      0,
      `Expected 0 reads of uncommitted main AGENTS.md when all workers are isolated, got ${readsMain}`,
    );
    assert.equal(
      readsWorktree,
      2,
      `Expected each isolated worktree to read its own committed AGENTS.md, got ${readsWorktree}`,
    );
    assert.equal(gateway.capturedSystems.length, 2);
    for (const sys of gateway.capturedSystems) {
      assert.ok(sys.includes("MARKER_COMMITTED_WORKTREE_RULE"), "Isolated worker missing committed worktree rule");
      assert.equal(
        sys.includes("MARKER_UNCOMMITTED_MAIN_RULE"),
        false,
        "Isolated worker must not receive uncommitted main workspace rules",
      );
    }

    // Case 2: Mixed swarm (1 shared-root worker + 1 isolated worktree worker)
    readsMain = 0;
    readsWorktree = 0;
    gateway.capturedSystems.length = 0;
    const snapMixed = await startMagpieSwarm(
      {
        title: "Mixed Main and Isolated Worktree",
        model: "mock/test-model",
        endpoint: "chat",
        workspaceRoot: repoDir,
        autoMergeWorktrees: false,
        concurrency: 2,
        configOverrides: cfgOverrides,
        workers: [
          { name: "main-worker", allowWrite: false, isolatedWorktree: false, task: "Inspect main" },
          { name: "wt-worker", allowWrite: true, isolatedWorktree: true, task: "Edit in worktree" },
        ],
      },
      baseEnv,
    );
    for (const w of snapMixed.snapshot.workers) {
      if (w.worktreePath) worktreesToCleanup.push(w.worktreePath);
    }

    assert.equal(snapMixed.snapshot.status, "completed");
    assert.equal(readsMain, 1, `Expected main AGENTS.md to be preloaded once for main-worker, got ${readsMain}`);
    assert.equal(
      readsWorktree,
      1,
      `Expected isolated worktree AGENTS.md to be read once for wt-worker, got ${readsWorktree}`,
    );
    assert.equal(gateway.capturedSystems.length, 2);

    const mainSystems = gateway.capturedSystems.filter((s) => s.includes("MARKER_UNCOMMITTED_MAIN_RULE"));
    const wtSystems = gateway.capturedSystems.filter((s) => s.includes("MARKER_COMMITTED_WORKTREE_RULE"));
    assert.equal(mainSystems.length, 1, "Expected exactly 1 worker (main-worker) to receive main workspace rules");
    assert.equal(wtSystems.length, 1, "Expected exactly 1 worker (wt-worker) to receive committed worktree rules");
    assert.equal(
      wtSystems[0].includes("MARKER_UNCOMMITTED_MAIN_RULE"),
      false,
      "Isolated worktree worker must not inherit uncommitted main workspace preloaded rules",
    );
  } finally {
    fsp.readFile = origReadFile;
    if (worktreesToCleanup.length > 0) {
      await cleanupSwarmWorktrees({ workspaceRoot: repoDir, worktrees: worktreesToCleanup }).catch(() => {});
    }
    await gateway.close();
    await fsp.rm(repoDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("mergeSwarmWorktrees rejects source and destination symlinks escaping worktree and repo roots", async () => {
  const { repoDir, dataDir } = await initTempGitRepo("magpie-wt-symlink-");
  const outsideDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-wt-outside-"));
  let wt = null;

  try {
    const outsideSecretFile = path.join(outsideDir, "secret.txt");
    const outsideTargetFile = path.join(outsideDir, "target.txt");
    await fsp.writeFile(outsideSecretFile, "CANARY_OUTSIDE_CONTENT", "utf8");
    await fsp.writeFile(outsideTargetFile, "CANARY_ORIGINAL_OUTSIDE", "utf8");

    await fsp.writeFile(path.join(repoDir, "README.md"), "baseline\n", "utf8");
    await fsp.symlink(outsideTargetFile, path.join(repoDir, "dest_link.txt"));
    runGitSync(["add", "."], repoDir);
    runGitSync(["commit", "-m", "initial with dest symlink"], repoDir);

    wt = await createWorkerWorktree({
      swarmId: "swarm-symlink-escape",
      workerName: "worker-escape",
      workspaceRoot: repoDir,
      dataDir,
    });

    // Worker adds a source symlink pointing outside the worktree and replaces committed dest_link.txt
    // with a regular file in the worktree.
    await fsp.symlink(outsideSecretFile, path.join(wt.worktreePath, "canary_copy.txt"));
    await fsp.rm(path.join(wt.worktreePath, "dest_link.txt"));
    await fsp.writeFile(path.join(wt.worktreePath, "dest_link.txt"), "CANARY_OVERWRITTEN_BY_MERGE", "utf8");

    const summary = await getWorktreeSummary(wt.worktreePath, wt.baseCommit);
    assert.equal(
      summary.modifiedFiles.includes("canary_copy.txt"),
      false,
      "getWorktreeSummary must not accept symlinked source files",
    );

    const worker = {
      name: "worker-escape",
      worktreePath: wt.worktreePath,
      branch: wt.branch,
      baseCommit: wt.baseCommit,
    };
    const mergeResult = await mergeSwarmWorktrees({ workspaceRoot: repoDir, workers: [worker] });

    assert.equal(mergeResult.ok, false);
    assert.deepEqual(mergeResult.mergedWorkers, []);
    assert.deepEqual(mergeResult.filesApplied, []);
    assert.equal(fs.existsSync(path.join(repoDir, "canary_copy.txt")), false);
    assert.equal(await fsp.readFile(outsideTargetFile, "utf8"), "CANARY_ORIGINAL_OUTSIDE");

    const conflictMap = new Map(mergeResult.conflicts.map((c) => [c.file, c]));
    assert.equal(conflictMap.get("canary_copy.txt")?.reason, "symlink-blocked");
    assert.equal(conflictMap.get("dest_link.txt")?.reason, "symlink-blocked");
  } finally {
    if (wt) {
      await cleanupSwarmWorktrees({ workspaceRoot: repoDir, worktrees: [wt] }).catch(() => {});
    }
    await fsp.rm(repoDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(outsideDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("mergeSwarmWorktrees blocks dangling symlinks and symlinked parent directories during upsert and delete", async () => {
  const { repoDir, dataDir } = await initTempGitRepo("magpie-wt-symlink-edge-");
  const outsideDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-wt-outside-edge-"));
  const worktrees = [];

  try {
    const outsideNonExistentSrc = path.join(outsideDir, "does-not-exist-src.txt");
    const outsideNonExistentDest = path.join(outsideDir, "does-not-exist-dest.txt");
    const outsideUpsertDir = path.join(outsideDir, "upsert-dir");
    const outsideDeleteDir = path.join(outsideDir, "delete-dir");
    await fsp.mkdir(outsideUpsertDir, { recursive: true });
    await fsp.mkdir(outsideDeleteDir, { recursive: true });
    await fsp.writeFile(path.join(outsideDeleteDir, "victim.txt"), "DO_NOT_DELETE", "utf8");

    // Commit baseline files, a dangling destination symlink, and a regular directory whose file will be deleted.
    await fsp.writeFile(path.join(repoDir, ".gitignore"), "linked_upsert\n", "utf8");
    await fsp.writeFile(path.join(repoDir, "safe.txt"), "v1\n", "utf8");
    await fsp.symlink(outsideNonExistentDest, path.join(repoDir, "dangling_dest.txt"));
    await fsp.mkdir(path.join(repoDir, "linked_del"), { recursive: true });
    await fsp.writeFile(path.join(repoDir, "linked_del", "victim.txt"), "repo-copy\n", "utf8");
    runGitSync(["add", "."], repoDir);
    runGitSync(["commit", "-m", "initial edge setup"], repoDir);

    const wt = await createWorkerWorktree({
      swarmId: "swarm-symlink-edge",
      workerName: "worker-edge",
      workspaceRoot: repoDir,
      dataDir,
    });
    worktrees.push(wt);

    // 1. Dangling source symlink in worktree
    await fsp.symlink(outsideNonExistentSrc, path.join(wt.worktreePath, "dangling_src.txt"));

    // 2. Replace dangling_dest.txt with a regular file in worktree
    await fsp.rm(path.join(wt.worktreePath, "dangling_dest.txt"));
    await fsp.writeFile(path.join(wt.worktreePath, "dangling_dest.txt"), "SHOULD_NOT_CREATE_OUTSIDE", "utf8");

    // 3. Upsert into a nested path whose parent in repoRoot is a symlinked directory
    await fsp.mkdir(path.join(wt.worktreePath, "linked_upsert", "nested"), { recursive: true });
    await fsp.writeFile(path.join(wt.worktreePath, "linked_upsert", "nested", "payload.txt"), "OUTSIDE_WRITE", "utf8");
    // Force-add so git tracks it despite .gitignore in worktree
    runGitSync(["add", "-f", "linked_upsert/nested/payload.txt"], wt.worktreePath);

    // 4. Delete linked_del/victim.txt in worktree
    await fsp.rm(path.join(wt.worktreePath, "linked_del", "victim.txt"));

    // 5. Legitimate regular file edit in the same worker
    await fsp.writeFile(path.join(wt.worktreePath, "safe.txt"), "v2\n", "utf8");

    // In repoRoot, place symlinked parent directories before merge:
    // - linked_upsert is gitignored so main status stays clean for upsert testing.
    // - linked_del is replaced and committed in main so main status stays clean for delete testing.
    await fsp.symlink(outsideUpsertDir, path.join(repoDir, "linked_upsert"), "dir");
    await fsp.rm(path.join(repoDir, "linked_del"), { recursive: true, force: true });
    await fsp.symlink(outsideDeleteDir, path.join(repoDir, "linked_del"), "dir");
    runGitSync(["add", "-A", "linked_del"], repoDir);
    runGitSync(["commit", "-m", "replace linked_del with symlink in main"], repoDir);

    const mergeResult = await mergeSwarmWorktrees({
      workspaceRoot: repoDir,
      workers: [
        {
          name: "worker-edge",
          worktreePath: wt.worktreePath,
          branch: wt.branch,
          baseCommit: wt.baseCommit,
        },
      ],
    });

    assert.equal(mergeResult.ok, false);
    assert.deepEqual(mergeResult.mergedWorkers, []);
    assert.deepEqual(mergeResult.filesApplied, []);
    assert.equal(await fsp.readFile(path.join(repoDir, "safe.txt"), "utf8"), "v1\n");

    // Verify no symlink escape succeeded
    assert.equal(fs.existsSync(path.join(repoDir, "dangling_src.txt")), false);
    assert.equal(fs.existsSync(outsideNonExistentDest), false);
    assert.equal(fs.existsSync(path.join(outsideUpsertDir, "nested")), false);
    assert.equal(await fsp.readFile(path.join(outsideDeleteDir, "victim.txt"), "utf8"), "DO_NOT_DELETE");

    const conflictMap = new Map(mergeResult.conflicts.map((c) => [c.file, c]));
    assert.equal(conflictMap.get("dangling_src.txt")?.reason, "symlink-blocked");
    assert.equal(conflictMap.get("dangling_dest.txt")?.reason, "symlink-blocked");
    assert.equal(conflictMap.get("linked_upsert/nested/payload.txt")?.reason, "symlink-blocked");
    assert.equal(conflictMap.get("linked_del/victim.txt")?.reason, "symlink-blocked");
  } finally {
    if (worktrees.length > 0) {
      await cleanupSwarmWorktrees({ workspaceRoot: repoDir, worktrees }).catch(() => {});
    }
    await fsp.rm(repoDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(outsideDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("mergeSwarmWorktrees detects HEAD drift (main-advanced) and aborts atomically without partial writes (Probe P3)", async () => {
  const { repoDir, dataDir } = await initTempGitRepo("magpie-wt-drift-p3-");
  const worktrees = [];
  try {
    await fsp.writeFile(path.join(repoDir, "user.txt"), "initial-user\n", "utf8");
    await fsp.writeFile(path.join(repoDir, "shared.txt"), "initial-shared\n", "utf8");
    runGitSync(["add", "."], repoDir);
    runGitSync(["commit", "-m", "initial"], repoDir);

    const wt1 = await createWorkerWorktree({
      swarmId: "swarm-p3",
      workerName: "w1",
      workspaceRoot: repoDir,
      dataDir,
    });
    const wt2 = await createWorkerWorktree({
      swarmId: "swarm-p3",
      workerName: "w2",
      workspaceRoot: repoDir,
      dataDir,
    });
    worktrees.push(wt1, wt2);

    // Worker 1 edits user.txt, shared.txt, and adds w1-only.txt
    await fsp.writeFile(path.join(wt1.worktreePath, "user.txt"), "worker1-edit\n", "utf8");
    await fsp.writeFile(path.join(wt1.worktreePath, "shared.txt"), "worker1-shared\n", "utf8");
    await fsp.writeFile(path.join(wt1.worktreePath, "w1-only.txt"), "w1-only-content\n", "utf8");

    // Worker 2 edits shared.txt and adds w2-only.txt
    await fsp.writeFile(path.join(wt2.worktreePath, "shared.txt"), "worker2-shared\n", "utf8");
    await fsp.writeFile(path.join(wt2.worktreePath, "w2-only.txt"), "w2-only-content\n", "utf8");

    // User edits and commits user.txt on main HEAD while workers are running
    await fsp.writeFile(path.join(repoDir, "user.txt"), "user-committed-edit\n", "utf8");
    runGitSync(["add", "user.txt"], repoDir);
    runGitSync(["commit", "-m", "user updates user.txt"], repoDir);

    const workers = [
      { name: "w1", worktreePath: wt1.worktreePath, branch: wt1.branch, baseCommit: wt1.baseCommit },
      { name: "w2", worktreePath: wt2.worktreePath, branch: wt2.branch, baseCommit: wt2.baseCommit },
    ];

    const res = await mergeSwarmWorktrees({ workspaceRoot: repoDir, workers });
    assert.equal(res.ok, false);
    assert.deepEqual(res.mergedWorkers, []);
    assert.deepEqual(res.filesApplied, []);
    assert.deepEqual(res.conflicts, [
      { file: "shared.txt", reason: "worker-overlap", workers: ["w1", "w2"] },
      { file: "user.txt", reason: "main-advanced", workers: ["w1"] },
    ]);

    // Committed user.txt must remain intact, and disjoint files must NOT be written
    assert.equal(await fsp.readFile(path.join(repoDir, "user.txt"), "utf8"), "user-committed-edit\n");
    assert.equal(await fsp.readFile(path.join(repoDir, "shared.txt"), "utf8"), "initial-shared\n");
    assert.equal(fs.existsSync(path.join(repoDir, "w1-only.txt")), false);
    assert.equal(fs.existsSync(path.join(repoDir, "w2-only.txt")), false);
  } finally {
    if (worktrees.length > 0) {
      await cleanupSwarmWorktrees({ workspaceRoot: repoDir, worktrees }).catch(() => {});
    }
    await fsp.rm(repoDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("mergeSwarmWorktrees rolls back all prior file writes, deletes, and created dirs on mid-apply I/O failure", async () => {
  const { repoDir, dataDir } = await initTempGitRepo("magpie-wt-rollback-");
  const worktrees = [];
  const originalCopyFile = fsp.copyFile;
  try {
    await fsp.writeFile(path.join(repoDir, "a.txt"), "original-a\n", "utf8");
    await fsp.writeFile(path.join(repoDir, "b.txt"), "original-b\n", "utf8");
    await fsp.mkdir(path.join(repoDir, "z-dir"), { recursive: true });
    await fsp.writeFile(path.join(repoDir, "z-dir", "placeholder.txt"), "keep-me\n", "utf8");
    runGitSync(["add", "."], repoDir);
    runGitSync(["commit", "-m", "initial"], repoDir);

    const wt = await createWorkerWorktree({
      swarmId: "swarm-rollback",
      workerName: "w1",
      workspaceRoot: repoDir,
      dataDir,
    });
    worktrees.push(wt);

    // Worker modifies a.txt, deletes b.txt, adds newdir/nested/c.txt, and replaces directory z-dir with a regular file.
    // Simulate a deterministic mid-apply I/O failure on z-dir after earlier operations have already been applied.
    await fsp.writeFile(path.join(wt.worktreePath, "a.txt"), "worker-modified-a\n", "utf8");
    await fsp.rm(path.join(wt.worktreePath, "b.txt"));
    await fsp.mkdir(path.join(wt.worktreePath, "newdir", "nested"), { recursive: true });
    await fsp.writeFile(path.join(wt.worktreePath, "newdir", "nested", "c.txt"), "worker-new-c\n", "utf8");
    await fsp.rm(path.join(wt.worktreePath, "z-dir"), { recursive: true, force: true });
    await fsp.writeFile(path.join(wt.worktreePath, "z-dir"), "worker-file-replacing-dir\n", "utf8");

    const targetZPath = path.join(repoDir, "z-dir");
    fsp.copyFile = async (src, dest, ...rest) => {
      if (path.resolve(String(dest)) === path.resolve(targetZPath)) {
        const err = new Error("EACCES: simulated mid-apply copy failure for z-dir");
        err.code = "EACCES";
        throw err;
      }
      return originalCopyFile.call(fsp, src, dest, ...rest);
    };

    await assert.rejects(
      () =>
        mergeSwarmWorktrees({
          workspaceRoot: repoDir,
          workers: [{ name: "w1", worktreePath: wt.worktreePath, branch: wt.branch, baseCommit: wt.baseCommit }],
        }),
      (err) => err && (err.code === "EISDIR" || err.code === "EPERM" || err.code === "EACCES"),
    );

    // All mutations prior to the I/O failure must be completely rolled back
    assert.equal(await fsp.readFile(path.join(repoDir, "a.txt"), "utf8"), "original-a\n");
    assert.equal(await fsp.readFile(path.join(repoDir, "b.txt"), "utf8"), "original-b\n");
    assert.equal(fs.existsSync(path.join(repoDir, "newdir", "nested", "c.txt")), false);
    assert.equal(fs.existsSync(path.join(repoDir, "newdir")), false);
    assert.equal(await fsp.readFile(path.join(repoDir, "z-dir", "placeholder.txt"), "utf8"), "keep-me\n");
    assert.equal(runGitSync(["status", "--porcelain"], repoDir), "");
  } finally {
    fsp.copyFile = originalCopyFile;
    if (worktrees.length > 0) {
      await cleanupSwarmWorktrees({ workspaceRoot: repoDir, worktrees }).catch(() => {});
    }
    await fsp.rm(repoDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("mergeSwarmWorktrees records unrecoverable rollback paths and preserves their backups when restore fails", async () => {
  const { repoDir, dataDir } = await initTempGitRepo("magpie-wt-rollback-fail-");
  const worktrees = [];
  const originalCopyFile = fsp.copyFile;
  let preservedBackupDir = null;
  try {
    await fsp.writeFile(path.join(repoDir, "a.txt"), "original-a\n", "utf8");
    await fsp.writeFile(path.join(repoDir, "b.txt"), "original-b\n", "utf8");
    await fsp.mkdir(path.join(repoDir, "z-dir"), { recursive: true });
    await fsp.writeFile(path.join(repoDir, "z-dir", "placeholder.txt"), "keep-me\n", "utf8");
    runGitSync(["add", "."], repoDir);
    runGitSync(["commit", "-m", "initial"], repoDir);

    const wt = await createWorkerWorktree({
      swarmId: "swarm-rollback-fail",
      workerName: "w1",
      workspaceRoot: repoDir,
      dataDir,
    });
    worktrees.push(wt);

    await fsp.writeFile(path.join(wt.worktreePath, "a.txt"), "worker-modified-a\n", "utf8");
    await fsp.writeFile(path.join(wt.worktreePath, "b.txt"), "worker-modified-b\n", "utf8");
    await fsp.rm(path.join(wt.worktreePath, "z-dir"), { recursive: true, force: true });
    await fsp.writeFile(path.join(wt.worktreePath, "z-dir"), "worker-file-replacing-dir\n", "utf8");

    const targetAPath = path.join(repoDir, "a.txt");
    const targetZPath = path.join(repoDir, "z-dir");
    fsp.copyFile = async (src, dest, ...rest) => {
      if (path.resolve(String(dest)) === path.resolve(targetZPath)) {
        const err = new Error("EACCES: simulated mid-apply copy failure for z-dir");
        err.code = "EACCES";
        throw err;
      }
      if (
        typeof src === "string" &&
        src.includes("magpie-merge-backup-") &&
        path.resolve(String(dest)) === path.resolve(targetAPath)
      ) {
        const err = new Error("EACCES: simulated rollback restore failure for a.txt");
        err.code = "EACCES";
        throw err;
      }
      return originalCopyFile.call(fsp, src, dest, ...rest);
    };

    let caughtErr = null;
    try {
      await mergeSwarmWorktrees({
        workspaceRoot: repoDir,
        workers: [{ name: "w1", worktreePath: wt.worktreePath, branch: wt.branch, baseCommit: wt.baseCommit }],
      });
    } catch (err) {
      caughtErr = err;
    }

    assert.ok(caughtErr, "Expected mergeSwarmWorktrees to throw on mid-apply I/O failure");
    assert.ok(Array.isArray(caughtErr.rollbackFailures), "Expected rollbackFailures array on thrown error");
    assert.equal(caughtErr.rollbackFailures.length, 1);
    const failure = caughtErr.rollbackFailures[0];
    assert.equal(failure.file, "a.txt");
    assert.equal(path.resolve(failure.destPath), path.resolve(targetAPath));
    assert.ok(failure.backupPath, "Expected backupPath to be recorded for failed restore");
    assert.match(failure.error, /simulated rollback restore failure/);

    // Preserved backup directory and the unrecovered backup file must remain on disk with original contents
    preservedBackupDir = caughtErr.backupDir;
    assert.ok(preservedBackupDir && fs.existsSync(preservedBackupDir), "Expected backupDir to be preserved");
    assert.equal(fs.existsSync(failure.backupPath), true);
    assert.equal(await fsp.readFile(failure.backupPath, "utf8"), "original-a\n");

    // Error message must expose the unrecovered path and preserved backup location for manual recovery
    assert.match(caughtErr.message, /a\.txt/);
    assert.ok(caughtErr.message.includes(failure.backupPath));
    assert.ok(caughtErr.message.includes(preservedBackupDir));

    // Other entries (b.txt) must still have been rolled back and their backup cleaned up
    assert.equal(await fsp.readFile(path.join(repoDir, "b.txt"), "utf8"), "original-b\n");
    const remainingBackups = await fsp.readdir(preservedBackupDir);
    assert.deepEqual(remainingBackups, [path.basename(failure.backupPath)]);
  } finally {
    fsp.copyFile = originalCopyFile;
    if (preservedBackupDir) {
      await fsp.rm(preservedBackupDir, { recursive: true, force: true }).catch(() => {});
    }
    if (worktrees.length > 0) {
      await cleanupSwarmWorktrees({ workspaceRoot: repoDir, worktrees }).catch(() => {});
    }
    await fsp.rm(repoDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("mergeMagpieSwarmWorktrees preserves all worktrees on conflict and succeeds cleanly on retry without spurious dirty-main errors", async () => {
  const gateway = await startMockGateway();
  const { repoDir, dataDir } = await initTempGitRepo("magpie-wt-retry-");
  const worktreesToCleanup = [];
  try {
    await fsp.writeFile(path.join(repoDir, "shared.txt"), "initial-shared\n", "utf8");
    await fsp.writeFile(path.join(repoDir, "user.txt"), "initial-user\n", "utf8");
    runGitSync(["add", "."], repoDir);
    runGitSync(["commit", "-m", "initial"], repoDir);

    const baseEnv = { ...process.env, PLUGIN_DATA: dataDir };
    const cfgOverrides = { baseUrl: gateway.baseUrl, stream: false, apiKey: "test-key" };

    const started = await startMagpieSwarm(
      {
        title: "Retry Merge Idempotency",
        model: "mock/test-model",
        endpoint: "chat",
        workspaceRoot: repoDir,
        allowWrite: true,
        isolatedWorktree: true,
        autoMergeWorktrees: false,
        concurrency: 3,
        configOverrides: cfgOverrides,
        workers: [
          { name: "w1", task: "Edit shared and user" },
          { name: "w2", task: "Edit shared and w2-only" },
          { name: "w3", task: "Edit w3-clean" },
        ],
      },
      baseEnv,
    );

    const byName = new Map(started.snapshot.workers.map((w) => [w.name, w]));
    const w1 = byName.get("w1");
    const w2 = byName.get("w2");
    const w3 = byName.get("w3");
    worktreesToCleanup.push(w1.worktreePath, w2.worktreePath, w3.worktreePath);

    // Populate edits in each worker's isolated worktree
    await fsp.writeFile(path.join(w1.worktreePath, "shared.txt"), "w1-shared\n", "utf8");
    await fsp.writeFile(path.join(w1.worktreePath, "user.txt"), "w1-user\n", "utf8");
    await fsp.writeFile(path.join(w1.worktreePath, "w1-only.txt"), "w1-only\n", "utf8");

    await fsp.writeFile(path.join(w2.worktreePath, "shared.txt"), "w2-shared\n", "utf8");
    await fsp.writeFile(path.join(w2.worktreePath, "w2-only.txt"), "w2-only\n", "utf8");

    await fsp.writeFile(path.join(w3.worktreePath, "w3-clean.txt"), "w3-clean\n", "utf8");

    // Commit a user edit to user.txt on main HEAD
    await fsp.writeFile(path.join(repoDir, "user.txt"), "user-committed\n", "utf8");
    runGitSync(["add", "user.txt"], repoDir);
    runGitSync(["commit", "-m", "user edit on HEAD"], repoDir);

    // First merge attempt: must fail atomically, write nothing, and keep ALL worktrees (including w3)
    const first = await mergeMagpieSwarmWorktrees(started.swarmId, baseEnv);
    assert.equal(first.mergeResult.ok, false);
    assert.deepEqual(first.mergeResult.mergedWorkers, []);
    assert.deepEqual(first.mergeResult.filesApplied, []);
    assert.deepEqual(first.mergeResult.conflicts, [
      { file: "shared.txt", reason: "worker-overlap", workers: ["w1", "w2"] },
      { file: "user.txt", reason: "main-advanced", workers: ["w1"] },
    ]);

    assert.equal(await fsp.readFile(path.join(repoDir, "user.txt"), "utf8"), "user-committed\n");
    assert.equal(fs.existsSync(path.join(repoDir, "w1-only.txt")), false);
    assert.equal(fs.existsSync(path.join(repoDir, "w2-only.txt")), false);
    assert.equal(fs.existsSync(path.join(repoDir, "w3-clean.txt")), false);
    assert.equal(fs.existsSync(w1.worktreePath), true, "w1 worktree must remain on disk after conflict");
    assert.equal(fs.existsSync(w2.worktreePath), true, "w2 worktree must remain on disk after conflict");
    assert.equal(fs.existsSync(w3.worktreePath), true, "w3 worktree must remain on disk after conflict");

    // Resolve conflicts: revert w2's edit to shared.txt and revert w1's edit to user.txt
    runGitSync(["checkout", "--", "shared.txt"], w2.worktreePath);
    runGitSync(["checkout", "--", "user.txt"], w1.worktreePath);

    // Retry merge: must succeed cleanly with zero dirty-main errors and clean up all worktrees
    const retry = await mergeMagpieSwarmWorktrees(started.swarmId, baseEnv);
    assert.equal(retry.mergeResult.ok, true);
    assert.deepEqual(retry.mergeResult.conflicts, []);
    assert.deepEqual(retry.mergeResult.mergedWorkers, ["w1", "w2", "w3"]);
    assert.deepEqual(retry.mergeResult.filesApplied, ["shared.txt", "w1-only.txt", "w2-only.txt", "w3-clean.txt"]);

    assert.equal(await fsp.readFile(path.join(repoDir, "user.txt"), "utf8"), "user-committed\n");
    assert.equal(await fsp.readFile(path.join(repoDir, "shared.txt"), "utf8"), "w1-shared\n");
    assert.equal(await fsp.readFile(path.join(repoDir, "w1-only.txt"), "utf8"), "w1-only\n");
    assert.equal(await fsp.readFile(path.join(repoDir, "w2-only.txt"), "utf8"), "w2-only\n");
    assert.equal(await fsp.readFile(path.join(repoDir, "w3-clean.txt"), "utf8"), "w3-clean\n");
    assert.equal(fs.existsSync(w1.worktreePath), false, "w1 worktree should be cleaned up after clean merge");
    assert.equal(fs.existsSync(w2.worktreePath), false, "w2 worktree should be cleaned up after clean merge");
    assert.equal(fs.existsSync(w3.worktreePath), false, "w3 worktree should be cleaned up after clean merge");
  } finally {
    if (worktreesToCleanup.length > 0) {
      await cleanupSwarmWorktrees({ workspaceRoot: repoDir, worktrees: worktreesToCleanup }).catch(() => {});
    }
    await gateway.close();
    await fsp.rm(repoDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

async function startScriptedMockGateway(onChatCompletion) {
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
      req.on("end", () => {
        const parsed = JSON.parse(body);
        const sysContent = String((parsed.messages || []).find((m) => m.role === "system")?.content || "");
        const workerMatch = sysContent.match(/You are worker @([^\s,.\n]+)/);
        const workerName = workerMatch ? workerMatch[1] : "unknown";
        const toolResultsCount = (parsed.messages || []).filter((m) => m.role === "tool").length;
        const outcome = onChatCompletion({ workerName, turn: toolResultsCount, parsed });
        if (outcome.status && outcome.status !== 200) {
          res.writeHead(outcome.status, { "Content-Type": "application/json" });
          res.end(JSON.stringify(outcome.body || { error: { message: "Simulated gateway error" } }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: `chatcmpl-${workerName}-${toolResultsCount}`,
            object: "chat.completion",
            model: "mock/test-model",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: outcome.toolCalls,
                },
                finish_reason: "tool_calls",
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }),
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
    close: () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections?.();
      }),
  };
}

test("mergeMagpieSwarmWorktrees refuses to merge a failed worker with partial edits and preserves its worktree", async () => {
  const { repoDir, dataDir } = await initTempGitRepo("magpie-wt-failed-merge-");
  const gateway = await startScriptedMockGateway(({ workerName, turn }) => {
    if (workerName === "crasher" && turn === 0) {
      return {
        toolCalls: [
          {
            id: "call_write_corrupt",
            type: "function",
            function: {
              name: "write_file",
              arguments: JSON.stringify({
                path: "main.txt",
                content: "corrupted-by-failed-worker\n",
              }),
            },
          },
        ],
      };
    }
    return {
      status: 500,
      body: { error: { message: "Simulated HTTP 500 crash" } },
    };
  });

  const prevPluginData = process.env.PLUGIN_DATA;
  try {
    await fsp.writeFile(path.join(repoDir, "main.txt"), "original-main\n", "utf8");
    runGitSync(["add", "."], repoDir);
    runGitSync(["commit", "-m", "initial"], repoDir);

    const env = {
      ...process.env,
      PLUGIN_DATA: dataDir,
      MAGPIE_BASE_URL: gateway.baseUrl,
      MAGPIE_API_KEY: "test-key",
    };

    const { swarmId, snapshot: finalSnap } = await startMagpieSwarm(
      {
        title: "Failed Worker Partial Edit Regression",
        workspaceRoot: repoDir,
        model: "mock/test-model",
        allowWrite: true,
        isolatedWorktree: true,
        background: false,
        workers: [{ name: "crasher", task: "Edit main.txt", isolatedWorktree: true }],
      },
      env,
    );

    const crasher = finalSnap.workers.find((w) => w.name === "crasher");
    assert.equal(crasher?.status, "failed");
    assert.ok(crasher?.worktreePath && fs.existsSync(crasher.worktreePath));
    assert.equal(
      await fsp.readFile(path.join(crasher.worktreePath, "main.txt"), "utf8"),
      "corrupted-by-failed-worker\n",
    );

    const { snapshot, mergeResult } = await mergeMagpieSwarmWorktrees(swarmId, env);
    assert.equal(mergeResult.ok, false);
    assert.deepEqual(mergeResult.mergedWorkers, []);
    assert.deepEqual(mergeResult.filesApplied, []);
    assert.deepEqual(mergeResult.conflicts, []);
    assert.equal(mergeResult.skippedWorkers.length, 1);
    assert.equal(mergeResult.skippedWorkers[0].name, "crasher");
    assert.equal(mergeResult.skippedWorkers[0].status, "failed");
    assert.match(mergeResult.reason, /crasher/i);
    assert.match(mergeResult.reason, /failed/i);

    // Main repo must remain untouched and failed worktree must remain on disk for inspection
    assert.equal(await fsp.readFile(path.join(repoDir, "main.txt"), "utf8"), "original-main\n");
    assert.equal(fs.existsSync(crasher.worktreePath), true);

    // Summary and board messages must preserve skipped worker metadata
    assert.equal(snapshot.worktreeMergeSummary?.ok, false);
    assert.equal(snapshot.worktreeMergeSummary?.skippedWorkers?.length, 1);
    assert.equal(snapshot.worktreeMergeSummary?.skippedWorkers?.[0]?.name, "crasher");
    assert.ok(
      snapshot.board.some((m) => m.from === "system" && m.text.includes("crasher") && m.text.includes("failed")),
      "Expected system board message to record skipped worker",
    );

    // Verify MCP merge formatting renders skippedWorkers and reason instead of conflict message
    process.env.PLUGIN_DATA = dataDir;
    const server = new MagpieMcpServer();
    const mcpRes = await server.handleToolCall("magpie_swarm_control", {
      action: "merge",
      swarmId,
    });
    assert.equal(mcpRes.structuredContent?.mergeResult?.ok, false);
    assert.match(mcpRes.text, /\*\*Skipped Workers \(1\)\*\*: `crasher` \(failed\)/);
    assert.match(mcpRes.text, /Reason/);
    assert.doesNotMatch(mcpRes.text, /Merge blocked by conflicts/);
  } finally {
    if (prevPluginData === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = prevPluginData;
    await gateway.close().catch(() => {});
    await fsp.rm(repoDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("mergeMagpieSwarmWorktrees merges only done workers in a mixed swarm and preserves failed worktree", async () => {
  const { repoDir, dataDir } = await initTempGitRepo("magpie-wt-mixed-merge-");
  const gateway = await startScriptedMockGateway(({ workerName, turn }) => {
    if (workerName === "good") {
      if (turn === 0) {
        return {
          toolCalls: [
            {
              id: "call_write_good",
              type: "function",
              function: {
                name: "write_file",
                arguments: JSON.stringify({
                  path: "good.txt",
                  content: "clean-work\n",
                }),
              },
            },
          ],
        };
      }
      return {
        toolCalls: [
          {
            id: "call_finish_good",
            type: "function",
            function: {
              name: "finish_task",
              arguments: JSON.stringify({ summary: "Wrote good.txt" }),
            },
          },
        ],
      };
    }

    if (workerName === "crasher" && turn === 0) {
      return {
        toolCalls: [
          {
            id: "call_write_partial",
            type: "function",
            function: {
              name: "write_file",
              arguments: JSON.stringify({
                path: "partial.txt",
                content: "partial-unmerged-work\n",
              }),
            },
          },
        ],
      };
    }

    return {
      status: 500,
      body: { error: { message: "Simulated crasher failure" } },
    };
  });

  try {
    await fsp.writeFile(path.join(repoDir, "README.md"), "# mixed\n", "utf8");
    runGitSync(["add", "."], repoDir);
    runGitSync(["commit", "-m", "initial"], repoDir);

    const env = {
      ...process.env,
      PLUGIN_DATA: dataDir,
      MAGPIE_BASE_URL: gateway.baseUrl,
      MAGPIE_API_KEY: "test-key",
    };

    const { swarmId, snapshot: finalSnap } = await startMagpieSwarm(
      {
        title: "Mixed Swarm Merge Test",
        workspaceRoot: repoDir,
        model: "mock/test-model",
        allowWrite: true,
        isolatedWorktree: true,
        background: false,
        workers: [
          { name: "good", task: "Create good.txt", isolatedWorktree: true },
          { name: "crasher", task: "Create partial.txt", isolatedWorktree: true },
        ],
      },
      env,
    );

    const goodWorker = finalSnap.workers.find((w) => w.name === "good");
    const crasherWorker = finalSnap.workers.find((w) => w.name === "crasher");
    assert.equal(goodWorker?.status, "done");
    assert.equal(crasherWorker?.status, "failed");
    assert.ok(goodWorker?.worktreePath && fs.existsSync(goodWorker.worktreePath));
    assert.ok(crasherWorker?.worktreePath && fs.existsSync(crasherWorker.worktreePath));

    // Without allowPartialFinalize, partial merge is blocked while retryable failed worker remains
    const blocked = await mergeMagpieSwarmWorktrees(swarmId, env);
    assert.equal(blocked.mergeResult.ok, false);
    assert.equal(blocked.mergeResult.partialMergeBlocked, true);
    assert.deepEqual(blocked.mergeResult.mergedWorkers, []);
    assert.deepEqual(blocked.mergeResult.filesApplied, []);
    assert.match(blocked.mergeResult.reason, /crasher/i);
    assert.equal(blocked.snapshot.worktreeMergeSummary, null);
    assert.equal(fs.existsSync(path.join(repoDir, "good.txt")), false);
    assert.equal(fs.existsSync(goodWorker.worktreePath), true);
    assert.equal(fs.existsSync(crasherWorker.worktreePath), true);

    // With explicit allowPartialFinalize: true, only done worker is merged and retries are disabled
    const { snapshot, mergeResult } = await mergeMagpieSwarmWorktrees(swarmId, env, { allowPartialFinalize: true });
    assert.equal(mergeResult.ok, true);
    assert.equal(mergeResult.partialMergeFinalized, true);
    assert.equal(snapshot.partialMergeFinalized, true);
    assert.equal(snapshot.canRetryLive, false);
    assert.deepEqual(mergeResult.mergedWorkers, ["good"]);
    assert.deepEqual(mergeResult.filesApplied, ["good.txt"]);
    assert.deepEqual(mergeResult.conflicts, []);
    assert.equal(mergeResult.skippedWorkers.length, 1);
    assert.equal(mergeResult.skippedWorkers[0].name, "crasher");
    assert.equal(mergeResult.skippedWorkers[0].status, "failed");

    // Only done worker's file is applied and only done worker's worktree is cleaned up
    assert.equal(await fsp.readFile(path.join(repoDir, "good.txt"), "utf8"), "clean-work\n");
    assert.equal(fs.existsSync(path.join(repoDir, "partial.txt")), false);
    assert.equal(fs.existsSync(goodWorker.worktreePath), false);
    assert.equal(fs.existsSync(crasherWorker.worktreePath), true);

    assert.equal(snapshot.worktreeMergeSummary?.skippedWorkers?.length, 1);
    assert.equal(snapshot.worktreeMergeSummary?.skippedWorkers?.[0]?.name, "crasher");
    assert.ok(
      snapshot.board.some(
        (m) => m.from === "system" && m.text.includes("Skipped non-completed worker(s): crasher (failed)"),
      ),
      "Expected system board message to mention skipped failed worker",
    );

    // Re-calling merge hits cached worktreeMergeSummary and still preserves failed worker's worktree
    const second = await mergeMagpieSwarmWorktrees(swarmId, env);
    assert.equal(second.mergeResult.ok, true);
    assert.deepEqual(second.mergeResult.mergedWorkers, ["good"]);
    assert.deepEqual(second.mergeResult.filesApplied, ["good.txt"]);
    assert.equal(second.mergeResult.skippedWorkers.length, 1);
    assert.equal(second.mergeResult.skippedWorkers[0].name, "crasher");
    assert.equal(fs.existsSync(crasherWorker.worktreePath), true);
  } finally {
    await gateway.close().catch(() => {});
    await fsp.rm(repoDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("mergeMagpieSwarmWorktrees merges and cleans up all workers in an all-done swarm", async () => {
  const { repoDir, dataDir } = await initTempGitRepo("magpie-wt-all-done-merge-");
  const gateway = await startScriptedMockGateway(({ workerName, turn }) => {
    if (turn === 0) {
      return {
        toolCalls: [
          {
            id: `call_write_${workerName}`,
            type: "function",
            function: {
              name: "write_file",
              arguments: JSON.stringify({
                path: `${workerName}.txt`,
                content: `from-${workerName}\n`,
              }),
            },
          },
        ],
      };
    }
    return {
      toolCalls: [
        {
          id: `call_finish_${workerName}`,
          type: "function",
          function: {
            name: "finish_task",
            arguments: JSON.stringify({ summary: `Finished ${workerName}` }),
          },
        },
      ],
    };
  });

  try {
    await fsp.writeFile(path.join(repoDir, "README.md"), "# all done\n", "utf8");
    runGitSync(["add", "."], repoDir);
    runGitSync(["commit", "-m", "initial"], repoDir);

    const env = {
      ...process.env,
      PLUGIN_DATA: dataDir,
      MAGPIE_BASE_URL: gateway.baseUrl,
      MAGPIE_API_KEY: "test-key",
    };

    const { swarmId, snapshot: finalSnap } = await startMagpieSwarm(
      {
        title: "All-Done Swarm Merge Test",
        workspaceRoot: repoDir,
        model: "mock/test-model",
        allowWrite: true,
        isolatedWorktree: true,
        background: false,
        workers: [
          { name: "alpha", task: "Create alpha.txt", isolatedWorktree: true },
          { name: "beta", task: "Create beta.txt", isolatedWorktree: true },
        ],
      },
      env,
    );

    const alpha = finalSnap.workers.find((w) => w.name === "alpha");
    const beta = finalSnap.workers.find((w) => w.name === "beta");
    assert.equal(alpha?.status, "done");
    assert.equal(beta?.status, "done");

    const { snapshot, mergeResult } = await mergeMagpieSwarmWorktrees(swarmId, env);
    assert.equal(mergeResult.ok, true);
    assert.deepEqual(mergeResult.mergedWorkers, ["alpha", "beta"]);
    assert.deepEqual(mergeResult.filesApplied, ["alpha.txt", "beta.txt"]);
    assert.deepEqual(mergeResult.conflicts, []);
    assert.deepEqual(mergeResult.skippedWorkers, []);
    assert.deepEqual(snapshot.worktreeMergeSummary?.skippedWorkers, []);

    assert.equal(await fsp.readFile(path.join(repoDir, "alpha.txt"), "utf8"), "from-alpha\n");
    assert.equal(await fsp.readFile(path.join(repoDir, "beta.txt"), "utf8"), "from-beta\n");
    assert.equal(fs.existsSync(alpha.worktreePath), false);
    assert.equal(fs.existsSync(beta.worktreePath), false);
  } finally {
    await gateway.close().catch(() => {});
    await fsp.rm(repoDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

const SWARM_ENGINE_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "swarm-engine.mjs");

function runColdMergeInFreshProcess(swarmId, env) {
  const childScript = `
    import { pathToFileURL } from "node:url";
    const mod = await import(pathToFileURL(${JSON.stringify(SWARM_ENGINE_PATH)}).href);
    const res = await mod.mergeMagpieSwarmWorktrees(${JSON.stringify(swarmId)}, process.env);
    process.stdout.write(JSON.stringify(res));
  `;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", childScript], {
    env,
    encoding: "utf8",
  });
  return JSON.parse(out);
}

test("persisted swarm snapshot stores baseCommit and branch and cold-start merge applies committed worktree edits", async () => {
  const gateway = await startMockGateway();
  const { repoDir, dataDir } = await initTempGitRepo("magpie-wt-persist-");
  const worktreesToCleanup = [];

  try {
    await fsp.writeFile(path.join(repoDir, "app.js"), "export const v = 1;\n", "utf8");
    runGitSync(["add", "."], repoDir);
    runGitSync(["commit", "-m", "initial"], repoDir);
    const initialHead = runGitSync(["rev-parse", "HEAD"], repoDir);

    const env = { ...process.env, PLUGIN_DATA: dataDir };
    const cfgOverrides = { baseUrl: gateway.baseUrl, stream: false, apiKey: "test-key" };

    const started = await startMagpieSwarm(
      {
        title: "Persist BaseCommit Test",
        model: "mock/test-model",
        endpoint: "chat",
        workspaceRoot: repoDir,
        allowWrite: true,
        isolatedWorktree: true,
        autoMergeWorktrees: false,
        configOverrides: cfgOverrides,
        workers: [{ name: "coder", task: "Update app.js and add feature.js" }],
      },
      env,
    );

    assert.equal(started.snapshot.status, "completed");
    const swarmId = started.swarmId;
    const snapFile = path.join(dataDir, "swarms", `${swarmId}.json`);
    const diskSnap = JSON.parse(await fsp.readFile(snapFile, "utf8"));
    const diskWorker = diskSnap.workers.find((w) => w.name === "coder");

    assert.ok(diskWorker, "Expected worker entry in persisted snapshot");
    assert.equal(diskWorker.baseCommit, initialHead, "Persisted snapshot must include worker baseCommit");
    assert.ok(
      typeof diskWorker.branch === "string" && diskWorker.branch.startsWith("magpie-swarm/"),
      `Persisted snapshot must include magpie-swarm/* branch, got ${diskWorker.branch}`,
    );
    assert.ok(diskWorker.worktreePath && fs.existsSync(diskWorker.worktreePath));
    worktreesToCleanup.push({ worktreePath: diskWorker.worktreePath, branch: diskWorker.branch });

    // Commit edits inside the worker worktree
    await fsp.writeFile(path.join(diskWorker.worktreePath, "app.js"), "export const v = 2;\n", "utf8");
    await fsp.writeFile(path.join(diskWorker.worktreePath, "feature.js"), "export const f = true;\n", "utf8");
    runGitSync(["add", "app.js", "feature.js"], diskWorker.worktreePath);
    runGitSync(["commit", "-m", "worker feature commit"], diskWorker.worktreePath);

    // Simulate process restart with empty activeSwarms
    const { mergeResult } = runColdMergeInFreshProcess(swarmId, env);

    assert.equal(mergeResult.ok, true);
    assert.deepEqual(mergeResult.conflicts, []);
    assert.deepEqual(mergeResult.mergedWorkers, ["coder"]);
    assert.deepEqual(mergeResult.filesApplied, ["app.js", "feature.js"]);
    assert.equal(await fsp.readFile(path.join(repoDir, "app.js"), "utf8"), "export const v = 2;\n");
    assert.equal(await fsp.readFile(path.join(repoDir, "feature.js"), "utf8"), "export const f = true;\n");

    // Merged worktree and branch must be cleaned up
    assert.equal(fs.existsSync(diskWorker.worktreePath), false);
    assert.equal(runGitSync(["branch", "--list", "magpie-swarm/*"], repoDir), "");
    worktreesToCleanup.length = 0;
  } finally {
    if (worktreesToCleanup.length > 0) {
      await cleanupSwarmWorktrees({ workspaceRoot: repoDir, worktrees: worktreesToCleanup }).catch(() => {});
    }
    await gateway.close();
    await fsp.rm(repoDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("cold-start merge recovers committed worktree edits from legacy snapshot missing baseCommit and branch via git merge-base", async () => {
  const { repoDir, dataDir } = await initTempGitRepo("magpie-wt-legacy-");
  let wt = null;

  try {
    await fsp.writeFile(path.join(repoDir, "app.js"), "export const v = 1;\n", "utf8");
    runGitSync(["add", "."], repoDir);
    runGitSync(["commit", "-m", "initial"], repoDir);

    const swarmId = "swarm-legacy-cold";
    wt = await createWorkerWorktree({
      swarmId,
      workerName: "legacy-worker",
      workspaceRoot: repoDir,
      dataDir,
    });

    await fsp.writeFile(path.join(wt.worktreePath, "app.js"), "export const v = 2;\n", "utf8");
    await fsp.writeFile(path.join(wt.worktreePath, "feature.js"), "export const f = 42;\n", "utf8");
    runGitSync(["add", "app.js", "feature.js"], wt.worktreePath);
    runGitSync(["commit", "-m", "legacy worker commit"], wt.worktreePath);

    // Write a legacy snapshot that omits baseCommit and branch
    await fsp.mkdir(path.join(dataDir, "swarms"), { recursive: true });
    const legacySnapshot = {
      swarmId,
      title: "Legacy Snapshot",
      status: "completed",
      revision: 1,
      workspaceRoot: repoDir,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      board: [],
      workers: [
        {
          name: "legacy-worker",
          isolatedWorktree: true,
          worktreePath: wt.worktreePath,
          status: "done",
        },
      ],
    };
    await fsp.writeFile(
      path.join(dataDir, "swarms", `${swarmId}.json`),
      JSON.stringify(legacySnapshot, null, 2),
      "utf8",
    );

    const env = { ...process.env, PLUGIN_DATA: dataDir };
    const { mergeResult } = runColdMergeInFreshProcess(swarmId, env);

    assert.equal(mergeResult.ok, true);
    assert.deepEqual(mergeResult.conflicts, []);
    assert.deepEqual(mergeResult.mergedWorkers, ["legacy-worker"]);
    assert.deepEqual(mergeResult.filesApplied, ["app.js", "feature.js"]);
    assert.equal(await fsp.readFile(path.join(repoDir, "app.js"), "utf8"), "export const v = 2;\n");
    assert.equal(await fsp.readFile(path.join(repoDir, "feature.js"), "utf8"), "export const f = 42;\n");
    assert.equal(fs.existsSync(wt.worktreePath), false);
    assert.equal(runGitSync(["branch", "--list", "magpie-swarm/*"], repoDir), "");
    wt = null;
  } finally {
    if (wt) {
      await cleanupSwarmWorktrees({ workspaceRoot: repoDir, worktrees: [wt] }).catch(() => {});
    }
    await fsp.rm(repoDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("cold-start merge fails closed with unresolved-base-commit and preserves worktree and branch when baseCommit is invalid or history is unrelated", async () => {
  const { repoDir, dataDir } = await initTempGitRepo("magpie-wt-unresolved-");
  const worktreesToCleanup = [];

  try {
    await fsp.writeFile(path.join(repoDir, "app.js"), "export const v = 1;\n", "utf8");
    runGitSync(["add", "."], repoDir);
    runGitSync(["commit", "-m", "initial"], repoDir);

    await fsp.mkdir(path.join(dataDir, "swarms"), { recursive: true });
    const env = { ...process.env, PLUGIN_DATA: dataDir };

    // Case 1: Invalid explicit baseCommit
    const swarmInvalid = "swarm-invalid-base";
    const wtInvalid = await createWorkerWorktree({
      swarmId: swarmInvalid,
      workerName: "w-invalid",
      workspaceRoot: repoDir,
      dataDir,
    });
    worktreesToCleanup.push(wtInvalid);
    await fsp.writeFile(path.join(wtInvalid.worktreePath, "app.js"), "export const v = 99;\n", "utf8");
    runGitSync(["add", "app.js"], wtInvalid.worktreePath);
    runGitSync(["commit", "-m", "worker commit"], wtInvalid.worktreePath);

    await fsp.writeFile(
      path.join(dataDir, "swarms", `${swarmInvalid}.json`),
      JSON.stringify({
        swarmId: swarmInvalid,
        status: "completed",
        revision: 1,
        workspaceRoot: repoDir,
        board: [],
        workers: [
          {
            name: "w-invalid",
            status: "done",
            isolatedWorktree: true,
            worktreePath: wtInvalid.worktreePath,
            branch: wtInvalid.branch,
            baseCommit: "0000000000000000000000000000000000000000",
          },
        ],
      }),
      "utf8",
    );

    const resInvalid = runColdMergeInFreshProcess(swarmInvalid, env);
    assert.equal(resInvalid.mergeResult.ok, false);
    assert.deepEqual(resInvalid.mergeResult.mergedWorkers, []);
    assert.deepEqual(resInvalid.mergeResult.filesApplied, []);
    assert.ok(
      resInvalid.mergeResult.conflicts.some(
        (c) => c.reason === "unresolved-base-commit" && c.workers.includes("w-invalid"),
      ),
      `Expected unresolved-base-commit conflict, got ${JSON.stringify(resInvalid.mergeResult.conflicts)}`,
    );
    assert.equal(await fsp.readFile(path.join(repoDir, "app.js"), "utf8"), "export const v = 1;\n");
    assert.equal(fs.existsSync(wtInvalid.worktreePath), true, "Worktree must remain on disk on unresolved-base-commit");
    assert.ok(
      runGitSync(["branch", "--list", wtInvalid.branch], repoDir).includes(wtInvalid.branch),
      "Branch must remain intact on unresolved-base-commit",
    );

    // Case 2: Missing baseCommit and unrelated orphan history so git merge-base fails
    const swarmOrphan = "swarm-orphan-base";
    const wtOrphan = await createWorkerWorktree({
      swarmId: swarmOrphan,
      workerName: "w-orphan",
      workspaceRoot: repoDir,
      dataDir,
    });
    worktreesToCleanup.push(wtOrphan);
    runGitSync(["checkout", "--orphan", "temp-orphan-branch"], wtOrphan.worktreePath);
    await fsp.writeFile(path.join(wtOrphan.worktreePath, "orphan.js"), "export const o = 1;\n", "utf8");
    runGitSync(["add", "orphan.js"], wtOrphan.worktreePath);
    runGitSync(["commit", "-m", "orphan commit"], wtOrphan.worktreePath);
    runGitSync(["branch", "-f", wtOrphan.branch, "HEAD"], wtOrphan.worktreePath);
    runGitSync(["checkout", wtOrphan.branch], wtOrphan.worktreePath);
    runGitSync(["branch", "-D", "temp-orphan-branch"], wtOrphan.worktreePath);

    await fsp.writeFile(
      path.join(dataDir, "swarms", `${swarmOrphan}.json`),
      JSON.stringify({
        swarmId: swarmOrphan,
        status: "completed",
        revision: 1,
        workspaceRoot: repoDir,
        board: [],
        workers: [
          {
            name: "w-orphan",
            status: "done",
            isolatedWorktree: true,
            worktreePath: wtOrphan.worktreePath,
            branch: wtOrphan.branch,
          },
        ],
      }),
      "utf8",
    );

    const resOrphan = runColdMergeInFreshProcess(swarmOrphan, env);
    assert.equal(resOrphan.mergeResult.ok, false);
    assert.deepEqual(resOrphan.mergeResult.mergedWorkers, []);
    assert.deepEqual(resOrphan.mergeResult.filesApplied, []);
    assert.ok(
      resOrphan.mergeResult.conflicts.some(
        (c) => c.reason === "unresolved-base-commit" && c.workers.includes("w-orphan"),
      ),
      `Expected unresolved-base-commit conflict for orphan history, got ${JSON.stringify(resOrphan.mergeResult.conflicts)}`,
    );
    assert.equal(fs.existsSync(path.join(repoDir, "orphan.js")), false);
    assert.equal(fs.existsSync(wtOrphan.worktreePath), true, "Orphan worktree must remain on disk");
    assert.ok(
      runGitSync(["branch", "--list", wtOrphan.branch], repoDir).includes(wtOrphan.branch),
      "Orphan branch must remain intact",
    );
  } finally {
    if (worktreesToCleanup.length > 0) {
      await cleanupSwarmWorktrees({ workspaceRoot: repoDir, worktrees: worktreesToCleanup }).catch(() => {});
    }
    await fsp.rm(repoDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("merge reports main-advanced conflict atomically without partial writes and preserves all worktrees", async () => {
  const { repoDir, dataDir } = await initTempGitRepo("magpie-wt-main-advanced-");
  const worktreesToCleanup = [];

  try {
    await fsp.writeFile(path.join(repoDir, "app.js"), "export const v = 1;\n", "utf8");
    await fsp.writeFile(path.join(repoDir, "untouched.js"), "export const u = 1;\n", "utf8");
    runGitSync(["add", "."], repoDir);
    runGitSync(["commit", "-m", "initial"], repoDir);

    const swarmId = "swarm-main-adv";
    const wtConflict = await createWorkerWorktree({
      swarmId,
      workerName: "w-conflict",
      workspaceRoot: repoDir,
      dataDir,
    });
    worktreesToCleanup.push(wtConflict);

    const wtClean = await createWorkerWorktree({
      swarmId,
      workerName: "w-clean",
      workspaceRoot: repoDir,
      dataDir,
    });
    worktreesToCleanup.push(wtClean);

    // w-conflict edits app.js (will conflict with main) and feature.js (non-conflicting)
    await fsp.writeFile(path.join(wtConflict.worktreePath, "app.js"), "export const v = 2;\n", "utf8");
    await fsp.writeFile(path.join(wtConflict.worktreePath, "feature.js"), "export const f = true;\n", "utf8");
    runGitSync(["add", "app.js", "feature.js"], wtConflict.worktreePath);
    runGitSync(["commit", "-m", "worker conflict edits"], wtConflict.worktreePath);

    // w-clean edits untouched.js (not modified on main)
    await fsp.writeFile(path.join(wtClean.worktreePath, "untouched.js"), "export const u = 2;\n", "utf8");
    runGitSync(["add", "untouched.js"], wtClean.worktreePath);
    runGitSync(["commit", "-m", "worker clean edits"], wtClean.worktreePath);

    // Advance main with a newer commit touching app.js
    await fsp.writeFile(path.join(repoDir, "app.js"), "export const v = 3;\n", "utf8");
    runGitSync(["add", "app.js"], repoDir);
    runGitSync(["commit", "-m", "main advanced app.js"], repoDir);

    await fsp.mkdir(path.join(dataDir, "swarms"), { recursive: true });
    await fsp.writeFile(
      path.join(dataDir, "swarms", `${swarmId}.json`),
      JSON.stringify({
        swarmId,
        status: "completed",
        revision: 1,
        workspaceRoot: repoDir,
        board: [],
        workers: [
          {
            name: "w-conflict",
            status: "done",
            isolatedWorktree: true,
            worktreePath: wtConflict.worktreePath,
            branch: wtConflict.branch,
            baseCommit: wtConflict.baseCommit,
          },
          {
            name: "w-clean",
            status: "done",
            isolatedWorktree: true,
            worktreePath: wtClean.worktreePath,
            branch: wtClean.branch,
            baseCommit: wtClean.baseCommit,
          },
        ],
      }),
      "utf8",
    );

    const env = { ...process.env, PLUGIN_DATA: dataDir };
    const { mergeResult } = runColdMergeInFreshProcess(swarmId, env);

    assert.equal(mergeResult.ok, false);
    assert.deepEqual(mergeResult.mergedWorkers, []);
    assert.deepEqual(mergeResult.filesApplied, []);
    assert.deepEqual(mergeResult.conflicts, [{ file: "app.js", reason: "main-advanced", workers: ["w-conflict"] }]);

    // Main's newer commit on app.js must not be overwritten, and zero files are applied atomically
    assert.equal(await fsp.readFile(path.join(repoDir, "app.js"), "utf8"), "export const v = 3;\n");
    assert.equal(fs.existsSync(path.join(repoDir, "feature.js")), false);
    assert.equal(await fsp.readFile(path.join(repoDir, "untouched.js"), "utf8"), "export const u = 1;\n");

    // Both worktrees and branches remain intact for clean retry
    assert.equal(fs.existsSync(wtClean.worktreePath), true);
    assert.ok(runGitSync(["branch", "--list", wtClean.branch], repoDir).includes(wtClean.branch));
    assert.equal(fs.existsSync(wtConflict.worktreePath), true);
    assert.ok(runGitSync(["branch", "--list", wtConflict.branch], repoDir).includes(wtConflict.branch));
  } finally {
    if (worktreesToCleanup.length > 0) {
      await cleanupSwarmWorktrees({ workspaceRoot: repoDir, worktrees: worktreesToCleanup }).catch(() => {});
    }
    await fsp.rm(repoDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

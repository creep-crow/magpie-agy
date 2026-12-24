import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { withJsonFileLock } from "./json-store.mjs";
import {
  getActiveSwarmIds,
  getMagpieSwarmSnapshot,
  mergeMagpieSwarmWorktrees,
  postToMagpieSwarm,
  retryFailedWorkers,
  startMagpieSwarm,
  stopMagpieSwarm,
} from "./swarm-engine.mjs";
import { createWorkerWorktree, mergeSwarmWorktrees } from "./worktree-manager.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SWARM_ENGINE_URL = pathToFileURL(path.join(__dirname, "swarm-engine.mjs")).href;
const LIVE_TEST_MODEL_ID = "openai/mock-concurrent-merge";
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
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(
    `Timed out waiting for swarm ${swarmId} to reach ${Array.from(allowed).join("|")} (last status: ${lastSnap?.status}, active: ${getActiveSwarmIds().includes(swarmId)})`,
  );
}

async function waitForSwarmInactive(swarmId, env, timeoutMs = 10_000) {
  if (!swarmId) return;
  if (getActiveSwarmIds().includes(swarmId)) {
    await stopMagpieSwarm(swarmId, env, { cleanupWorktrees: true }).catch(() => {});
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!getActiveSwarmIds().includes(swarmId)) {
      return;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

function runGit(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

async function initTempGitRepo(prefix = "magpie-wt-concurrent-") {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  const repoDir = path.join(tmpRoot, "repo");
  const dataDir = path.join(tmpRoot, "data");
  await fsp.mkdir(repoDir, { recursive: true });
  await fsp.mkdir(dataDir, { recursive: true });

  runGit(["init"], repoDir);
  runGit(["config", "user.email", "test@magpie.local"], repoDir);
  runGit(["config", "user.name", "Magpie Test"], repoDir);
  runGit(["config", "core.autocrlf", "false"], repoDir);
  await fsp.writeFile(path.join(repoDir, "README.md"), "# concurrent merge test\n", "utf8");
  runGit(["add", "."], repoDir);
  runGit(["commit", "-m", "init"], repoDir);
  const baseCommit = runGit(["rev-parse", "HEAD"], repoDir).trim();

  return { tmpRoot, repoDir, dataDir, baseCommit };
}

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

async function createMockGateway(onCompletion) {
  const callsByWorker = new Map();
  const server = http.createServer((req, res) => {
    if (req.url?.includes("/v1/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            {
              id: LIVE_TEST_MODEL_ID,
              owned_by: "openai",
              display_name: "Mock Concurrent Merge Model",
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
      const workerName = extractWorkerName(body);
      const callNumber = (callsByWorker.get(workerName) || 0) + 1;
      callsByWorker.set(workerName, callNumber);
      try {
        const outcome = await onCompletion({ workerName, callNumber, body });
        const message = outcome?.toolCalls
          ? { role: "assistant", content: outcome.content || "", tool_calls: outcome.toolCalls }
          : { role: "assistant", content: typeof outcome === "string" ? outcome : outcome?.content || "Done." };
        const finishReason = outcome?.toolCalls ? "tool_calls" : "stop";
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [{ message, finish_reason: finishReason }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }),
        );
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

async function seedPersistedTwoWorkerSwarm({ dataDir, repoDir, baseCommit, swarmId, filesPerWorker = 15 }) {
  const wt1 = await createWorkerWorktree({
    workspaceRoot: repoDir,
    swarmId,
    workerName: "w1",
    dataDir,
    baseCommit,
  });
  const wt2 = await createWorkerWorktree({
    workspaceRoot: repoDir,
    swarmId,
    workerName: "w2",
    dataDir,
    baseCommit,
  });

  const w1Files = [];
  const w2Files = [];
  for (let i = 1; i <= filesPerWorker; i++) {
    const f1 = `w1-file-${i}.txt`;
    const f2 = `w2-file-${i}.txt`;
    await fsp.writeFile(path.join(wt1.worktreePath, f1), `w1 content ${i}\n`, "utf8");
    await fsp.writeFile(path.join(wt2.worktreePath, f2), `w2 content ${i}\n`, "utf8");
    w1Files.push(f1);
    w2Files.push(f2);
  }

  const swarmsDir = path.join(dataDir, "swarms");
  await fsp.mkdir(swarmsDir, { recursive: true });
  const now = new Date().toISOString();
  const payload = {
    swarmId,
    title: "Concurrent Merge Disk Swarm",
    objective: "Verify concurrent disk-backed merges preserve all files",
    status: "completed",
    ownerPid: null,
    mode: "worktree",
    workspaceRoot: repoDir,
    worktreesCleanedUp: false,
    worktreeCleanupErrors: [],
    worktreeMergeSummary: null,
    worktreeBaseCommit: baseCommit,
    revision: 1,
    createdAt: now,
    updatedAt: now,
    startedAt: now,
    endedAt: now,
    workers: [
      {
        name: "w1",
        role: "author",
        status: "done",
        isolatedWorktree: true,
        worktreePath: wt1.worktreePath,
        branch: wt1.branch,
        baseCommit: wt1.baseCommit,
        mainBaseCommit: baseCommit,
        dependsOn: [],
        filesModified: w1Files,
      },
      {
        name: "w2",
        role: "author",
        status: "done",
        isolatedWorktree: true,
        worktreePath: wt2.worktreePath,
        branch: wt2.branch,
        baseCommit: wt2.baseCommit,
        mainBaseCommit: baseCommit,
        dependsOn: [],
        filesModified: w2Files,
      },
    ],
    board: [],
    events: [],
    usage: { totalTokens: 0, promptTokens: 0, completionTokens: 0 },
  };
  await fsp.writeFile(path.join(swarmsDir, `${swarmId}.json`), JSON.stringify(payload, null, 2), "utf8");
  return { payload, wt1, wt2, w1Files, w2Files };
}

for (const firstFinisher of ["w1", "w2"]) {
  test(`concurrent mergeMagpieSwarmWorktrees on completed live two-worker swarm (${firstFinisher} finishes first) preserves all 30 files and records one merge board message`, async () => {
    const { tmpRoot, repoDir, dataDir } = await initTempGitRepo(`magpie-live-conc-${firstFinisher}-`);
    let releaseSecond;
    const secondGate = new Promise((resolve) => {
      releaseSecond = resolve;
    });
    const slowWorker = firstFinisher === "w1" ? "w2" : "w1";

    const gateway = await createMockGateway(async ({ workerName, callNumber }) => {
      if (callNumber === 1) {
        if (workerName === slowWorker) {
          await secondGate;
        }
        const toolCalls = [];
        for (let i = 1; i <= 15; i++) {
          toolCalls.push({
            id: `tc-${workerName}-${i}`,
            type: "function",
            function: {
              name: "write_file",
              arguments: JSON.stringify({
                path: `${workerName}-file-${i}.txt`,
                content: `${workerName} payload ${i}\n`,
              }),
            },
          });
        }
        return { toolCalls };
      }
      if (workerName === firstFinisher) {
        releaseSecond();
      }
      return {
        toolCalls: [
          {
            id: `tc-done-${workerName}`,
            type: "function",
            function: {
              name: "finish_task",
              arguments: JSON.stringify({ summary: `${workerName} wrote 15 files` }),
            },
          },
        ],
      };
    });

    const env = {
      ...process.env,
      MAGPIE_BRIDGE_DATA_DIR: dataDir,
    };

    try {
      const started = await startMagpieSwarm(
        {
          title: `Concurrent merge live (${firstFinisher} first)`,
          workspaceRoot: repoDir,
          model: LIVE_TEST_MODEL_ID,
          endpoint: "chat",
          allowWrite: true,
          isolatedWorktree: true,
          autoMergeWorktrees: false,
          inheritWorkspaceRules: false,
          background: false,
          configOverrides: { baseUrl: gateway.baseUrl, apiKey: "mock-key" },
          workers: [
            {
              name: "w1",
              role: "author",
              task: "Create 15 files for w1.",
              allowWrite: true,
              isolatedWorktree: true,
            },
            {
              name: "w2",
              role: "author",
              task: "Create 15 files for w2.",
              allowWrite: true,
              isolatedWorktree: true,
            },
          ],
        },
        env,
      );

      assert.equal(started.snapshot.status, "completed");
      assert.equal(started.snapshot.workers.length, 2);
      assert.ok(started.snapshot.workers.every((w) => w.status === "done" && Boolean(w.worktreePath)));

      const [resA, resB] = await Promise.all([
        mergeMagpieSwarmWorktrees(started.swarmId, env),
        mergeMagpieSwarmWorktrees(started.swarmId, env),
      ]);

      assert.equal(resA.mergeResult.ok, true);
      assert.equal(resB.mergeResult.ok, true);
      assert.equal(resA.mergeResult.filesApplied.length, 30);
      assert.equal(resB.mergeResult.filesApplied.length, 30);

      // Verify returned mergeResult objects are independent clones
      resA.mergeResult.filesApplied.push("mutated-only-in-a.txt");
      assert.equal(resB.mergeResult.filesApplied.length, 30);

      // Both snapshots reflect post-merge cleanup
      for (const snap of [resA.snapshot, resB.snapshot]) {
        assert.equal(snap.worktreeMergeSummary?.ok, true);
        assert.equal(snap.worktreeMergeSummary?.filesApplied.length, 30);
        for (const w of snap.workers) {
          assert.equal(w.worktreePath, null, `expected ${w.name}.worktreePath to be null`);
        }
        const mergeMsgs = (snap.board || []).filter((m) =>
          String(m.text || "").startsWith("Merged isolated worktrees cleanly:"),
        );
        assert.equal(mergeMsgs.length, 1, "expected exactly one merge board message");
      }

      // All 30 files must exist on disk with intact contents
      for (const workerName of ["w1", "w2"]) {
        for (let i = 1; i <= 15; i++) {
          const filePath = path.join(repoDir, `${workerName}-file-${i}.txt`);
          assert.equal(fs.existsSync(filePath), true, `missing merged file ${filePath}`);
          const content = await fsp.readFile(filePath, "utf8");
          assert.equal(content, `${workerName} payload ${i}\n`);
        }
      }
    } finally {
      await gateway.close();
      await fsp.rm(tmpRoot, { recursive: true, force: true });
    }
  });
}

test("concurrent identical ordinary worker selection via Promise.allSettled coalesces without rejecting", async () => {
  const { tmpRoot, repoDir, dataDir } = await initTempGitRepo("magpie-live-sel-coalesce-");

  const gateway = await createMockGateway(async ({ workerName, callNumber }) => {
    if (callNumber === 1) {
      const toolCalls = [];
      for (let i = 1; i <= 15; i++) {
        toolCalls.push({
          id: `tc-${workerName}-${i}`,
          type: "function",
          function: {
            name: "write_file",
            arguments: JSON.stringify({
              path: `${workerName}-file-${i}.txt`,
              content: `${workerName} payload ${i}\n`,
            }),
          },
        });
      }
      return { toolCalls };
    }
    return {
      toolCalls: [
        {
          id: `tc-done-${workerName}`,
          type: "function",
          function: {
            name: "finish_task",
            arguments: JSON.stringify({ summary: `${workerName} wrote 15 files` }),
          },
        },
      ],
    };
  });

  const env = {
    ...process.env,
    MAGPIE_BRIDGE_DATA_DIR: dataDir,
  };

  let swarmId = null;
  try {
    const started = await startMagpieSwarm(
      {
        title: "Concurrent identical ordinary selection",
        workspaceRoot: repoDir,
        model: LIVE_TEST_MODEL_ID,
        endpoint: "chat",
        allowWrite: true,
        isolatedWorktree: true,
        autoMergeWorktrees: false,
        inheritWorkspaceRules: false,
        background: false,
        configOverrides: { baseUrl: gateway.baseUrl, apiKey: "mock-key" },
        workers: [
          {
            name: "w1",
            role: "author",
            task: "Create 15 files for w1.",
            allowWrite: true,
            isolatedWorktree: true,
          },
          {
            name: "w2",
            role: "author",
            task: "Create 15 files for w2.",
            allowWrite: true,
            isolatedWorktree: true,
          },
        ],
      },
      env,
    );
    swarmId = started.swarmId;

    assert.equal(started.snapshot.status, "completed");
    assert.ok(started.snapshot.workers.every((w) => w.status === "done" && Boolean(w.worktreePath)));

    const settled = await Promise.allSettled([
      mergeMagpieSwarmWorktrees(started.swarmId, env, { workers: ["w1"] }),
      mergeMagpieSwarmWorktrees(started.swarmId, env, { workers: ["w1"] }),
    ]);

    assert.equal(settled[0].status, "fulfilled", `first call rejected: ${settled[0].reason}`);
    assert.equal(settled[1].status, "fulfilled", `second call rejected: ${settled[1].reason}`);

    const resA = settled[0].value;
    const resB = settled[1].value;
    assert.equal(resA.mergeResult.ok, true);
    assert.equal(resB.mergeResult.ok, true);
    assert.deepEqual(resA.mergeResult.mergedWorkers, ["w1"]);
    assert.deepEqual(resB.mergeResult.mergedWorkers, ["w1"]);
    assert.equal(resA.mergeResult.filesApplied.length, 15);
    assert.equal(resB.mergeResult.filesApplied.length, 15);
    assert.notStrictEqual(resA.mergeResult, resB.mergeResult);

    for (const snap of [resA.snapshot, resB.snapshot]) {
      assert.equal(snap.workers.find((w) => w.name === "w1").worktreePath, null);
      assert.ok(snap.workers.find((w) => w.name === "w2").worktreePath, "unselected w2 worktree must remain");
      const mergeMsgs = (snap.board || []).filter((m) =>
        String(m.text || "").startsWith("Merged isolated worktrees cleanly:"),
      );
      assert.equal(mergeMsgs.length, 1, "expected exactly one merge board message for coalesced selection");
    }

    for (let i = 1; i <= 15; i++) {
      assert.equal(fs.existsSync(path.join(repoDir, `w1-file-${i}.txt`)), true);
      assert.equal(fs.existsSync(path.join(repoDir, `w2-file-${i}.txt`)), false);
    }
  } finally {
    await waitForSwarmInactive(swarmId, env);
    await gateway.close();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("concurrent mergeMagpieSwarmWorktrees on evicted disk-only snapshot preserves all 30 files and returns fresh post-merge snapshots", async () => {
  const { tmpRoot, repoDir, dataDir, baseCommit } = await initTempGitRepo("magpie-disk-conc-");
  const env = { ...process.env, MAGPIE_BRIDGE_DATA_DIR: dataDir };
  const swarmId = "swarm-disk-concurrent";

  try {
    await seedPersistedTwoWorkerSwarm({ dataDir, repoDir, baseCommit, swarmId, filesPerWorker: 15 });

    const [resA, resB] = await Promise.all([
      mergeMagpieSwarmWorktrees(swarmId, env),
      mergeMagpieSwarmWorktrees(swarmId, env),
    ]);

    assert.equal(resA.mergeResult.ok, true);
    assert.equal(resB.mergeResult.ok, true);
    assert.equal(resA.mergeResult.filesApplied.length, 30);
    assert.equal(resB.mergeResult.filesApplied.length, 30);
    assert.notStrictEqual(resA.snapshot, resB.snapshot);

    for (const snap of [resA.snapshot, resB.snapshot]) {
      assert.equal(snap.worktreeMergeSummary?.ok, true);
      assert.equal(snap.worktreeMergeSummary?.filesApplied.length, 30);
      for (const w of snap.workers) {
        assert.equal(w.worktreePath, null, `expected ${w.name}.worktreePath to be null on disk snapshot`);
      }
      const mergeMsgs = (snap.board || []).filter((m) =>
        String(m.text || "").startsWith("Merged isolated worktrees cleanly:"),
      );
      assert.equal(mergeMsgs.length, 1, "expected exactly one merge board message on disk snapshot");
    }

    for (const workerName of ["w1", "w2"]) {
      for (let i = 1; i <= 15; i++) {
        const filePath = path.join(repoDir, `${workerName}-file-${i}.txt`);
        assert.equal(fs.existsSync(filePath), true, `missing merged file ${filePath}`);
        const content = await fsp.readFile(filePath, "utf8");
        assert.equal(content, `${workerName} content ${i}\n`);
      }
    }
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("cross-process concurrent mergeMagpieSwarmWorktrees serializes via sibling lockfile without deadlocking or losing files", async () => {
  const { tmpRoot, repoDir, dataDir, baseCommit } = await initTempGitRepo("magpie-xproc-conc-");
  const env = { ...process.env, MAGPIE_BRIDGE_DATA_DIR: dataDir };
  const swarmId = "swarm-xproc-concurrent";

  try {
    await seedPersistedTwoWorkerSwarm({ dataDir, repoDir, baseCommit, swarmId, filesPerWorker: 15 });

    const childScript = `
      import { mergeMagpieSwarmWorktrees } from ${JSON.stringify(SWARM_ENGINE_URL)};
      const res = await mergeMagpieSwarmWorktrees(${JSON.stringify(swarmId)}, process.env);
      process.stdout.write(JSON.stringify({
        ok: res.mergeResult.ok,
        filesApplied: res.mergeResult.filesApplied.length,
        worktreePaths: res.snapshot.workers.map((w) => w.worktreePath),
        mergeBoardCount: (res.snapshot.board || []).filter((m) => String(m.text || "").startsWith("Merged isolated worktrees cleanly:")).length,
      }));
    `;

    const childPromise = new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", childScript], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code !== 0) {
          reject(new Error(`Child exited with code ${code}: ${stderr}`));
          return;
        }
        try {
          resolve(JSON.parse(stdout));
        } catch (err) {
          reject(new Error(`Invalid child output "${stdout}": ${err.message}`));
        }
      });
    });

    const [parentRes, childRes] = await Promise.all([mergeMagpieSwarmWorktrees(swarmId, env), childPromise]);

    assert.equal(parentRes.mergeResult.ok, true);
    assert.equal(parentRes.mergeResult.filesApplied.length, 30);
    assert.equal(childRes.ok, true);
    assert.equal(childRes.filesApplied, 30);
    assert.deepEqual(childRes.worktreePaths, [null, null]);
    assert.equal(childRes.mergeBoardCount, 1);

    for (const workerName of ["w1", "w2"]) {
      for (let i = 1; i <= 15; i++) {
        const filePath = path.join(repoDir, `${workerName}-file-${i}.txt`);
        assert.equal(fs.existsSync(filePath), true, `missing merged file ${filePath}`);
      }
    }
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("mergeSwarmWorktrees stages source bytes before publishing and preserves concurrently created destPath when source vanishes right before copyFile", async () => {
  const { tmpRoot, repoDir, dataDir, baseCommit } = await initTempGitRepo("magpie-rollback-guard-");
  const origCopyFile = fsp.copyFile;

  try {
    const wt = await createWorkerWorktree({
      workspaceRoot: repoDir,
      swarmId: "swarm-rollback-guard",
      workerName: "w1",
      dataDir,
      baseCommit,
    });

    const firstRel = "a-first.txt";
    const secondRel = "b-raced.txt";
    const firstSrc = path.join(wt.worktreePath, firstRel);
    const secondSrc = path.join(wt.worktreePath, secondRel);
    const firstDest = path.join(repoDir, firstRel);
    const secondDest = path.join(repoDir, secondRel);

    await fsp.writeFile(firstSrc, "first file content\n", "utf8");
    await fsp.writeFile(secondSrc, "second file content\n", "utf8");

    // Simulate a race right before copyFile reads `secondSrc` after `a-first.txt` has been published:
    // concurrently create `b-raced.txt` in main and remove its source before copyFile executes.
    let raceInjected = false;
    fsp.copyFile = async (src, dest, ...rest) => {
      if (!raceInjected && fs.existsSync(firstDest) && path.resolve(String(src)) === path.resolve(secondSrc)) {
        raceInjected = true;
        await fsp.writeFile(secondDest, "written by winning merge\n", "utf8");
        await fsp.rm(secondSrc, { force: true });
      }
      return origCopyFile.call(fsp, src, dest, ...rest);
    };

    await assert.rejects(
      () =>
        mergeSwarmWorktrees({
          workspaceRoot: repoDir,
          workers: [
            {
              name: "w1",
              worktreePath: wt.worktreePath,
              branch: wt.branch,
              baseCommit: wt.baseCommit,
              mainBaseCommit: baseCommit,
              dependsOn: [],
            },
          ],
        }),
      (err) => err?.code === "ENOENT",
    );

    assert.equal(raceInjected, true);
    // `a-first.txt` was written by this failing merge call and must be rolled back
    assert.equal(fs.existsSync(firstDest), false, "expected earlier file written by failing merge to be rolled back");
    // `b-raced.txt` was never written by this call and must be preserved on disk
    assert.equal(
      fs.existsSync(secondDest),
      true,
      "expected concurrently created destPath to be preserved when source vanishes before copyFile",
    );
    assert.equal(await fsp.readFile(secondDest, "utf8"), "written by winning merge\n");
  } finally {
    fsp.copyFile = origCopyFile;
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("mergeSwarmWorktrees preserves concurrently created destPath when race hits right before publishing staged bytes", async () => {
  const { tmpRoot, repoDir, dataDir, baseCommit } = await initTempGitRepo("magpie-publish-race-");
  const origCopyFile = fsp.copyFile;

  try {
    const wt = await createWorkerWorktree({
      workspaceRoot: repoDir,
      swarmId: "swarm-publish-race",
      workerName: "w1",
      dataDir,
      baseCommit,
    });

    const firstRel = "a-first.txt";
    const secondRel = "nested/b-raced.txt";
    const firstSrc = path.join(wt.worktreePath, firstRel);
    const secondSrc = path.join(wt.worktreePath, secondRel);
    const firstDest = path.join(repoDir, firstRel);
    const secondDest = path.join(repoDir, secondRel);

    await fsp.writeFile(firstSrc, "first file content\n", "utf8");
    await fsp.mkdir(path.dirname(secondSrc), { recursive: true });
    await fsp.writeFile(secondSrc, "second file content\n", "utf8");

    // Simulate a race right before copyFile publishes staged bytes to `secondDest` (after staging
    // and lstat(secondDest) === ENOENT have already succeeded): concurrently create `secondDest`
    // in main and remove `secondSrc`.
    let raceInjected = false;
    fsp.copyFile = async (src, dest, ...rest) => {
      if (!raceInjected && fs.existsSync(firstDest) && path.resolve(String(dest)) === path.resolve(secondDest)) {
        raceInjected = true;
        await fsp.mkdir(path.dirname(secondDest), { recursive: true });
        await fsp.writeFile(secondDest, "written by winning merge\n", "utf8");
        await fsp.rm(secondSrc, { force: true });
      }
      return origCopyFile.call(fsp, src, dest, ...rest);
    };

    await assert.rejects(
      () =>
        mergeSwarmWorktrees({
          workspaceRoot: repoDir,
          workers: [
            {
              name: "w1",
              worktreePath: wt.worktreePath,
              branch: wt.branch,
              baseCommit: wt.baseCommit,
              mainBaseCommit: baseCommit,
              dependsOn: [],
            },
          ],
        }),
      (err) => err?.code === "EEXIST",
    );

    assert.equal(raceInjected, true);
    // `a-first.txt` was written by this failing merge call and must be rolled back
    assert.equal(fs.existsSync(firstDest), false, "expected earlier file written by failing merge to be rolled back");
    // `nested/b-raced.txt` was never written by this call and must be preserved on disk
    assert.equal(
      fs.existsSync(secondDest),
      true,
      "expected concurrently created destPath to be preserved when publish fails with EEXIST",
    );
    assert.equal(await fsp.readFile(secondDest, "utf8"), "written by winning merge\n");
  } finally {
    fsp.copyFile = origCopyFile;
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("worktreeMergeInFlight clears after conflict so subsequent retry merges cleanly", async () => {
  const { tmpRoot, repoDir, dataDir, baseCommit } = await initTempGitRepo("magpie-conflict-clear-");
  const env = { ...process.env, MAGPIE_BRIDGE_DATA_DIR: dataDir };
  const swarmId = "swarm-conflict-retry";

  try {
    await seedPersistedTwoWorkerSwarm({ dataDir, repoDir, baseCommit, swarmId, filesPerWorker: 2 });
    // Introduce a dirty-main conflict on w1-file-1.txt
    const conflictPath = path.join(repoDir, "w1-file-1.txt");
    await fsp.writeFile(conflictPath, "uncommitted main edit\n", "utf8");

    const [firstA, firstB] = await Promise.all([
      mergeMagpieSwarmWorktrees(swarmId, env),
      mergeMagpieSwarmWorktrees(swarmId, env),
    ]);
    assert.equal(firstA.mergeResult.ok, false);
    assert.equal(firstB.mergeResult.ok, false);
    assert.ok(firstA.mergeResult.conflicts.some((c) => c.file === "w1-file-1.txt" && c.reason === "dirty-main"));

    // Resolve the dirty-main conflict and retry
    await fsp.rm(conflictPath, { force: true });
    const retry = await mergeMagpieSwarmWorktrees(swarmId, env);
    assert.equal(retry.mergeResult.ok, true);
    assert.equal(retry.mergeResult.filesApplied.length, 4);
    assert.equal(await fsp.readFile(conflictPath, "utf8"), "w1 content 1\n");
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("manual merge revalidates running state under .worktree-merge lock when postToMagpieSwarm wakes w2 before lock release", async () => {
  const { tmpRoot, repoDir, dataDir } = await initTempGitRepo("magpie-lock-wakeup-race-");
  let releaseW2Followup;
  const w2FollowupGate = new Promise((resolve) => {
    releaseW2Followup = resolve;
  });
  let notifyW2FollowupReached;
  const w2FollowupReached = new Promise((resolve) => {
    notifyW2FollowupReached = resolve;
  });

  const gateway = await createMockGateway(async ({ workerName, callNumber }) => {
    if (callNumber === 1) {
      const toolCalls = [];
      for (let i = 1; i <= 15; i++) {
        toolCalls.push({
          id: `tc-${workerName}-${i}`,
          type: "function",
          function: {
            name: "write_file",
            arguments: JSON.stringify({
              path: `${workerName}-file-${i}.txt`,
              content: `${workerName} payload ${i}\n`,
            }),
          },
        });
      }
      return { toolCalls };
    }
    if (callNumber === 2) {
      return {
        toolCalls: [
          {
            id: `tc-done-${workerName}`,
            type: "function",
            function: {
              name: "finish_task",
              arguments: JSON.stringify({ summary: `${workerName} wrote 15 files` }),
            },
          },
        ],
      };
    }
    // Follow-up wakeup turn for w2: stall until the test releases the gate
    if (workerName === "w2") {
      notifyW2FollowupReached();
      await w2FollowupGate;
    }
    return {
      toolCalls: [
        {
          id: `tc-followup-done-${workerName}-${callNumber}`,
          type: "function",
          function: {
            name: "finish_task",
            arguments: JSON.stringify({ summary: `${workerName} finished follow-up` }),
          },
        },
      ],
    };
  });

  const env = { ...process.env, MAGPIE_BRIDGE_DATA_DIR: dataDir };
  let swarmId = null;
  let releaseLock;

  try {
    const started = await startMagpieSwarm(
      {
        title: "Lock wakeup race test",
        workspaceRoot: repoDir,
        model: LIVE_TEST_MODEL_ID,
        endpoint: "chat",
        allowWrite: true,
        isolatedWorktree: true,
        autoMergeWorktrees: false,
        inheritWorkspaceRules: false,
        background: false,
        configOverrides: { baseUrl: gateway.baseUrl, apiKey: "mock-key" },
        workers: [
          { name: "w1", role: "author", task: "Create 15 files for w1.", allowWrite: true, isolatedWorktree: true },
          { name: "w2", role: "author", task: "Create 15 files for w2.", allowWrite: true, isolatedWorktree: true },
        ],
      },
      env,
    );
    swarmId = started.swarmId;

    assert.equal(started.snapshot.status, "completed");
    assert.ok(started.snapshot.workers.every((w) => w.status === "done" && Boolean(w.worktreePath)));

    const lockTarget = path.join(dataDir, "swarms", `${started.swarmId}.json.worktree-merge`);
    const lockGate = new Promise((resolve) => {
      releaseLock = resolve;
    });
    let notifyLockAcquired;
    const lockAcquired = new Promise((resolve) => {
      notifyLockAcquired = resolve;
    });

    const lockHolder = withJsonFileLock(lockTarget, async () => {
      notifyLockAcquired();
      await lockGate;
    });

    await lockAcquired;

    // Request selective merge of w1 while .worktree-merge lock is held
    const pendingMerge = mergeMagpieSwarmWorktrees(started.swarmId, env, { workers: ["w1"] });

    // Wake w2 via postToMagpieSwarm and wait until w2 is actively stalled in the mock gateway
    const wokenSnap = await postToMagpieSwarm(
      started.swarmId,
      { from: "coordinator", to: ["@w2"], text: "Please perform follow-up work." },
      env,
    );
    assert.equal(wokenSnap.status, "running");
    await w2FollowupReached;

    // Release the lock: manual merge must revalidate running state under the lock and reject
    releaseLock();
    await lockHolder;

    await assert.rejects(() => pendingMerge, /still running|still active/i);

    // Zero w1 files should have been applied while the swarm was running
    for (let i = 1; i <= 15; i++) {
      assert.equal(fs.existsSync(path.join(repoDir, `w1-file-${i}.txt`)), false);
    }

    // Let w2 finish its follow-up turn and wait for swarm to return to completed and finish eviction
    releaseW2Followup();
    const settled = await waitForSwarmStatus(started.swarmId, env, "completed");
    assert.equal(settled.status, "completed");
    assert.equal(getActiveSwarmIds().includes(started.swarmId), false);

    // Once settled, manual merge succeeds cleanly and applies all 30 files
    const merged = await mergeMagpieSwarmWorktrees(started.swarmId, env);
    assert.equal(merged.mergeResult.ok, true);
    assert.equal(merged.mergeResult.filesApplied.length, 30);
    for (const workerName of ["w1", "w2"]) {
      for (let i = 1; i <= 15; i++) {
        assert.equal(fs.existsSync(path.join(repoDir, `${workerName}-file-${i}.txt`)), true);
      }
    }
  } finally {
    releaseLock?.();
    releaseW2Followup?.();
    await waitForSwarmInactive(swarmId, env);
    await gateway.close();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("manual merge revalidates retry-in-progress state under .worktree-merge lock and internal auto-finalization still merges while running", async () => {
  const { tmpRoot, repoDir, dataDir } = await initTempGitRepo("magpie-lock-retry-race-");
  let failW2Once = true;

  const gateway = await createMockGateway(async ({ workerName, callNumber }) => {
    if (workerName === "w2" && failW2Once) {
      failW2Once = false;
      throw new Error("Simulated transient gateway error for w2");
    }
    if (callNumber === 1 || (workerName === "w2" && callNumber === 2)) {
      return {
        toolCalls: [
          {
            id: `tc-${workerName}-${callNumber}`,
            type: "function",
            function: {
              name: "write_file",
              arguments: JSON.stringify({
                path: `${workerName}-only.txt`,
                content: `${workerName} ok\n`,
              }),
            },
          },
        ],
      };
    }
    return {
      toolCalls: [
        {
          id: `tc-done-${workerName}-${callNumber}`,
          type: "function",
          function: {
            name: "finish_task",
            arguments: JSON.stringify({ summary: `${workerName} done` }),
          },
        },
      ],
    };
  });

  const env = { ...process.env, MAGPIE_BRIDGE_DATA_DIR: dataDir };
  let swarmId = null;
  let releaseLock;
  let releaseRetryCleanup;

  try {
    const started = await startMagpieSwarm(
      {
        title: "Lock retry race + auto-finalize test",
        workspaceRoot: repoDir,
        model: LIVE_TEST_MODEL_ID,
        endpoint: "chat",
        allowWrite: true,
        isolatedWorktree: true,
        autoMergeWorktrees: true,
        inheritWorkspaceRules: false,
        background: false,
        configOverrides: { baseUrl: gateway.baseUrl, apiKey: "mock-key" },
        workers: [
          { name: "w1", role: "author", task: "Write w1-only.txt.", allowWrite: true, isolatedWorktree: true },
          { name: "w2", role: "author", task: "Write w2-only.txt.", allowWrite: true, isolatedWorktree: true },
        ],
      },
      env,
    );
    swarmId = started.swarmId;

    // Swarm failed because w2 failed; autoMergeWorktrees did not run yet
    assert.equal(started.snapshot.status, "failed");
    assert.equal(fs.existsSync(path.join(repoDir, "w1-only.txt")), false);

    const lockTarget = path.join(dataDir, "swarms", `${started.swarmId}.json.worktree-merge`);
    const lockGate = new Promise((resolve) => {
      releaseLock = resolve;
    });
    let notifyLockAcquired;
    const lockAcquired = new Promise((resolve) => {
      notifyLockAcquired = resolve;
    });
    const lockHolder = withJsonFileLock(lockTarget, async () => {
      notifyLockAcquired();
      await lockGate;
    });
    await lockAcquired;

    // Queue manual selective merge for w1 while lock is held
    const pendingMerge = mergeMagpieSwarmWorktrees(started.swarmId, env, { workers: ["w1"] });

    // Remove w2's worktree directory on disk so retryFailedWorkers treats it as stale
    // and awaits _cleanupWorktrees while live._retryInProgress === true and live.status === "failed".
    const w2Snap = started.snapshot.workers.find((w) => w.name === "w2");
    assert.ok(w2Snap?.worktreePath, "expected w2 to have a worktreePath before retry");
    await fsp.rm(w2Snap.worktreePath, { recursive: true, force: true });

    // Start retryFailedWorkers and hold it inside _cleanupWorktrees while _retryInProgress is true
    const retryCleanupGate = new Promise((resolve) => {
      releaseRetryCleanup = resolve;
    });
    let notifyRetryCleanupEntered;
    const retryCleanupEntered = new Promise((resolve) => {
      notifyRetryCleanupEntered = resolve;
    });
    const retryPromise = retryFailedWorkers(
      started.swarmId,
      {
        workers: ["w2"],
        _cleanupWorktrees: async ({ worktrees }) => {
          notifyRetryCleanupEntered();
          await retryCleanupGate;
          return { removed: worktrees.map((w) => w.worktreePath), errors: [] };
        },
      },
      env,
    );

    // Wait until retryFailedWorkers is blocked inside _cleanupWorktrees (status is still "failed", _retryInProgress is true)
    await retryCleanupEntered;

    // Release the merge lock: manual merge must reject specifically due to _retryInProgress under the lock
    releaseLock();
    await lockHolder;

    await assert.rejects(() => pendingMerge, /retry in progress/i);
    assert.equal(fs.existsSync(path.join(repoDir, "w1-only.txt")), false);

    releaseRetryCleanup();
    await retryPromise;

    // Wait for internal auto-finalization (autoMergeWorktrees: true) and runtime eviction to finish
    const finalSnap = await waitForSwarmStatus(started.swarmId, env, "completed");
    assert.equal(finalSnap.status, "completed");
    assert.equal(getActiveSwarmIds().includes(started.swarmId), false);
    assert.equal(finalSnap.worktreeMergeSummary?.ok, true);
    assert.equal(fs.existsSync(path.join(repoDir, "w1-only.txt")), true);
    assert.equal(fs.existsSync(path.join(repoDir, "w2-only.txt")), true);
  } finally {
    releaseLock?.();
    releaseRetryCleanup?.();
    await waitForSwarmInactive(swarmId, env);
    await gateway.close();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("mergeSwarmWorktrees combined rollback preserves deletion-before-copy ordering, directory mode restoration, and copy ownership", async () => {
  const { tmpRoot, repoDir, dataDir } = await initTempGitRepo("magpie-combined-rollback-");
  const origCopyFile = fsp.copyFile;
  const isPosix = process.platform !== "win32";

  try {
    // Seed a nested directory tree in main with custom POSIX directory modes
    const pkgDir = path.join(repoDir, "pkg");
    const subDir = path.join(pkgDir, "sub");
    const oldFile = path.join(subDir, "old.txt");
    await fsp.mkdir(subDir, { recursive: true });
    await fsp.writeFile(oldFile, "original nested content\n", "utf8");
    runGit(["add", "."], repoDir);
    runGit(["commit", "-m", "add pkg/sub/old.txt"], repoDir);
    const baseCommit = runGit(["rev-parse", "HEAD"], repoDir).trim();

    if (isPosix) {
      await fsp.chmod(pkgDir, 0o750);
      await fsp.chmod(subDir, 0o700);
    }

    const wt = await createWorkerWorktree({
      workspaceRoot: repoDir,
      swarmId: "swarm-combined-rollback",
      workerName: "w1",
      dataDir,
      baseCommit,
    });

    // Worker deletes pkg/sub/old.txt, replaces directory `pkg` with a regular file `pkg`,
    // and adds `z-raced.txt`.
    await fsp.rm(path.join(wt.worktreePath, "pkg"), { recursive: true, force: true });
    await fsp.writeFile(path.join(wt.worktreePath, "pkg"), "replacement file content\n", "utf8");
    const racedSrc = path.join(wt.worktreePath, "z-raced.txt");
    const racedDest = path.join(repoDir, "z-raced.txt");
    await fsp.writeFile(racedSrc, "worker z content\n", "utf8");

    // Inject a publish race right before copying staged bytes into `z-raced.txt`
    // (after deletion of `pkg/sub/old.txt`, pruning of `pkg/sub` & `pkg`, and replacement of `pkg` with a file).
    let raceInjected = false;
    fsp.copyFile = async (src, dest, ...rest) => {
      if (!raceInjected && path.resolve(String(dest)) === path.resolve(racedDest)) {
        // Confirm deletion-before-copy already replaced `pkg` directory with a regular file
        const pkgStatDuringApply = await fsp.lstat(pkgDir);
        assert.equal(pkgStatDuringApply.isFile(), true, "expected deletion-before-copy to replace pkg with a file");
        raceInjected = true;
        await fsp.writeFile(racedDest, "written by concurrent winner\n", "utf8");
        await fsp.rm(racedSrc, { force: true });
      }
      return origCopyFile.call(fsp, src, dest, ...rest);
    };

    await assert.rejects(
      () =>
        mergeSwarmWorktrees({
          workspaceRoot: repoDir,
          workers: [
            {
              name: "w1",
              worktreePath: wt.worktreePath,
              branch: wt.branch,
              baseCommit: wt.baseCommit,
              mainBaseCommit: baseCommit,
              dependsOn: [],
            },
          ],
        }),
      (err) => err?.code === "EEXIST",
    );

    assert.equal(raceInjected, true);

    // 1. Replacement file `pkg` was rolled back and `pkg/sub/old.txt` restored
    const restoredPkgStat = await fsp.lstat(pkgDir);
    const restoredSubStat = await fsp.lstat(subDir);
    assert.equal(restoredPkgStat.isDirectory(), true, "expected pkg to be restored as a directory");
    assert.equal(restoredSubStat.isDirectory(), true, "expected pkg/sub to be restored as a directory");
    assert.equal(await fsp.readFile(oldFile, "utf8"), "original nested content\n");

    // 2. Directory modes restored on POSIX
    if (isPosix) {
      assert.equal(restoredPkgStat.mode & 0o777, 0o750, "expected pkg mode 0o750 restored");
      assert.equal(restoredSubStat.mode & 0o777, 0o700, "expected pkg/sub mode 0o700 restored");
    }

    // 3. Copy ownership preserved: `z-raced.txt` created by concurrent winner was NOT deleted
    assert.equal(fs.existsSync(racedDest), true, "expected concurrently created z-raced.txt to be preserved");
    assert.equal(await fsp.readFile(racedDest, "utf8"), "written by concurrent winner\n");
  } finally {
    fsp.copyFile = origCopyFile;
    if (isPosix) {
      await fsp.chmod(path.join(repoDir, "pkg"), 0o755).catch(() => {});
      await fsp.chmod(path.join(repoDir, "pkg", "sub"), 0o755).catch(() => {});
    }
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

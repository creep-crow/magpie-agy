import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { mergeMagpieSwarmWorktrees, startMagpieSwarm } from "./swarm-engine.mjs";
import { createWorkerWorktree, mergeSwarmWorktrees } from "./worktree-manager.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SWARM_ENGINE_URL = pathToFileURL(path.join(__dirname, "swarm-engine.mjs")).href;
const LIVE_TEST_MODEL_ID = "openai/mock-concurrent-merge";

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

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { getMetadataIndexPath } from "./metadata-index.mjs";
import {
  _swarmPersistInternals,
  getMagpieSwarmDeltaSnapshot,
  getMagpieSwarmLiveMeta,
  listMagpieSwarms,
  stopMagpieSwarm,
} from "./swarm-engine.mjs";

const execFileAsync = promisify(execFile);
const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));

const { DEFAULT_PROGRESS_PERSIST_INTERVAL_MS, activeSwarms, finalizeSwarmIfIdle, schedulePersist } =
  _swarmPersistInternals;

async function withTempEnv(fn) {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-throttle-test-"));
  const env = { ...process.env, PLUGIN_DATA: tmpDir };
  try {
    await fn({ tmpDir, env });
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
}

async function assertNoTmpFiles(dir) {
  let entries = [];
  try {
    entries = await fsp.readdir(dir);
  } catch {
    return;
  }
  const tmpFiles = entries.filter((name) => name.endsWith(".tmp"));
  assert.deepEqual(tmpFiles, [], `Expected no .tmp files in ${dir}, found: ${tmpFiles.join(", ")}`);
}

function createMockRuntime({ tmpDir, env, swarmId, persistThrottleMs = 200, workers }) {
  const swarmsDir = path.join(tmpDir, "swarms");
  const nowIso = new Date().toISOString();
  const workerList = workers || [
    {
      name: "w1",
      role: "author",
      phase: 0,
      dependsOn: [],
      status: "working",
      model: "openai/gpt-5",
      allowWrite: false,
      allowShell: false,
      isolatedWorktree: false,
      worktreePath: null,
      branch: null,
      baseCommit: null,
      protocolsUsed: [],
      stepsExecuted: 0,
      wakeups: 0,
      filesRead: [],
      filesModified: [],
      verifyResult: null,
      tokens: { prompt: 0, completion: 0 },
      lastSummary: "",
      error: null,
      inbox: [],
      queuedInScheduler: false,
    },
  ];
  return {
    swarmId,
    title: `Test Swarm ${swarmId}`,
    status: "running",
    revision: 1,
    workspaceRoot: tmpDir,
    dataDir: tmpDir,
    filePath: path.join(swarmsDir, `${swarmId}.json`),
    env,
    createdAt: nowIso,
    updatedAt: nowIso,
    startedAtMs: Date.now(),
    finalWallTimeMs: null,
    board: [
      {
        seq: 1,
        timestamp: nowIso,
        from: "coordinator",
        to: ["@all"],
        kind: "brief",
        text: "Initial brief",
      },
    ],
    workers: workerList,
    workerMap: new Map(workerList.map((w) => [w.name, w])),
    worktreesCleanedUp: false,
    worktreeCleanupErrors: [],
    worktreeMergeSummary: null,
    autoMergeWorktrees: false,
    queue: [],
    runningCount: 0,
    abortController: new AbortController(),
    completionPromise: Promise.resolve(),
    completionSettled: false,
    resolveCompletion: null,
    persistThrottleMs,
    _persistDirty: false,
    _persistForceIndex: false,
    _persistInFlight: null,
    _persistTimer: null,
    _lastPersistAtMs: 0,
    _lastIndexedSummary: null,
  };
}

function trackDiskWrites(swarmId) {
  const origWriteFile = fsp.writeFile;
  const counts = { snapshotWrites: 0, indexWrites: 0 };
  fsp.writeFile = async function trackedWriteFile(filePath, ...rest) {
    if (typeof filePath === "string") {
      const base = path.basename(filePath);
      if (base.startsWith(`${swarmId}.json`)) {
        counts.snapshotWrites++;
      } else if (base.startsWith(".swarms-index.json")) {
        counts.indexWrites++;
      }
    }
    return origWriteFile.call(this, filePath, ...rest);
  };
  return {
    counts,
    restore() {
      fsp.writeFile = origWriteFile;
    },
  };
}

describe("Swarm progress persistence throttling and unchanged index write skipping", () => {
  it("defaults progress throttle interval to 1000 ms", () => {
    assert.equal(DEFAULT_PROGRESS_PERSIST_INTERVAL_MS, 1000);
  });

  it("coalesces 20 rapid throttled progress calls into <=2 snapshot writes and 0 redundant index rewrites while keeping live meta fresh", async () => {
    await withTempEnv(async ({ tmpDir, env }) => {
      const swarmId = "swarm_throttle_burst";
      const runtime = createMockRuntime({ tmpDir, env, swarmId, persistThrottleMs: 120 });
      activeSwarms.set(swarmId, runtime);

      try {
        // Initial creation write (immediate) -> persists snapshot + index
        await schedulePersist(runtime);
        assert.ok(runtime._lastIndexedSummary, "Expected initial persist to record _lastIndexedSummary");
        const initialRev = runtime.revision;

        const tracker = trackDiskWrites(swarmId);
        try {
          // 20 rapid throttled progress ticks within one interval
          for (let i = 1; i <= 20; i++) {
            runtime.workers[0].stepsExecuted = i;
            runtime.workers[0].tokens.prompt = i * 100;
            schedulePersist(runtime, { throttled: true });

            // Requirement 2: revision and updatedAt stay synchronously fresh in memory
            const meta = getMagpieSwarmLiveMeta(swarmId, env);
            assert.equal(meta.revision, initialRev + i);
            assert.equal(meta.updatedAt, runtime.updatedAt);
          }

          const delta = getMagpieSwarmDeltaSnapshot(swarmId, 0, env);
          assert.equal(delta.revision, initialRev + 20);
          assert.equal(delta.delta.workers[0].stepsExecuted, 20);

          // Wait for the single trailing throttle timer to fire and complete
          await new Promise((resolve) => setTimeout(resolve, 180));
          if (runtime._persistInFlight) {
            await runtime._persistInFlight;
          }

          assert.ok(
            tracker.counts.snapshotWrites >= 1 && tracker.counts.snapshotWrites <= 2,
            `Expected 1..2 coalesced snapshot writes, got ${tracker.counts.snapshotWrites}`,
          );
          assert.equal(
            tracker.counts.indexWrites,
            0,
            `Expected 0 redundant .swarms-index.json writes during progress burst, got ${tracker.counts.indexWrites}`,
          );

          // Verify latest progress actually landed on disk in <swarmId>.json
          const onDisk = JSON.parse(await fsp.readFile(runtime.filePath, "utf8"));
          assert.equal(onDisk.workers[0].stepsExecuted, 20);
          assert.equal(onDisk.revision, initialRev + 20);
        } finally {
          tracker.restore();
        }

        await assertNoTmpFiles(path.join(tmpDir, "swarms"));
        await assertNoTmpFiles(tmpDir);
      } finally {
        if (runtime._persistTimer) clearTimeout(runtime._persistTimer);
        activeSwarms.delete(swarmId);
      }
    });
  });

  it("cancels pending throttle timer and flushes snapshot + index immediately on finalizeSwarmIfIdle and stopMagpieSwarm", async () => {
    await withTempEnv(async ({ tmpDir, env }) => {
      const swarmsDir = path.join(tmpDir, "swarms");
      const indexPath = getMetadataIndexPath(swarmsDir);

      // Case 1: finalizeSwarmIfIdle
      const swarmId1 = "swarm_finalize_flush";
      const rt1 = createMockRuntime({ tmpDir, env, swarmId: swarmId1, persistThrottleMs: 10_000 });
      activeSwarms.set(swarmId1, rt1);
      try {
        await schedulePersist(rt1);
        rt1.workers[0].stepsExecuted = 7;
        schedulePersist(rt1, { throttled: true });
        assert.ok(rt1._persistTimer, "Expected pending throttle timer before finalizeSwarmIfIdle");

        rt1.workers[0].status = "done";
        await finalizeSwarmIfIdle(rt1);

        assert.equal(rt1._persistTimer, null, "Expected finalizeSwarmIfIdle to cancel pending timer");
        const diskSnap = JSON.parse(await fsp.readFile(rt1.filePath, "utf8"));
        assert.equal(diskSnap.status, "completed");
        assert.equal(diskSnap.workers[0].stepsExecuted, 7);

        const idxData = JSON.parse(await fsp.readFile(indexPath, "utf8"));
        const entry = idxData.entries[`${swarmId1}.json`];
        assert.equal(entry.status, "completed");
        assert.equal(entry.doneCount, 1);
        assert.equal(entry.updatedAt, rt1.updatedAt);
      } finally {
        if (rt1._persistTimer) clearTimeout(rt1._persistTimer);
        activeSwarms.delete(swarmId1);
      }

      // Case 2: stopMagpieSwarm
      const swarmId2 = "swarm_stop_flush";
      const rt2 = createMockRuntime({ tmpDir, env, swarmId: swarmId2, persistThrottleMs: 10_000 });
      activeSwarms.set(swarmId2, rt2);
      try {
        await schedulePersist(rt2);
        rt2.workers[0].stepsExecuted = 11;
        schedulePersist(rt2, { throttled: true });
        assert.ok(rt2._persistTimer, "Expected pending throttle timer before stopMagpieSwarm");

        const stoppedSnap = await stopMagpieSwarm(swarmId2, env);
        assert.equal(rt2._persistTimer, null, "Expected stopMagpieSwarm to cancel pending timer");
        assert.equal(stoppedSnap.status, "stopped");

        const diskSnap = JSON.parse(await fsp.readFile(rt2.filePath, "utf8"));
        assert.equal(diskSnap.status, "stopped");
        assert.equal(diskSnap.workers[0].stepsExecuted, 11);

        const idxData = JSON.parse(await fsp.readFile(indexPath, "utf8"));
        const entry = idxData.entries[`${swarmId2}.json`];
        assert.equal(entry.status, "stopped");
        assert.equal(entry.doneCount, 0);
        assert.equal(entry.updatedAt, rt2.updatedAt);
      } finally {
        if (rt2._persistTimer) clearTimeout(rt2._persistTimer);
        activeSwarms.delete(swarmId2);
      }

      await assertNoTmpFiles(swarmsDir);
      await assertNoTmpFiles(tmpDir);
    });
  });

  it("triggers swarmIndex.upsert immediately when boardCount, doneCount, or status changes", async () => {
    await withTempEnv(async ({ tmpDir, env }) => {
      const swarmId = "swarm_structural_changes";
      const runtime = createMockRuntime({ tmpDir, env, swarmId, persistThrottleMs: 5000 });
      activeSwarms.set(swarmId, runtime);

      try {
        await schedulePersist(runtime);
        const tracker = trackDiskWrites(swarmId);
        try {
          // 1. boardCount change -> immediate schedulePersist
          runtime.board.push({
            seq: 2,
            timestamp: new Date().toISOString(),
            from: "w1",
            to: ["@all"],
            kind: "message",
            text: "Progress update",
          });
          await schedulePersist(runtime);
          assert.equal(tracker.counts.indexWrites, 1, "boardCount change must upsert index");

          // 2. doneCount change -> even with throttled: true and minIntervalMs: 0, structural diff triggers upsert
          runtime.workers[0].status = "done";
          await schedulePersist(runtime, { throttled: true, minIntervalMs: 0 });
          assert.equal(tracker.counts.indexWrites, 2, "doneCount change must upsert index");

          // 3. status change -> terminal transition triggers upsert
          runtime.status = "completed";
          await schedulePersist(runtime, { throttled: true, minIntervalMs: 0 });
          assert.equal(tracker.counts.indexWrites, 3, "status change must upsert index");

          const idxData = JSON.parse(await fsp.readFile(getMetadataIndexPath(path.join(tmpDir, "swarms")), "utf8"));
          const entry = idxData.entries[`${swarmId}.json`];
          assert.equal(entry.boardCount, 2);
          assert.equal(entry.doneCount, 1);
          assert.equal(entry.status, "completed");
        } finally {
          tracker.restore();
        }
      } finally {
        if (runtime._persistTimer) clearTimeout(runtime._persistTimer);
        activeSwarms.delete(swarmId);
      }
    });
  });

  it("listMagpieSwarms returns fresh updatedAt and worker counts for active swarm whose progress skipped index rewrites", async () => {
    await withTempEnv(async ({ tmpDir, env }) => {
      const swarmId = "swarm_live_overlay";
      const runtime = createMockRuntime({ tmpDir, env, swarmId, persistThrottleMs: 5000 });
      activeSwarms.set(swarmId, runtime);

      try {
        await schedulePersist(runtime);
        const initialUpdatedAt = runtime.updatedAt;

        // Ensure a distinct ISO timestamp for the progress tick
        await new Promise((resolve) => setTimeout(resolve, 10));
        runtime.workers[0].stepsExecuted = 5;
        schedulePersist(runtime, { throttled: true });
        assert.notEqual(runtime.updatedAt, initialUpdatedAt);

        // Index on disk still has initialUpdatedAt (skipped rewrite)
        const idxData = JSON.parse(await fsp.readFile(getMetadataIndexPath(path.join(tmpDir, "swarms")), "utf8"));
        assert.equal(idxData.entries[`${swarmId}.json`].updatedAt, initialUpdatedAt);

        // listMagpieSwarms overlays live state from activeSwarms
        const listed = await listMagpieSwarms(env);
        const item = listed.find((s) => s.swarmId === swarmId);
        assert.ok(item, "Expected active swarm in listMagpieSwarms");
        assert.equal(item.updatedAt, runtime.updatedAt);
        assert.equal(item.workerCount, 1);
        assert.equal(item.doneCount, 0);
      } finally {
        if (runtime._persistTimer) clearTimeout(runtime._persistTimer);
        activeSwarms.delete(swarmId);
      }
    });
  });

  it("self-heals after simulated crash following a skipped index write without reading unchanged historical swarm files", async () => {
    await withTempEnv(async ({ tmpDir, env }) => {
      const swarmsDir = path.join(tmpDir, "swarms");
      await fsp.mkdir(swarmsDir, { recursive: true });

      // Seed 5 historical swarms and warm .swarms-index.json
      for (let i = 0; i < 5; i++) {
        const histId = `swarm_hist_${i}`;
        const ts = `2026-01-01T00:0${i}:00.000Z`;
        await fsp.writeFile(
          path.join(swarmsDir, `${histId}.json`),
          JSON.stringify({
            swarmId: histId,
            title: `Historical ${i}`,
            status: "completed",
            createdAt: ts,
            updatedAt: ts,
            workspaceRoot: tmpDir,
            board: [],
            workers: [{ name: "w1", status: "done" }],
          }),
          "utf8",
        );
      }
      await listMagpieSwarms(env);

      // Start a live swarm, persist initially (indexes it), then do a throttled snapshot write that skips index
      const swarmId = "swarm_crash_heal";
      const runtime = createMockRuntime({ tmpDir, env, swarmId, persistThrottleMs: 0 });
      activeSwarms.set(swarmId, runtime);
      let expectedUpdatedAt;
      try {
        await schedulePersist(runtime);
        await new Promise((resolve) => setTimeout(resolve, 15));
        runtime.workers[0].stepsExecuted = 9;
        // Throttled write with minIntervalMs: 0 writes <swarmId>.json immediately but skips .swarms-index.json
        await schedulePersist(runtime, { throttled: true, minIntervalMs: 0 });
        expectedUpdatedAt = runtime.updatedAt;
      } finally {
        if (runtime._persistTimer) clearTimeout(runtime._persistTimer);
        // Simulate abrupt process crash (activeSwarms lost, index still has stale stat/updatedAt for swarm_crash_heal)
        activeSwarms.delete(swarmId);
      }

      // Fresh child process calls listMagpieSwarms and tracks which .json files are read from disk
      const script = `
        import fsp from "node:fs/promises";
        import path from "node:path";
        import { listMagpieSwarms } from ${JSON.stringify(pathToFileURL(path.join(SCRIPTS_DIR, "swarm-engine.mjs")).href)};
        const filesRead = [];
        const origReadFile = fsp.readFile;
        fsp.readFile = async function(p, ...rest) {
          if (typeof p === "string" && p.endsWith(".json")) {
            filesRead.push(path.basename(p));
          }
          return origReadFile.call(this, p, ...rest);
        };
        const list = await listMagpieSwarms(process.env);
        console.log(JSON.stringify({ list, filesRead }));
      `;
      const { stdout } = await execFileAsync(process.execPath, ["--input-type=module", "-e", script], {
        env,
      });
      const { list, filesRead } = JSON.parse(stdout.trim());

      const healed = list.find((s) => s.swarmId === swarmId);
      assert.ok(healed, "Expected crashed swarm to appear in fresh listMagpieSwarms");
      assert.equal(healed.updatedAt, expectedUpdatedAt, "Expected self-healed updatedAt from disk snapshot");

      // Must read the changed swarm file, and must NOT read any of the 5 unchanged historical swarm files
      assert.ok(filesRead.includes(`${swarmId}.json`), `Expected ${swarmId}.json to be re-read on self-heal`);
      for (let i = 0; i < 5; i++) {
        assert.ok(
          !filesRead.includes(`swarm_hist_${i}.json`),
          `Expected unchanged swarm_hist_${i}.json NOT to be read, got reads: ${filesRead.join(", ")}`,
        );
      }

      await assertNoTmpFiles(swarmsDir);
      await assertNoTmpFiles(tmpDir);
    });
  });
});

describe("Unified swarm live metadata and delta snapshot builders", () => {
  it("deep-clones stagingConflicts and normalizes tokens across live and recent-terminal delta snapshots", async () => {
    await withTempEnv(async ({ tmpDir, env }) => {
      const swarmId = "swarm_delta_clone_norm";
      const runtime = createMockRuntime({
        tmpDir,
        env,
        swarmId,
        persistThrottleMs: 10_000,
        workers: [
          {
            name: "w1",
            role: "author",
            phase: 0,
            status: "working",
            model: "openai/gpt-5",
            allowWrite: true,
            allowShell: false,
            isolatedWorktree: true,
            worktreePath: null,
            branch: null,
            baseCommit: null,
            stepsExecuted: 3,
            wakeups: 1,
            verifyResult: null,
            // Intentionally omit dependsOn, filesRead, filesModified, and tokens to test hardening & normalization
            lastSummary: "done",
            error: null,
            stagingConflicts: [{ path: "shared.txt", workers: ["left", "right"], reason: "overlap" }],
            inbox: [],
            queuedInScheduler: false,
          },
        ],
      });
      activeSwarms.set(swarmId, runtime);

      try {
        // Live path handles missing optional worker arrays and normalizes missing tokens
        const liveMeta = getMagpieSwarmLiveMeta(swarmId, env);
        assert.equal(liveMeta.swarmId, swarmId);
        assert.equal(liveMeta.boardLength, 1);
        assert.equal(liveMeta.firstBoardSeq, 1);
        assert.equal(liveMeta.lastBoardSeq, 1);

        const liveDelta = getMagpieSwarmDeltaSnapshot(swarmId, 0, env);
        assert.ok(liveDelta);
        assert.deepEqual(liveDelta.delta.workers[0].dependsOn, []);
        assert.deepEqual(liveDelta.delta.workers[0].filesRead, []);
        assert.deepEqual(liveDelta.delta.workers[0].filesModified, []);
        assert.deepEqual(liveDelta.delta.workers[0].tokens, {
          prompt: 0,
          completion: 0,
          total: 0,
          cached: 0,
          cacheWrite: 0,
          reasoning: 0,
          estimatedCostUsd: null,
          reportedUsageCalls: 0,
          missingUsageCalls: 0,
          unpricedCalls: 0,
          failedAttemptUsage: {
            attempts: 0,
            promptTokens: 0,
            completionTokens: 0,
            totalTokens: 0,
            cachedTokens: 0,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
            estimatedCostUsd: null,
            missingUsageCalls: 0,
            unpricedCalls: 0,
          },
        });

        // Finalize and evict runtime into recentTerminalSnapshots
        runtime.workers[0].status = "done";
        runtime.workers[0].tokens = { prompt: 150, completion: 50 };
        await finalizeSwarmIfIdle(runtime);
        assert.equal(activeSwarms.has(swarmId), false, "Expected finalized swarm to be evicted from activeSwarms");

        const recentMeta = getMagpieSwarmLiveMeta(swarmId, env);
        assert.ok(recentMeta, "Expected recentTerminalSnapshots to serve metadata after eviction");
        assert.equal(recentMeta.status, "completed");
        assert.equal(recentMeta.canRetryLive, false);
        assert.equal(recentMeta.boardLength, 1);

        const recentDelta1 = getMagpieSwarmDeltaSnapshot(swarmId, 0, env);
        assert.ok(recentDelta1, "Expected recentTerminalSnapshots to serve delta after eviction");
        assert.equal(recentDelta1.delta.status, "completed");
        assert.equal(recentDelta1.delta.workers[0].tokens.prompt, 150);
        assert.equal(recentDelta1.delta.workers[0].tokens.completion, 50);
        assert.equal(recentDelta1.delta.workers[0].tokens.total, 200);
        assert.equal(recentDelta1.delta.workers[0].tokens.cached, 0);
        assert.equal(recentDelta1.delta.workers[0].tokens.estimatedCostUsd, null);
        assert.ok(recentDelta1.delta.workers[0].tokens.failedAttemptUsage);

        // Mutate returned stagingConflicts deeply and verify cached snapshot is unaffected
        assert.deepEqual(recentDelta1.delta.workers[0].stagingConflicts, [
          { path: "shared.txt", workers: ["left", "right"], reason: "overlap" },
        ]);
        recentDelta1.delta.workers[0].stagingConflicts[0].path = "mutated.txt";
        recentDelta1.delta.workers[0].stagingConflicts[0].workers.push("mutated-worker");

        const recentDelta2 = getMagpieSwarmDeltaSnapshot(swarmId, 0, env);
        assert.deepEqual(recentDelta2.delta.workers[0].stagingConflicts, [
          { path: "shared.txt", workers: ["left", "right"], reason: "overlap" },
        ]);
      } finally {
        if (runtime._persistTimer) clearTimeout(runtime._persistTimer);
        activeSwarms.delete(swarmId);
      }
    });
  });

  it("enforces invalid swarmId, out-of-range sinceSeq, and trim-gap cursor validation on live and recent-terminal paths", async () => {
    await withTempEnv(async ({ tmpDir, env }) => {
      assert.equal(getMagpieSwarmLiveMeta("", env), null);
      assert.equal(getMagpieSwarmLiveMeta("../escape", env), null);
      assert.equal(getMagpieSwarmDeltaSnapshot("", 0, env), null);
      assert.equal(getMagpieSwarmDeltaSnapshot("../escape", 0, env), null);

      const swarmId = "swarm_delta_cursor_bounds";
      const runtime = createMockRuntime({ tmpDir, env, swarmId, persistThrottleMs: 10_000 });
      const nowIso = new Date().toISOString();
      // Simulate trimmed board starting at seq 5
      runtime.board = [
        { seq: 5, timestamp: nowIso, from: "w1", to: ["@all"], kind: "status", text: "msg 5" },
        { seq: 6, timestamp: nowIso, from: "w1", to: ["@all"], kind: "status", text: "msg 6" },
      ];
      activeSwarms.set(swarmId, runtime);

      try {
        for (const phase of ["live", "recent"]) {
          if (phase === "recent") {
            runtime.workers[0].status = "done";
            await finalizeSwarmIfIdle(runtime);
            assert.equal(activeSwarms.has(swarmId), false);
          }

          const meta = getMagpieSwarmLiveMeta(swarmId, env);
          assert.equal(meta.boardLength, 2);
          assert.equal(meta.firstBoardSeq, 5);
          assert.equal(meta.lastBoardSeq, 6);

          // Invalid cursors
          assert.equal(getMagpieSwarmDeltaSnapshot(swarmId, -1, env), null);
          assert.equal(getMagpieSwarmDeltaSnapshot(swarmId, 1.5, env), null);
          assert.equal(getMagpieSwarmDeltaSnapshot(swarmId, 7, env), null);
          // Trim gap: firstBoardSeq (5) > sinceSeq (3) + 1
          assert.equal(getMagpieSwarmDeltaSnapshot(swarmId, 3, env), null);

          // Valid cursors: 0, 4 (adjacent to firstBoardSeq 5), 5, and 6
          const fromZero = getMagpieSwarmDeltaSnapshot(swarmId, 0, env);
          assert.equal(fromZero.delta.boardDelta.length, 2);
          const fromFour = getMagpieSwarmDeltaSnapshot(swarmId, 4, env);
          assert.equal(fromFour.delta.boardDelta.length, 2);
          const fromFive = getMagpieSwarmDeltaSnapshot(swarmId, 5, env);
          assert.deepEqual(
            fromFive.delta.boardDelta.map((m) => m.seq),
            [6],
          );
          const fromSix = getMagpieSwarmDeltaSnapshot(swarmId, 6, env);
          assert.deepEqual(fromSix.delta.boardDelta, []);
        }
      } finally {
        if (runtime._persistTimer) clearTimeout(runtime._persistTimer);
        activeSwarms.delete(swarmId);
      }
    });
  });
});

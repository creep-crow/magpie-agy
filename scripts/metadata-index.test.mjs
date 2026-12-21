import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { clearSavedAgent, listSavedAgents, loadSavedAgent } from "./agent-loop.mjs";
import { clearStoredSession, listStoredSessions, loadSessionHistory, saveSessionHistory } from "./magpie-client.mjs";
import { createMetadataIndex, getMetadataIndexPath, isRecordJsonFile } from "./metadata-index.mjs";
import { getMagpieSwarmSnapshot, listMagpieSwarms, postToMagpieSwarm, stopMagpieSwarm } from "./swarm-engine.mjs";

const execFileAsync = promisify(execFile);
const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));

async function withTempEnv(fn) {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-idx-test-"));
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

async function trackJsonReads(fn) {
  const filesRead = [];
  const origReadFile = fsp.readFile;
  fsp.readFile = async function trackedReadFile(p, ...rest) {
    if (typeof p === "string" && p.endsWith(".json")) {
      filesRead.push(path.basename(p));
    }
    return origReadFile.call(this, p, ...rest);
  };
  try {
    const result = await fn();
    return { result, filesRead };
  } finally {
    fsp.readFile = origReadFile;
  }
}

async function trackStatCalls(fn) {
  const syncPaths = [];
  const asyncPaths = [];
  const origStatSync = fs.statSync;
  const origFspStat = fsp.stat;
  fs.statSync = function trackedStatSync(p, ...rest) {
    syncPaths.push(String(p));
    return origStatSync.call(this, p, ...rest);
  };
  fsp.stat = function trackedFspStat(p, ...rest) {
    asyncPaths.push(String(p));
    return origFspStat.call(this, p, ...rest);
  };
  try {
    const result = await fn();
    return { result, syncPaths, asyncPaths };
  } finally {
    fs.statSync = origStatSync;
    fsp.stat = origFspStat;
  }
}

describe("Atomic metadata index for list endpoints", () => {
  it("preserves exact fields, defaults, sort order, and full-record reads for swarms, agents, and sessions", async () => {
    await withTempEnv(async ({ tmpDir, env }) => {
      const swarmsDir = path.join(tmpDir, "swarms");
      const agentsDir = path.join(tmpDir, "agents");
      const sessionsDir = path.join(tmpDir, "sessions");
      await Promise.all([
        fsp.mkdir(swarmsDir, { recursive: true }),
        fsp.mkdir(agentsDir, { recursive: true }),
        fsp.mkdir(sessionsDir, { recursive: true }),
      ]);

      // Seed 2 swarms (including default-field edge cases)
      const swarmOld = {
        swarmId: "swarm_old",
        title: "Old Swarm",
        status: "completed",
        workspaceRoot: "/repo/a",
        createdAt: "2026-01-01T10:00:00.000Z",
        updatedAt: "2026-01-01T10:05:00.000Z",
        board: [
          { seq: 1, text: "hello" },
          { seq: 2, text: "world" },
        ],
        workers: [
          { name: "w1", status: "done" },
          { name: "w2", status: "failed" },
        ],
      };
      const swarmNew = {
        swarmId: "swarm_new",
        updatedAt: "2026-02-01T10:00:00.000Z",
        // intentionally omit title, status, workers, board, createdAt, workspaceRoot
      };
      await fsp.writeFile(path.join(swarmsDir, "swarm_old.json"), JSON.stringify(swarmOld));
      await fsp.writeFile(path.join(swarmsDir, "swarm_new.json"), JSON.stringify(swarmNew));

      const swarms = await listMagpieSwarms(env);
      assert.deepEqual(swarms, [
        {
          swarmId: "swarm_new",
          title: "swarm_new",
          status: "unknown",
          workerCount: 0,
          doneCount: 0,
          boardCount: 0,
          createdAt: null,
          updatedAt: "2026-02-01T10:00:00.000Z",
          workspaceRoot: "",
        },
        {
          swarmId: "swarm_old",
          title: "Old Swarm",
          status: "completed",
          workerCount: 2,
          doneCount: 1,
          boardCount: 2,
          createdAt: "2026-01-01T10:00:00.000Z",
          updatedAt: "2026-01-01T10:05:00.000Z",
          workspaceRoot: "/repo/a",
        },
      ]);

      // Verify full snapshot still loads untouched
      const snap = await getMagpieSwarmSnapshot("swarm_old", env);
      assert.equal(snap.board.length, 2);
      assert.equal(snap.workers.length, 2);

      // Verify swarm index stores only the 9 summary fields outside swarms/
      const swarmIdx = JSON.parse(await fsp.readFile(getMetadataIndexPath(swarmsDir), "utf8"));
      assert.equal(Object.keys(swarmIdx.entries["swarm_old.json"]).length, 9);
      assert.equal(swarmIdx.entries["swarm_old.json"].board, undefined);
      await assertNoTmpFiles(swarmsDir);
      await assertNoTmpFiles(tmpDir);

      // Seed 2 agents
      const agentOld = {
        agentId: "ag_old",
        model: "openai/gpt-5.4",
        provider: "openai",
        workspaceRoot: "/repo/a",
        allowWrite: true,
        allowShell: false,
        turnsExecuted: 3,
        messages: [
          { role: "user", content: "hi" },
          { role: "assistant", content: "ok" },
        ],
        filesRead: ["a.mjs", "b.mjs"],
        filesModified: ["a.mjs"],
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-02T00:00:00.000Z",
        lastSummary: "Done",
      };
      const agentNew = {
        createdAt: "2026-02-01T00:00:00.000Z",
        messages: [],
      };
      await fsp.writeFile(path.join(agentsDir, "ag_old.json"), JSON.stringify(agentOld));
      await fsp.writeFile(path.join(agentsDir, "ag_new.json"), JSON.stringify(agentNew));

      const agents = await listSavedAgents(env);
      assert.deepEqual(agents, [
        {
          agentId: "ag_new",
          model: "unknown",
          provider: "unknown",
          workspaceRoot: "",
          allowWrite: false,
          allowShell: false,
          turnsExecuted: 1,
          messageCount: 0,
          filesReadCount: 0,
          filesModifiedCount: 0,
          createdAt: "2026-02-01T00:00:00.000Z",
          updatedAt: null,
          lastSummary: "",
        },
        {
          agentId: "ag_old",
          model: "openai/gpt-5.4",
          provider: "openai",
          workspaceRoot: "/repo/a",
          allowWrite: true,
          allowShell: false,
          turnsExecuted: 3,
          messageCount: 2,
          filesReadCount: 2,
          filesModifiedCount: 1,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-02T00:00:00.000Z",
          lastSummary: "Done",
        },
      ]);

      const loadedAgent = await loadSavedAgent("ag_old", env);
      assert.equal(loadedAgent.messages.length, 2);

      const agentIdx = JSON.parse(await fsp.readFile(getMetadataIndexPath(agentsDir), "utf8"));
      assert.equal(Object.keys(agentIdx.entries["ag_old.json"]).length, 13);
      assert.equal(agentIdx.entries["ag_old.json"].messages, undefined);
      await assertNoTmpFiles(agentsDir);
      await assertNoTmpFiles(tmpDir);

      // Seed 2 sessions
      await saveSessionHistory(
        "sess_old",
        "openai/gpt-5.4",
        [
          { role: "user", content: "q1" },
          { role: "assistant", content: "a1" },
        ],
        env,
      );
      await new Promise((r) => setTimeout(r, 15));
      await saveSessionHistory(
        "sess_new",
        "anthropic/claude-sonnet-4",
        [
          { role: "user", content: "q1" },
          { role: "assistant", content: "a1" },
          { role: "user", content: "q2" },
          { role: "assistant", content: "a2" },
        ],
        env,
      );

      const sessions = await listStoredSessions(env);
      assert.equal(sessions.length, 2);
      assert.equal(sessions[0].sessionId, "sess_new");
      assert.equal(sessions[0].lastModel, "anthropic/claude-sonnet-4");
      assert.equal(sessions[0].turns, 2);
      assert.equal(sessions[1].sessionId, "sess_old");
      assert.equal(sessions[1].turns, 1);

      const loadedSession = await loadSessionHistory("sess_new", env);
      assert.equal(loadedSession.messages.length, 4);

      const sessionIdx = JSON.parse(await fsp.readFile(getMetadataIndexPath(sessionsDir), "utf8"));
      assert.equal(Object.keys(sessionIdx.entries["sess_new.json"]).length, 4);
      assert.equal(sessionIdx.entries["sess_new.json"].messages, undefined);
      await assertNoTmpFiles(sessionsDir);
      await assertNoTmpFiles(tmpDir);
    });
  });

  it("does not read individual history files when index.json is warm or cold-loaded from valid index", async () => {
    await withTempEnv(async ({ tmpDir, env }) => {
      const swarmsDir = path.join(tmpDir, "swarms");
      const agentsDir = path.join(tmpDir, "agents");
      await Promise.all([fsp.mkdir(swarmsDir, { recursive: true }), fsp.mkdir(agentsDir, { recursive: true })]);

      for (let i = 0; i < 5; i++) {
        await fsp.writeFile(
          path.join(swarmsDir, `swarm_${i}.json`),
          JSON.stringify({
            swarmId: `swarm_${i}`,
            title: `Swarm ${i}`,
            status: "completed",
            createdAt: `2026-01-0${i + 1}T00:00:00.000Z`,
            updatedAt: `2026-01-0${i + 1}T00:00:00.000Z`,
            board: [],
            workers: [],
          }),
        );
        await fsp.writeFile(
          path.join(agentsDir, `ag_${i}.json`),
          JSON.stringify({
            agentId: `ag_${i}`,
            model: "openai/gpt-5.4",
            updatedAt: `2026-01-0${i + 1}T00:00:00.000Z`,
            messages: [],
          }),
        );
        await saveSessionHistory(
          `sess_${i}`,
          "openai/gpt-5.4",
          [
            { role: "user", content: "u" },
            { role: "assistant", content: "a" },
          ],
          env,
        );
      }

      // First call builds swarms and agents indexes (sessions index already maintained by saveSessionHistory)
      await listMagpieSwarms(env);
      await listSavedAgents(env);
      await listStoredSessions(env);

      // Warm cache: 0 JSON files read from disk
      const warmSwarms = await trackJsonReads(() => listMagpieSwarms(env));
      const warmAgents = await trackJsonReads(() => listSavedAgents(env));
      const warmSessions = await trackJsonReads(() => listStoredSessions(env));
      assert.equal(warmSwarms.result.length, 5);
      assert.equal(warmAgents.result.length, 5);
      assert.equal(warmSessions.result.length, 5);
      assert.deepEqual(warmSwarms.filesRead, []);
      assert.deepEqual(warmAgents.filesRead, []);
      assert.deepEqual(warmSessions.filesRead, []);

      // Simulate cold start (bump mtime of external index files so cache misses and reloads index only)
      for (const sub of ["swarms", "agents", "sessions"]) {
        const idxPath = getMetadataIndexPath(path.join(tmpDir, sub));
        const st = await fsp.stat(idxPath);
        const bumped = new Date(st.mtimeMs + 2000);
        await fsp.utimes(idxPath, bumped, bumped);
      }

      const coldSwarms = await trackJsonReads(() => listMagpieSwarms(env));
      const coldAgents = await trackJsonReads(() => listSavedAgents(env));
      const coldSessions = await trackJsonReads(() => listStoredSessions(env));
      assert.deepEqual(coldSwarms.filesRead, [path.basename(getMetadataIndexPath(swarmsDir))]);
      assert.deepEqual(coldAgents.filesRead, [path.basename(getMetadataIndexPath(agentsDir))]);
      assert.deepEqual(coldSessions.filesRead, [path.basename(getMetadataIndexPath(path.join(tmpDir, "sessions")))]);
    });
  });

  it("self-heals when index.json is deleted, corrupted, or when files are added/removed externally", async () => {
    await withTempEnv(async ({ tmpDir, env }) => {
      const swarmsDir = path.join(tmpDir, "swarms");
      await fsp.mkdir(swarmsDir, { recursive: true });
      await fsp.writeFile(
        path.join(swarmsDir, "swarm_1.json"),
        JSON.stringify({
          swarmId: "swarm_1",
          title: "One",
          status: "completed",
          createdAt: "2026-01-01T00:00:00.000Z",
          workers: [],
          board: [],
        }),
      );

      assert.equal((await listMagpieSwarms(env)).length, 1);

      const swarmIdxPath = getMetadataIndexPath(swarmsDir);

      // 1. Delete index file -> rebuilds automatically
      await fsp.rm(swarmIdxPath);
      assert.equal((await listMagpieSwarms(env)).length, 1);
      await fsp.access(swarmIdxPath);

      // 2. Corrupt index file -> rebuilds automatically without throwing
      await fsp.writeFile(swarmIdxPath, "{corrupt-json", "utf8");
      assert.equal((await listMagpieSwarms(env)).length, 1);

      // 3. Add raw .json fixture directly on disk -> detects mismatch and rebuilds
      await fsp.writeFile(
        path.join(swarmsDir, "swarm_2.json"),
        JSON.stringify({
          swarmId: "swarm_2",
          title: "Two",
          status: "completed",
          createdAt: "2026-01-02T00:00:00.000Z",
          workers: [],
          board: [],
        }),
      );
      const afterAdd = await listMagpieSwarms(env);
      assert.equal(afterAdd.length, 2);
      assert.equal(afterAdd[0].swarmId, "swarm_2");

      // 4. Delete raw .json fixture directly on disk -> detects mismatch and rebuilds
      await fsp.rm(path.join(swarmsDir, "swarm_1.json"));
      const afterDel = await listMagpieSwarms(env);
      assert.equal(afterDel.length, 1);
      assert.equal(afterDel[0].swarmId, "swarm_2");

      // 5. Malformed record .json file is ignored and does not trigger infinite rebuilds
      await fsp.writeFile(path.join(swarmsDir, "broken.json"), "not valid json", "utf8");
      const withBroken = await listMagpieSwarms(env);
      assert.equal(withBroken.length, 1);
      const secondRead = await trackJsonReads(() => listMagpieSwarms(env));
      assert.equal(secondRead.result.length, 1);
      assert.deepEqual(secondRead.filesRead, []);
    });
  });

  it("updates index atomically on swarm post/stop, agent clear, and session clear", async () => {
    await withTempEnv(async ({ tmpDir, env }) => {
      // Swarm disk fallback updates: postToMagpieSwarm & stopMagpieSwarm
      const swarmsDir = path.join(tmpDir, "swarms");
      await fsp.mkdir(swarmsDir, { recursive: true });
      await fsp.writeFile(
        path.join(swarmsDir, "swarm_disk.json"),
        JSON.stringify({
          swarmId: "swarm_disk",
          title: "Disk Swarm",
          status: "running",
          workspaceRoot: "/repo",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          board: [],
          workers: [{ name: "author", status: "working" }],
        }),
      );
      const afterInitialList = await listMagpieSwarms(env);
      assert.equal(afterInitialList[0].status, "stopped");
      assert.equal(afterInitialList[0].boardCount, 1);

      await postToMagpieSwarm("swarm_disk", { text: "Hello worker" }, env);
      let swarms = await listMagpieSwarms(env);
      assert.equal(swarms[0].status, "stopped");
      assert.equal(swarms[0].boardCount, 2);
      await assertNoTmpFiles(swarmsDir);

      await stopMagpieSwarm("swarm_disk", env);
      swarms = await listMagpieSwarms(env);
      assert.equal(swarms[0].status, "stopped");
      assert.equal(swarms[0].boardCount, 3);
      await assertNoTmpFiles(swarmsDir);

      // Agent single clear and wildcard clear
      const agentsDir = path.join(tmpDir, "agents");
      await fsp.mkdir(agentsDir, { recursive: true });
      await fsp.writeFile(
        path.join(agentsDir, "ag_1.json"),
        JSON.stringify({ agentId: "ag_1", updatedAt: "2026-01-01T00:00:00.000Z", messages: [] }),
      );
      await fsp.writeFile(
        path.join(agentsDir, "ag_2.json"),
        JSON.stringify({ agentId: "ag_2", updatedAt: "2026-01-02T00:00:00.000Z", messages: [] }),
      );
      assert.equal((await listSavedAgents(env)).length, 2);

      await clearSavedAgent("ag_1", env);
      const afterSingleAgentClear = await listSavedAgents(env);
      assert.equal(afterSingleAgentClear.length, 1);
      assert.equal(afterSingleAgentClear[0].agentId, "ag_2");
      await assertNoTmpFiles(agentsDir);

      await clearSavedAgent("*", env);
      assert.deepEqual(await listSavedAgents(env), []);
      const remainingAgentFiles = await fsp.readdir(agentsDir);
      assert.deepEqual(remainingAgentFiles, []);

      // Session single clear and wildcard clear
      await saveSessionHistory(
        "s1",
        "openai/gpt-5.4",
        [
          { role: "user", content: "1" },
          { role: "assistant", content: "2" },
        ],
        env,
      );
      await saveSessionHistory(
        "s2",
        "openai/gpt-5.4",
        [
          { role: "user", content: "1" },
          { role: "assistant", content: "2" },
        ],
        env,
      );
      assert.equal((await listStoredSessions(env)).length, 2);

      await clearStoredSession("s1", env);
      const afterSingleSessClear = await listStoredSessions(env);
      assert.equal(afterSingleSessClear.length, 1);
      assert.equal(afterSingleSessClear[0].sessionId, "s2");

      await clearStoredSession("*", env);
      assert.deepEqual(await listStoredSessions(env), []);
    });
  });

  it("serializes concurrent mutations without dropping entries and respects listMagpieSwarms limit", async () => {
    await withTempEnv(async ({ tmpDir, env }) => {
      // 20 concurrent session saves
      await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          saveSessionHistory(
            `concurrent_${i}`,
            "openai/gpt-5.4",
            [
              { role: "user", content: `q${i}` },
              { role: "assistant", content: `a${i}` },
            ],
            env,
          ),
        ),
      );
      const sessions = await listStoredSessions(env);
      assert.equal(sessions.length, 20);
      await assertNoTmpFiles(path.join(tmpDir, "sessions"));

      // listMagpieSwarms limit option
      const swarmsDir = path.join(tmpDir, "swarms");
      await fsp.mkdir(swarmsDir, { recursive: true });
      for (let i = 0; i < 10; i++) {
        await fsp.writeFile(
          path.join(swarmsDir, `swarm_${i}.json`),
          JSON.stringify({
            swarmId: `swarm_${i}`,
            title: `Swarm ${i}`,
            status: "completed",
            createdAt: `2026-01-${String(i + 1).padStart(2, "0")}T00:00:00.000Z`,
            workers: [],
            board: [],
          }),
        );
      }
      const all = await listMagpieSwarms(env);
      assert.equal(all.length, 10);
      const top1 = await listMagpieSwarms(env, { limit: 1 });
      assert.equal(top1.length, 1);
      assert.equal(top1[0].swarmId, "swarm_9");
      const top3 = await listMagpieSwarms(env, { limit: 3 });
      assert.equal(top3.length, 3);
      assert.deepEqual(
        top3.map((s) => s.swarmId),
        ["swarm_9", "swarm_8", "swarm_7"],
      );
    });
  });

  it("reloads cached index when index.json is modified externally", async () => {
    await withTempEnv(async ({ tmpDir }) => {
      const dir = path.join(tmpDir, "custom");
      await fsp.mkdir(dir, { recursive: true });
      await fsp.writeFile(path.join(dir, "a.json"), JSON.stringify({ id: "a", label: "v1" }));

      const idx = createMetadataIndex({
        extractSummary: (raw) => (raw?.id ? { id: raw.id, label: raw.label } : null),
      });

      const first = await idx.list(dir);
      assert.deepEqual(first, [{ id: "a", label: "v1" }]);

      // Externally update index file with a different size & mtime (matching a.json stat)
      const idxPath = getMetadataIndexPath(dir);
      const aStat = await fsp.stat(path.join(dir, "a.json"));
      await fsp.writeFile(
        idxPath,
        JSON.stringify({
          version: 2,
          fileCount: 1,
          entries: { "a.json": { id: "a", label: "v2-updated-externally" } },
          fileStats: { "a.json": [aStat.mtimeMs, aStat.size, aStat.ctimeMs, aStat.ino] },
        }),
      );

      const second = await idx.list(dir);
      assert.deepEqual(second, [{ id: "a", label: "v2-updated-externally" }]);
    });
  });

  it("preserves records named 'index' across save, list, restart read, and delete without colliding with metadata index", async () => {
    await withTempEnv(async ({ tmpDir, env }) => {
      const sessionsDir = path.join(tmpDir, "sessions");
      const sessionsIdxPath = getMetadataIndexPath(sessionsDir);
      assert.notEqual(path.dirname(sessionsIdxPath), path.resolve(sessionsDir));

      // Exact regression scenario: save both "normal" and "index" with 2 messages each
      await saveSessionHistory(
        "normal",
        "openai/gpt-5.4",
        [
          { role: "user", content: "hello normal" },
          { role: "assistant", content: "hi normal" },
        ],
        env,
      );
      await new Promise((r) => setTimeout(r, 15));
      await saveSessionHistory(
        "index",
        "anthropic/claude-sonnet-4",
        [
          { role: "user", content: "hello index" },
          { role: "assistant", content: "hi index" },
        ],
        env,
      );

      // Immediate reads must preserve both sessions intact
      const normalLoaded = await loadSessionHistory("normal", env);
      const indexLoaded = await loadSessionHistory("index", env);
      assert.equal(normalLoaded.messages.length, 2);
      assert.equal(indexLoaded.messages.length, 2);
      assert.equal(indexLoaded.sessionId, "index");
      assert.equal(indexLoaded.messages[0].content, "hello index");

      // List must include both sessions
      const listed = await listStoredSessions(env);
      assert.deepEqual(
        listed.map((s) => ({ sessionId: s.sessionId, turns: s.turns, lastModel: s.lastModel })),
        [
          { sessionId: "index", turns: 1, lastModel: "anthropic/claude-sonnet-4" },
          { sessionId: "normal", turns: 1, lastModel: "openai/gpt-5.4" },
        ],
      );

      // Simulate a fresh process restart reading from the same PLUGIN_DATA
      const clientModuleUrl = new URL("./magpie-client.mjs", import.meta.url).href;
      const { stdout } = await execFileAsync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import { listStoredSessions, loadSessionHistory } from ${JSON.stringify(clientModuleUrl)};
           const list = await listStoredSessions(process.env);
           const normal = await loadSessionHistory("normal", process.env);
           const idx = await loadSessionHistory("index", process.env);
           console.log(JSON.stringify({ listIds: list.map(s => s.sessionId), normalLen: normal.messages.length, indexLen: idx.messages.length }));`,
        ],
        { cwd: SCRIPTS_DIR, env },
      );
      const restarted = JSON.parse(stdout.trim());
      assert.deepEqual(restarted, {
        listIds: ["index", "normal"],
        normalLen: 2,
        indexLen: 2,
      });

      // Single delete of "index" removes only "index" and keeps "normal" intact
      await clearStoredSession("index", env);
      assert.equal((await loadSessionHistory("index", env)).messages.length, 0);
      assert.equal((await loadSessionHistory("normal", env)).messages.length, 2);
      const afterDeleteIndex = await listStoredSessions(env);
      assert.deepEqual(
        afterDeleteIndex.map((s) => s.sessionId),
        ["normal"],
      );

      // Wildcard delete removes remaining sessions and external index file
      await clearStoredSession("*", env);
      assert.deepEqual(await listStoredSessions(env), []);
      await assert.rejects(() => fsp.access(sessionsIdxPath));
    });
  });

  it("remains compatible with pre-upgrade records named 'index' across sessions, agents, and swarms", async () => {
    await withTempEnv(async ({ tmpDir, env }) => {
      const sessionsDir = path.join(tmpDir, "sessions");
      const agentsDir = path.join(tmpDir, "agents");
      const swarmsDir = path.join(tmpDir, "swarms");
      await Promise.all([
        fsp.mkdir(sessionsDir, { recursive: true }),
        fsp.mkdir(agentsDir, { recursive: true }),
        fsp.mkdir(swarmsDir, { recursive: true }),
      ]);

      // Pre-upgrade raw files named index.json (with no metadata index files yet)
      await fsp.writeFile(
        path.join(sessionsDir, "index.json"),
        JSON.stringify({
          sessionId: "index",
          lastModel: "openai/gpt-5.4",
          updatedAt: "2026-01-01T00:00:00.000Z",
          messages: [
            { role: "user", content: "legacy q" },
            { role: "assistant", content: "legacy a" },
          ],
        }),
      );
      await fsp.writeFile(
        path.join(agentsDir, "index.json"),
        JSON.stringify({
          agentId: "index",
          model: "openai/gpt-5.4",
          updatedAt: "2026-01-01T00:00:00.000Z",
          messages: [{ role: "user", content: "legacy agent" }],
        }),
      );
      await fsp.writeFile(
        path.join(swarmsDir, "index.json"),
        JSON.stringify({
          swarmId: "index",
          title: "Legacy Index Swarm",
          status: "completed",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          workers: [],
          board: [{ seq: 1, text: "legacy board" }],
        }),
      );

      // Saving a new session before listing must rebuild index without clobbering sessions/index.json
      await saveSessionHistory(
        "after_upgrade",
        "openai/gpt-5.4",
        [
          { role: "user", content: "new q" },
          { role: "assistant", content: "new a" },
        ],
        env,
      );

      const sessions = await listStoredSessions(env);
      assert.deepEqual(sessions.map((s) => s.sessionId).sort(), ["after_upgrade", "index"]);
      assert.equal((await loadSessionHistory("index", env)).messages.length, 2);

      const agents = await listSavedAgents(env);
      assert.deepEqual(
        agents.map((a) => a.agentId),
        ["index"],
      );
      assert.equal((await loadSavedAgent("index", env)).messages.length, 1);

      const swarms = await listMagpieSwarms(env);
      assert.deepEqual(
        swarms.map((s) => s.swarmId),
        ["index"],
      );
      assert.equal((await getMagpieSwarmSnapshot("index", env)).board.length, 1);

      // Wildcard clearSavedAgent must remove agents/index.json and the external index
      await clearSavedAgent("*", env);
      assert.deepEqual(await listSavedAgents(env), []);
      assert.deepEqual(await fsp.readdir(agentsDir), []);
      await assert.rejects(() => fsp.access(getMetadataIndexPath(agentsDir)));
    });
  });

  it("does not exclude valid IDs containing '.tmp' from isRecordJsonFile or list endpoints", async () => {
    assert.equal(isRecordJsonFile("index.json"), true);
    assert.equal(isRecordJsonFile("foo.tmp.json"), true);
    assert.equal(isRecordJsonFile("my.tmp.session.json"), true);
    assert.equal(isRecordJsonFile(".tmp.json"), true);
    assert.equal(isRecordJsonFile("foo.json.12345.1.tmp"), false);
    assert.equal(isRecordJsonFile("scratch.tmp"), false);
    assert.equal(isRecordJsonFile("readme.txt"), false);

    await withTempEnv(async ({ tmpDir, env }) => {
      const sessionsDir = path.join(tmpDir, "sessions");
      const agentsDir = path.join(tmpDir, "agents");
      const swarmsDir = path.join(tmpDir, "swarms");
      await Promise.all([fsp.mkdir(agentsDir, { recursive: true }), fsp.mkdir(swarmsDir, { recursive: true })]);

      await saveSessionHistory(
        "sess.tmp.1",
        "openai/gpt-5.4",
        [
          { role: "user", content: "q" },
          { role: "assistant", content: "a" },
        ],
        env,
      );
      await saveSessionHistory(
        "my.tmp",
        "openai/gpt-5.4",
        [
          { role: "user", content: "q2" },
          { role: "assistant", content: "a2" },
        ],
        env,
      );

      // Also drop a stray atomic .tmp file in sessionsDir to verify it is ignored
      await fsp.writeFile(path.join(sessionsDir, "ignored.json.999.1.tmp"), "partial", "utf8");

      // Delete index to force a full directory scan/rebuild
      await fsp.rm(getMetadataIndexPath(sessionsDir));
      const sessions = await listStoredSessions(env);
      assert.deepEqual(sessions.map((s) => s.sessionId).sort(), ["my.tmp", "sess.tmp.1"]);
      assert.equal((await loadSessionHistory("sess.tmp.1", env)).messages.length, 2);
      assert.equal((await loadSessionHistory("my.tmp", env)).messages.length, 2);

      // Agents & swarms with '.tmp' in ID
      await fsp.writeFile(
        path.join(agentsDir, "ag.tmp.1.json"),
        JSON.stringify({
          agentId: "ag.tmp.1",
          model: "openai/gpt-5.4",
          updatedAt: "2026-01-01T00:00:00.000Z",
          messages: [{ role: "user", content: "hi" }],
        }),
      );
      await fsp.writeFile(
        path.join(swarmsDir, "swarm.tmp.1.json"),
        JSON.stringify({
          swarmId: "swarm.tmp.1",
          title: "Tmp Swarm",
          status: "completed",
          createdAt: "2026-01-01T00:00:00.000Z",
          workers: [],
          board: [],
        }),
      );

      assert.deepEqual(
        (await listSavedAgents(env)).map((a) => a.agentId),
        ["ag.tmp.1"],
      );
      assert.deepEqual(
        (await listMagpieSwarms(env)).map((s) => s.swarmId),
        ["swarm.tmp.1"],
      );

      // Deleting .tmp IDs works cleanly
      await clearStoredSession("sess.tmp.1", env);
      assert.deepEqual(
        (await listStoredSessions(env)).map((s) => s.sessionId),
        ["my.tmp"],
      );
      await clearSavedAgent("ag.tmp.1", env);
      assert.deepEqual(await listSavedAgents(env), []);
    });
  });

  it("detects same-filename overwrite and backup restore without reading untouched message bodies", async () => {
    await withTempEnv(async ({ tmpDir, env }) => {
      const sessionsDir = path.join(tmpDir, "sessions");

      // Save an untouched session and a target session (1 turn, 2 messages)
      await saveSessionHistory(
        "untouched",
        "openai/gpt-5.4",
        [
          { role: "user", content: "stay untouched" },
          { role: "assistant", content: "still untouched" },
        ],
        env,
      );
      await saveSessionHistory(
        "shared_sess",
        "openai/gpt-5.4",
        [
          { role: "user", content: "turn 1 question" },
          { role: "assistant", content: "turn 1 answer" },
        ],
        env,
      );

      // Warm list confirms initial state
      const initial = await listStoredSessions(env);
      const initialShared = initial.find((s) => s.sessionId === "shared_sess");
      assert.equal(initialShared.turns, 1);
      assert.equal(initialShared.lastModel, "openai/gpt-5.4");

      // Simulate another process overwriting the exact same filename with 2 turns and a new lastModel
      const targetPath = path.join(sessionsDir, "shared_sess.json");
      const originalStat = await fsp.stat(targetPath);
      const updatedPayload = {
        sessionId: "shared_sess",
        lastModel: "anthropic/claude-sonnet-4",
        updatedAt: new Date(Date.now() + 1000).toISOString(),
        messages: [
          { role: "user", content: "turn 1 question" },
          { role: "assistant", content: "turn 1 answer" },
          { role: "user", content: "turn 2 question" },
          { role: "assistant", content: "turn 2 answer" },
        ],
      };
      await fsp.writeFile(targetPath, `${JSON.stringify(updatedPayload, null, 2)}\n`, "utf8");

      // Full history load reads all 4 messages
      const loaded = await loadSessionHistory("shared_sess", env);
      assert.equal(loaded.messages.length, 4);

      // List must detect the same-filename change and re-read ONLY shared_sess.json (not untouched.json)
      const afterOverwrite = await trackJsonReads(() => listStoredSessions(env));
      const updatedShared = afterOverwrite.result.find((s) => s.sessionId === "shared_sess");
      assert.equal(updatedShared.turns, 2);
      assert.equal(updatedShared.lastModel, "anthropic/claude-sonnet-4");
      assert.equal(afterOverwrite.filesRead.includes("shared_sess.json"), true);
      assert.equal(afterOverwrite.filesRead.includes("untouched.json"), false);

      // Subsequent list call is fully in sync with 0 record file reads
      const afterHeal = await trackJsonReads(() => listStoredSessions(env));
      assert.deepEqual(afterHeal.filesRead, []);
      assert.equal(afterHeal.result.find((s) => s.sessionId === "shared_sess").turns, 2);

      // Simulate backup restore via atomic rename with preserved original mtime
      const backupTmpPath = path.join(tmpDir, "backup-restore-src.json");
      const restoredPayload = {
        sessionId: "shared_sess",
        lastModel: "google/gemini-2.5-pro",
        updatedAt: new Date(Date.now() + 2000).toISOString(),
        messages: [
          { role: "user", content: "restored q1" },
          { role: "assistant", content: "restored a1" },
          { role: "user", content: "restored q2" },
          { role: "assistant", content: "restored a2" },
          { role: "user", content: "restored q3" },
          { role: "assistant", content: "restored a3" },
        ],
      };
      await fsp.writeFile(backupTmpPath, `${JSON.stringify(restoredPayload, null, 2)}\n`, "utf8");
      await fsp.utimes(backupTmpPath, originalStat.atime, originalStat.mtime);
      await fsp.rename(backupTmpPath, targetPath);

      const afterRestore = await trackJsonReads(() => listStoredSessions(env));
      const restoredShared = afterRestore.result.find((s) => s.sessionId === "shared_sess");
      assert.equal(restoredShared.turns, 3);
      assert.equal(restoredShared.lastModel, "google/gemini-2.5-pro");
      assert.equal(afterRestore.filesRead.includes("shared_sess.json"), true);
      assert.equal(afterRestore.filesRead.includes("untouched.json"), false);
    });
  });

  it("self-heals after index write failure on same-filename update and stays consistent across process restart", async () => {
    await withTempEnv(async ({ tmpDir, env }) => {
      const sessionsDir = path.join(tmpDir, "sessions");
      const sessionsIdxPath = getMetadataIndexPath(sessionsDir);

      // Initial save: 1 turn with old model + an untouched session
      await saveSessionHistory(
        "untouched",
        "openai/gpt-5.4",
        [
          { role: "user", content: "u0" },
          { role: "assistant", content: "a0" },
        ],
        env,
      );
      await saveSessionHistory(
        "resilient_sess",
        "openai/gpt-5.4",
        [
          { role: "user", content: "u1" },
          { role: "assistant", content: "a1" },
        ],
        env,
      );

      // Simulate index write failure during same-filename update to 2 turns and new model
      let failIndexWrites = true;
      const origWriteFile = fsp.writeFile;
      fsp.writeFile = async function failingIndexWrite(p, ...rest) {
        if (failIndexWrites && typeof p === "string" && p.startsWith(sessionsIdxPath)) {
          const err = new Error("Simulated EACCES writing metadata index");
          err.code = "EACCES";
          throw err;
        }
        return origWriteFile.call(this, p, ...rest);
      };

      try {
        // Record write succeeds; index write fails non-fatally and evicts cache
        await saveSessionHistory(
          "resilient_sess",
          "anthropic/claude-sonnet-4",
          [
            { role: "user", content: "u1" },
            { role: "assistant", content: "a1" },
            { role: "user", content: "u2" },
            { role: "assistant", content: "a2" },
          ],
          env,
        );

        // Even while index writes continue failing, listStoredSessions must return fresh metadata
        const whileUnwritable = await listStoredSessions(env);
        const itemWhileUnwritable = whileUnwritable.find((s) => s.sessionId === "resilient_sess");
        assert.equal(itemWhileUnwritable.turns, 2);
        assert.equal(itemWhileUnwritable.lastModel, "anthropic/claude-sonnet-4");
      } finally {
        failIndexWrites = false;
        fsp.writeFile = origWriteFile;
      }

      // Confirm disk index is still stale (turns: 1) before fresh process restart
      const staleDiskIdx = JSON.parse(await fsp.readFile(sessionsIdxPath, "utf8"));
      assert.equal(staleDiskIdx.entries["resilient_sess.json"].turns, 1);
      assert.equal(staleDiskIdx.entries["resilient_sess.json"].lastModel, "openai/gpt-5.4");

      // Spawn a fresh process (simulating restart) and verify list & load consistency + selective re-read
      const clientModuleUrl = new URL("./magpie-client.mjs", import.meta.url).href;
      const { stdout } = await execFileAsync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import fsp from "node:fs/promises";
           import path from "node:path";
           import { listStoredSessions, loadSessionHistory } from ${JSON.stringify(clientModuleUrl)};
           const readLog1 = [];
           const readLog2 = [];
           let activeLog = readLog1;
           const origReadFile = fsp.readFile;
           fsp.readFile = async function(p, ...rest) {
             if (typeof p === "string" && p.endsWith(".json")) activeLog.push(path.basename(p));
             return origReadFile.call(this, p, ...rest);
           };
           const list1 = await listStoredSessions(process.env);
           activeLog = readLog2;
           const list2 = await listStoredSessions(process.env);
           fsp.readFile = origReadFile;
           const loaded = await loadSessionHistory("resilient_sess", process.env);
           const item1 = list1.find(s => s.sessionId === "resilient_sess");
           const item2 = list2.find(s => s.sessionId === "resilient_sess");
           console.log(JSON.stringify({
             turns1: item1.turns,
             model1: item1.lastModel,
             turns2: item2.turns,
             model2: item2.lastModel,
             loadedMessages: loaded.messages.length,
             readLog1,
             readLog2
           }));`,
        ],
        { cwd: SCRIPTS_DIR, env },
      );
      const restarted = JSON.parse(stdout.trim());
      assert.equal(restarted.turns1, 2);
      assert.equal(restarted.model1, "anthropic/claude-sonnet-4");
      assert.equal(restarted.turns2, 2);
      assert.equal(restarted.model2, "anthropic/claude-sonnet-4");
      assert.equal(restarted.loadedMessages, 4);
      assert.equal(restarted.readLog1.includes("resilient_sess.json"), true);
      assert.equal(restarted.readLog1.includes("untouched.json"), false);
      assert.deepEqual(restarted.readLog2, []);
    });
  });

  it("uses async fsp.stat with zero fs.statSync calls and deduplicates uncontended rebuild scans", async () => {
    await withTempEnv(async ({ tmpDir }) => {
      const dir = path.join(tmpDir, "records");
      const resolvedDir = path.resolve(dir);
      const indexPath = getMetadataIndexPath(dir);
      await fsp.mkdir(dir, { recursive: true });

      const N = 8;
      for (let i = 0; i < N; i++) {
        await fsp.writeFile(path.join(dir, `rec_${i}.json`), JSON.stringify({ id: `rec_${i}`, label: `v1-${i}` }));
      }

      const idx = createMetadataIndex({
        extractSummary: (raw) => (raw?.id ? { id: raw.id, label: raw.label } : null),
      });

      const classifyStats = (paths) => {
        const candidateStats = [];
        const dirStats = [];
        const indexStats = [];
        for (const p of paths) {
          if (p === resolvedDir) {
            dirStats.push(p);
          } else if (p === indexPath) {
            indexStats.push(p);
          } else if (path.dirname(p) === resolvedDir && p.endsWith(".json")) {
            candidateStats.push(p);
          }
        }
        return { candidateStats, dirStats, indexStats };
      };

      // 1. Uncontended cold rebuild: 0 fs.statSync, exactly N candidate fsp.stat calls (not 2 * N)
      const cold = await trackStatCalls(() => idx.list(dir));
      assert.equal(cold.result.length, N);
      assert.equal(cold.syncPaths.length, 0);
      const coldStats = classifyStats(cold.asyncPaths);
      assert.equal(coldStats.candidateStats.length, N);
      assert.equal(coldStats.dirStats.length, 2);
      assert.equal(coldStats.indexStats.length, 3);
      assert.equal(cold.asyncPaths.length, N + coldStats.dirStats.length + coldStats.indexStats.length);

      // 2. Warm in-sync list(): 0 fs.statSync, N candidate fsp.stat calls
      const warm = await trackStatCalls(() => idx.list(dir));
      assert.equal(warm.result.length, N);
      assert.equal(warm.syncPaths.length, 0);
      const warmStats = classifyStats(warm.asyncPaths);
      assert.equal(warmStats.candidateStats.length, N);
      assert.equal(warmStats.dirStats.length, 1);
      assert.equal(warmStats.indexStats.length, 1);

      // 3. Uncontended stale single-file rebuild: 0 fs.statSync, exactly N candidate fsp.stat calls (not 2 * N)
      await fsp.writeFile(
        path.join(dir, "rec_0.json"),
        JSON.stringify({ id: "rec_0", label: "v2-updated-externally" }),
      );
      const stale = await trackStatCalls(() => idx.list(dir));
      assert.equal(stale.result.length, N);
      assert.equal(stale.result.find((r) => r.id === "rec_0").label, "v2-updated-externally");
      assert.equal(stale.syncPaths.length, 0);
      const staleStats = classifyStats(stale.asyncPaths);
      assert.equal(staleStats.candidateStats.length, N);
      assert.equal(staleStats.dirStats.length, 2);
      assert.equal(staleStats.indexStats.length, 3);
      assert.equal(stale.asyncPaths.length, N + staleStats.dirStats.length + staleStats.indexStats.length);

      // 4. upsert() rebuild when index is missing: 0 fs.statSync, async fsp.stat only
      await fsp.rm(indexPath);
      await fsp.writeFile(path.join(dir, "rec_new.json"), JSON.stringify({ id: "rec_new", label: "v1-new" }));
      const upsertRebuild = await trackStatCalls(() =>
        idx.upsert(dir, "rec_new.json", { id: "rec_new", label: "v1-new" }),
      );
      assert.equal(upsertRebuild.syncPaths.length, 0);
      assert.ok(upsertRebuild.asyncPaths.length >= N + 1);

      const afterUpsert = await idx.list(dir);
      assert.equal(afterUpsert.length, N + 1);
      assert.equal(afterUpsert.find((r) => r.id === "rec_new").label, "v1-new");
    });
  });

  it("re-scans inside directory lock when overlapping mutations advance mutation version or directory mtime changes", async () => {
    await withTempEnv(async ({ tmpDir }) => {
      const dir = path.join(tmpDir, "concurrent-dedup");
      const resolvedDir = path.resolve(dir);
      const indexPath = getMetadataIndexPath(dir);
      await fsp.mkdir(dir, { recursive: true });

      await fsp.writeFile(path.join(dir, "a.json"), JSON.stringify({ id: "a", label: "v1" }));
      await fsp.writeFile(path.join(dir, "b.json"), JSON.stringify({ id: "b", label: "v1" }));

      const idx = createMetadataIndex({
        extractSummary: (raw) => (raw?.id ? { id: raw.id, label: raw.label } : null),
      });

      // Scenario A: Two overlapping upsert() mutations finish while list() is mid-pre-lock scan
      let pausedFirstStat = false;
      let signalListPaused;
      const listPaused = new Promise((resolve) => {
        signalListPaused = resolve;
      });
      let releaseListPreLock;
      const preLockGate = new Promise((resolve) => {
        releaseListPreLock = resolve;
      });

      let readdirCount = 0;
      let syncStatCount = 0;
      const origReaddir = fsp.readdir;
      const origStat = fsp.stat;
      const origStatSync = fs.statSync;

      fsp.readdir = async function trackedReaddir(p, ...rest) {
        if (path.resolve(String(p)) === resolvedDir) {
          readdirCount++;
        }
        return origReaddir.call(this, p, ...rest);
      };
      fs.statSync = function trackedStatSync(...args) {
        syncStatCount++;
        return origStatSync.apply(this, args);
      };
      fsp.stat = async function gatedStat(p, ...rest) {
        if (!pausedFirstStat && String(p) === path.join(resolvedDir, "a.json")) {
          pausedFirstStat = true;
          signalListPaused();
          await preLockGate;
        }
        return origStat.call(this, p, ...rest);
      };

      let listResult;
      try {
        const listPromise = idx.list(dir);
        await listPaused;

        // Run two overlapping mutations while list() is paused before acquiring the directory lock
        await fsp.writeFile(path.join(dir, "c.json"), JSON.stringify({ id: "c", label: "from-upsert-1" }));
        await fsp.writeFile(path.join(dir, "d.json"), JSON.stringify({ id: "d", label: "from-upsert-2" }));
        const u1 = idx.upsert(dir, "c.json", { id: "c", label: "from-upsert-1" });
        const u2 = idx.upsert(dir, "d.json", { id: "d", label: "from-upsert-2" });
        await Promise.all([u1, u2]);

        releaseListPreLock();
        listResult = await listPromise;
      } finally {
        fsp.readdir = origReaddir;
        fsp.stat = origStat;
        fs.statSync = origStatSync;
      }

      assert.equal(syncStatCount, 0);
      // 1 pre-lock readdir + 1 re-scan inside enqueueDirMutation due to mutation version change
      // (+ 1 readdir during first upsert's cold rebuild = 3 total)
      assert.ok(readdirCount >= 2, `Expected re-scan after overlapping mutations, got readdirCount=${readdirCount}`);
      assert.deepEqual(listResult.map((r) => r.id).sort(), ["a", "b", "c", "d"]);
      assert.equal(listResult.find((r) => r.id === "c").label, "from-upsert-1");
      assert.equal(listResult.find((r) => r.id === "d").label, "from-upsert-2");

      // Scenario B: External directory mtime change (no queued internal mutation) also triggers re-scan
      await fsp.rm(indexPath);
      let pausedExternal = false;
      let signalExternalPaused;
      const externalPaused = new Promise((resolve) => {
        signalExternalPaused = resolve;
      });
      let releaseExternal;
      const externalGate = new Promise((resolve) => {
        releaseExternal = resolve;
      });

      let externalReaddirCount = 0;
      fsp.readdir = async function trackedExternalReaddir(p, ...rest) {
        if (path.resolve(String(p)) === resolvedDir) {
          externalReaddirCount++;
        }
        return origReaddir.call(this, p, ...rest);
      };
      fsp.stat = async function gatedExternalStat(p, ...rest) {
        if (!pausedExternal && String(p) === path.join(resolvedDir, "a.json")) {
          pausedExternal = true;
          signalExternalPaused();
          await externalGate;
        }
        return origStat.call(this, p, ...rest);
      };

      let afterExternal;
      try {
        const listPromise = idx.list(dir);
        await externalPaused;

        await fsp.writeFile(
          path.join(dir, "external.json"),
          JSON.stringify({ id: "external", label: "added-externally" }),
        );
        const dirStat = await origStat.call(fsp, resolvedDir);
        const bumped = new Date(dirStat.mtimeMs + 2000);
        await fsp.utimes(resolvedDir, bumped, bumped);

        releaseExternal();
        afterExternal = await listPromise;
      } finally {
        fsp.readdir = origReaddir;
        fsp.stat = origStat;
      }

      assert.equal(externalReaddirCount, 2);
      assert.deepEqual(afterExternal.map((r) => r.id).sort(), ["a", "b", "c", "d", "external"]);
    });
  });
});

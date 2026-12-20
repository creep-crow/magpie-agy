import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  clearSavedAgent,
  listSavedAgents,
  loadSavedAgent
} from "./agent-loop.mjs";
import {
  clearStoredSession,
  listStoredSessions,
  loadSessionHistory,
  saveSessionHistory
} from "./magpie-client.mjs";
import { INDEX_FILENAME, createMetadataIndex } from "./metadata-index.mjs";
import {
  getMagpieSwarmSnapshot,
  listMagpieSwarms,
  postToMagpieSwarm,
  stopMagpieSwarm
} from "./swarm-engine.mjs";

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
  const tmpFiles = entries.filter((name) => name.includes(".tmp"));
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

describe("Atomic metadata index for list endpoints", () => {
  it("preserves exact fields, defaults, sort order, and full-record reads for swarms, agents, and sessions", async () => {
    await withTempEnv(async ({ tmpDir, env }) => {
      const swarmsDir = path.join(tmpDir, "swarms");
      const agentsDir = path.join(tmpDir, "agents");
      const sessionsDir = path.join(tmpDir, "sessions");
      await Promise.all([
        fsp.mkdir(swarmsDir, { recursive: true }),
        fsp.mkdir(agentsDir, { recursive: true }),
        fsp.mkdir(sessionsDir, { recursive: true })
      ]);

      // Seed 2 swarms (including default-field edge cases)
      const swarmOld = {
        swarmId: "swarm_old",
        title: "Old Swarm",
        status: "completed",
        workspaceRoot: "/repo/a",
        createdAt: "2026-01-01T10:00:00.000Z",
        updatedAt: "2026-01-01T10:05:00.000Z",
        board: [{ seq: 1, text: "hello" }, { seq: 2, text: "world" }],
        workers: [{ name: "w1", status: "done" }, { name: "w2", status: "failed" }]
      };
      const swarmNew = {
        swarmId: "swarm_new",
        updatedAt: "2026-02-01T10:00:00.000Z"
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
          workspaceRoot: ""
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
          workspaceRoot: "/repo/a"
        }
      ]);

      // Verify full snapshot still loads untouched
      const snap = await getMagpieSwarmSnapshot("swarm_old", env);
      assert.equal(snap.board.length, 2);
      assert.equal(snap.workers.length, 2);

      // Verify swarm index.json stores only the 9 summary fields
      const swarmIdx = JSON.parse(await fsp.readFile(path.join(swarmsDir, INDEX_FILENAME), "utf8"));
      assert.equal(Object.keys(swarmIdx.entries["swarm_old.json"]).length, 9);
      assert.equal(swarmIdx.entries["swarm_old.json"].board, undefined);
      await assertNoTmpFiles(swarmsDir);

      // Seed 2 agents
      const agentOld = {
        agentId: "ag_old",
        model: "openai/gpt-5.4",
        provider: "openai",
        workspaceRoot: "/repo/a",
        allowWrite: true,
        allowShell: false,
        turnsExecuted: 3,
        messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "ok" }],
        filesRead: ["a.mjs", "b.mjs"],
        filesModified: ["a.mjs"],
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-02T00:00:00.000Z",
        lastSummary: "Done"
      };
      const agentNew = {
        createdAt: "2026-02-01T00:00:00.000Z",
        messages: []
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
          lastSummary: ""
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
          lastSummary: "Done"
        }
      ]);

      const loadedAgent = await loadSavedAgent("ag_old", env);
      assert.equal(loadedAgent.messages.length, 2);

      const agentIdx = JSON.parse(await fsp.readFile(path.join(agentsDir, INDEX_FILENAME), "utf8"));
      assert.equal(Object.keys(agentIdx.entries["ag_old.json"]).length, 13);
      assert.equal(agentIdx.entries["ag_old.json"].messages, undefined);
      await assertNoTmpFiles(agentsDir);

      // Seed 2 sessions
      await saveSessionHistory(
        "sess_old",
        "openai/gpt-5.4",
        [
          { role: "user", content: "q1" },
          { role: "assistant", content: "a1" }
        ],
        env
      );
      await new Promise((r) => setTimeout(r, 15));
      await saveSessionHistory(
        "sess_new",
        "anthropic/claude-sonnet-4",
        [
          { role: "user", content: "q1" },
          { role: "assistant", content: "a1" },
          { role: "user", content: "q2" },
          { role: "assistant", content: "a2" }
        ],
        env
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

      const sessionIdx = JSON.parse(await fsp.readFile(path.join(sessionsDir, INDEX_FILENAME), "utf8"));
      assert.equal(Object.keys(sessionIdx.entries["sess_new.json"]).length, 4);
      assert.equal(sessionIdx.entries["sess_new.json"].messages, undefined);
      await assertNoTmpFiles(sessionsDir);
    });
  });

  it("does not read individual history files when index.json is warm or cold-loaded from valid index", async () => {
    await withTempEnv(async ({ tmpDir, env }) => {
      const swarmsDir = path.join(tmpDir, "swarms");
      const agentsDir = path.join(tmpDir, "agents");
      await Promise.all([
        fsp.mkdir(swarmsDir, { recursive: true }),
        fsp.mkdir(agentsDir, { recursive: true })
      ]);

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
            workers: []
          })
        );
        await fsp.writeFile(
          path.join(agentsDir, `ag_${i}.json`),
          JSON.stringify({
            agentId: `ag_${i}`,
            model: "openai/gpt-5.4",
            updatedAt: `2026-01-0${i + 1}T00:00:00.000Z`,
            messages: []
          })
        );
        await saveSessionHistory(
          `sess_${i}`,
          "openai/gpt-5.4",
          [
            { role: "user", content: "u" },
            { role: "assistant", content: "a" }
          ],
          env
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

      // Simulate cold start (bump mtime of index.json so cache misses and reloads index.json only)
      for (const sub of ["swarms", "agents", "sessions"]) {
        const idxPath = path.join(tmpDir, sub, INDEX_FILENAME);
        const st = await fsp.stat(idxPath);
        const bumped = new Date(st.mtimeMs + 2000);
        await fsp.utimes(idxPath, bumped, bumped);
      }

      const coldSwarms = await trackJsonReads(() => listMagpieSwarms(env));
      const coldAgents = await trackJsonReads(() => listSavedAgents(env));
      const coldSessions = await trackJsonReads(() => listStoredSessions(env));
      assert.deepEqual(coldSwarms.filesRead, [INDEX_FILENAME]);
      assert.deepEqual(coldAgents.filesRead, [INDEX_FILENAME]);
      assert.deepEqual(coldSessions.filesRead, [INDEX_FILENAME]);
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
          board: []
        })
      );

      assert.equal((await listMagpieSwarms(env)).length, 1);

      // 1. Delete index.json -> rebuilds automatically
      await fsp.rm(path.join(swarmsDir, INDEX_FILENAME));
      assert.equal((await listMagpieSwarms(env)).length, 1);
      await fsp.access(path.join(swarmsDir, INDEX_FILENAME));

      // 2. Corrupt index.json -> rebuilds automatically without throwing
      await fsp.writeFile(path.join(swarmsDir, INDEX_FILENAME), "{corrupt-json", "utf8");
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
          board: []
        })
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
          workers: [{ name: "author", status: "working" }]
        })
      );
      await listMagpieSwarms(env);

      await postToMagpieSwarm("swarm_disk", { text: "Hello worker" }, env);
      let swarms = await listMagpieSwarms(env);
      assert.equal(swarms[0].boardCount, 1);
      await assertNoTmpFiles(swarmsDir);

      await stopMagpieSwarm("swarm_disk", env);
      swarms = await listMagpieSwarms(env);
      assert.equal(swarms[0].status, "stopped");
      assert.equal(swarms[0].boardCount, 2);
      await assertNoTmpFiles(swarmsDir);

      // Agent single clear and wildcard clear
      const agentsDir = path.join(tmpDir, "agents");
      await fsp.mkdir(agentsDir, { recursive: true });
      await fsp.writeFile(
        path.join(agentsDir, "ag_1.json"),
        JSON.stringify({ agentId: "ag_1", updatedAt: "2026-01-01T00:00:00.000Z", messages: [] })
      );
      await fsp.writeFile(
        path.join(agentsDir, "ag_2.json"),
        JSON.stringify({ agentId: "ag_2", updatedAt: "2026-01-02T00:00:00.000Z", messages: [] })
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
      await saveSessionHistory("s1", "openai/gpt-5.4", [{ role: "user", content: "1" }, { role: "assistant", content: "2" }], env);
      await saveSessionHistory("s2", "openai/gpt-5.4", [{ role: "user", content: "1" }, { role: "assistant", content: "2" }], env);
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
              { role: "assistant", content: `a${i}` }
            ],
            env
          )
        )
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
            board: []
          })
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
        ["swarm_9", "swarm_8", "swarm_7"]
      );
    });
  });

  it("reloads cached index when index.json is modified externally", async () => {
    await withTempEnv(async ({ tmpDir }) => {
      const dir = path.join(tmpDir, "custom");
      await fsp.mkdir(dir, { recursive: true });
      await fsp.writeFile(path.join(dir, "a.json"), JSON.stringify({ id: "a", label: "v1" }));

      const idx = createMetadataIndex({
        extractSummary: (raw) => (raw?.id ? { id: raw.id, label: raw.label } : null)
      });

      const first = await idx.list(dir);
      assert.deepEqual(first, [{ id: "a", label: "v1" }]);

      // Externally update index.json with a different size & mtime
      const idxPath = path.join(dir, INDEX_FILENAME);
      await fsp.writeFile(
        idxPath,
        JSON.stringify({
          version: 1,
          fileCount: 1,
          entries: { "a.json": { id: "a", label: "v2-updated-externally" } }
        })
      );

      const second = await idx.list(dir);
      assert.deepEqual(second, [{ id: "a", label: "v2-updated-externally" }]);
    });
  });
});

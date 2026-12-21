import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { getConfigFilePath, getSessionsDir, readStoredConfigSync, updateStoredConfig } from "./config.mjs";
import {
  getBackupPath,
  getLockPath,
  JsonStoreCorruptionError,
  withJsonFileLock,
  writeJsonAtomicWithBackup,
} from "./json-store.mjs";
import {
  appendSessionTurn,
  askMagpieModel,
  clearStoredSession,
  listStoredSessions,
  loadSessionHistory,
  saveSessionHistory,
} from "./magpie-client.mjs";
import { isRecordJsonFile } from "./metadata-index.mjs";

const execFileAsync = promisify(execFile);
const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_MODULE_URL = pathToFileURL(path.join(SCRIPTS_DIR, "config.mjs")).href;
const CLIENT_MODULE_URL = pathToFileURL(path.join(SCRIPTS_DIR, "magpie-client.mjs")).href;

async function withTempDataDir(fn) {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-json-store-test-"));
  // Use MAGPIE_BRIDGE_DATA_DIR with PLUGIN_DATA unset to exercise the standard env path.
  const env = { ...process.env, MAGPIE_BRIDGE_DATA_DIR: tmpDir };
  delete env.PLUGIN_DATA;
  delete env.MAGPIE_BASE_URL;
  delete env.MAGPIE_API_KEY;
  delete env.MAGPIE_DEFAULT_MODEL;
  delete env.MAGPIE_TIMEOUT_MS;
  try {
    await fn({ tmpDir, env });
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
}

async function runFreshNodeEval(code, env) {
  const { stdout } = await execFileAsync(process.execPath, ["--input-type=module", "-e", code], {
    env,
  });
  return JSON.parse(stdout.trim());
}

async function assertNoStrayTempOrLockFiles(dir) {
  let entries = [];
  try {
    entries = await fsp.readdir(dir);
  } catch {
    return;
  }
  const stray = entries.filter((name) => name.endsWith(".tmp") || name.endsWith(".lock"));
  assert.deepEqual(stray, [], `Expected no stray .tmp/.lock files in ${dir}, found: ${stray.join(", ")}`);
}

async function startMockGateway(handler) {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyText = Buffer.concat(chunks).toString("utf8");
    let body = null;
    if (bodyText) {
      try {
        body = JSON.parse(bodyText);
      } catch {
        body = bodyText;
      }
    }
    await handler(req, res, body);
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

describe("Shared atomic JSON store with backup recovery and serialized updates", () => {
  it("disposable-data check 1: recovers truncated config.json from .bak, quarantines corrupt file, and survives restart", async () => {
    await withTempDataDir(async ({ tmpDir, env }) => {
      const cfgPath = getConfigFilePath(env);
      const bakPath = getBackupPath(cfgPath);

      await updateStoredConfig(
        {
          apiKey: "sk-test-secret-1234",
          baseUrl: "http://127.0.0.1:4123",
          defaultModel: "codex/gpt-6.2-sol",
          aliases: { fastsol: "codex/gpt-6.2-sol", reviewer: "cpa/claude-opus-5-5" },
        },
        env,
      );

      // Verify .bak exists and no stray .tmp/.lock files remain
      const bakData = JSON.parse(await fsp.readFile(bakPath, "utf8"));
      assert.equal(bakData.apiKey, "sk-test-secret-1234");
      await assertNoStrayTempOrLockFiles(tmpDir);

      // Simulate interrupted write by truncating config.json
      await fsp.writeFile(cfgPath, '{"apiKey": "sk-test-sec', "utf8");

      // Patch timeoutMs -> must quarantine corrupt config.json, restore from .bak, and apply patch
      await updateStoredConfig({ timeoutMs: 90000 }, env);
      await assertNoStrayTempOrLockFiles(tmpDir);

      // Verify a .corrupt quarantine file exists
      const entries = await fsp.readdir(tmpDir);
      const corruptFiles = entries.filter((name) => name.startsWith("config.json.") && name.endsWith(".corrupt"));
      assert.equal(corruptFiles.length, 1, `Expected 1 .corrupt quarantine file, found: ${corruptFiles.join(", ")}`);

      // Simulate process restart in a fresh child Node process
      const readback = await runFreshNodeEval(
        `import { readStoredConfigSync, resolveRuntimeConfig } from ${JSON.stringify(CONFIG_MODULE_URL)};
         console.log(JSON.stringify({ stored: readStoredConfigSync(process.env), runtime: resolveRuntimeConfig({}, process.env) }));`,
        env,
      );

      assert.equal(readback.stored.apiKey, "sk-test-secret-1234");
      assert.equal(readback.stored.baseUrl, "http://127.0.0.1:4123");
      assert.equal(readback.stored.defaultModel, "codex/gpt-6.2-sol");
      assert.equal(readback.stored.aliases.fastsol, "codex/gpt-6.2-sol");
      assert.equal(readback.stored.aliases.reviewer, "cpa/claude-opus-5-5");
      assert.equal(readback.stored.timeoutMs, 90000);
      assert.equal(readback.runtime.apiKey, "sk-test-secret-1234");
      assert.equal(readback.runtime.timeoutMs, 90000);
    });
  });

  it("disposable-data check 2: fails closed when config.json is corrupt and config.json.bak is missing", async () => {
    await withTempDataDir(async ({ tmpDir, env }) => {
      const cfgPath = getConfigFilePath(env);
      const bakPath = getBackupPath(cfgPath);

      await updateStoredConfig(
        {
          apiKey: "sk-keep-me",
          baseUrl: "http://127.0.0.1:4124",
          defaultModel: "codex/gpt-6.2-sol",
        },
        env,
      );

      // Delete backup and truncate primary file
      await fsp.rm(bakPath, { force: true });
      const truncated = '{"apiKey": "sk-keep';
      await fsp.writeFile(cfgPath, truncated, "utf8");

      let caught = null;
      try {
        await updateStoredConfig({ timeoutMs: 60000 }, env);
      } catch (err) {
        caught = err;
      }

      assert.ok(caught instanceof JsonStoreCorruptionError, "Expected JsonStoreCorruptionError");
      assert.equal(caught.code, "ERR_JSON_STORE_CORRUPT");
      assert.ok(caught.quarantinePath?.endsWith(".corrupt"));
      assert.ok(
        caught.message.includes(caught.quarantinePath),
        `Expected error message to name quarantined path "${caught.quarantinePath}", got: ${caught.message}`,
      );

      // Primary file must NOT have been overwritten
      assert.equal(await fsp.readFile(cfgPath, "utf8"), truncated);
      // Quarantined copy must exist with the corrupt contents
      assert.equal(await fsp.readFile(caught.quarantinePath, "utf8"), truncated);
      await assertNoStrayTempOrLockFiles(tmpDir);

      // Sync read must also fail closed rather than silently returning {}
      assert.throws(
        () => readStoredConfigSync(env),
        (err) => err?.code === "ERR_JSON_STORE_CORRUPT",
      );
    });
  });

  it("disposable-data check 3: concurrent updateStoredConfig calls preserve both patches across restart", async () => {
    await withTempDataDir(async ({ tmpDir, env }) => {
      await Promise.all([
        updateStoredConfig({ baseUrl: "http://127.0.0.1:4000" }, env),
        updateStoredConfig({ defaultModel: "codex/gpt-6.2-sol" }, env),
      ]);

      await assertNoStrayTempOrLockFiles(tmpDir);

      const readback = await runFreshNodeEval(
        `import { readStoredConfigSync } from ${JSON.stringify(CONFIG_MODULE_URL)};
         console.log(JSON.stringify(readStoredConfigSync(process.env)));`,
        env,
      );

      assert.equal(readback.baseUrl, "http://127.0.0.1:4000");
      assert.equal(readback.defaultModel, "codex/gpt-6.2-sol");
    });
  });

  it("disposable-data check 4: recovers truncated session s1 from .bak, retains concurrent turns on s2 across restart", async () => {
    await withTempDataDir(async ({ env }) => {
      const sessionsDir = getSessionsDir(env);
      const s1Path = path.join(sessionsDir, "s1.json");

      // Save turn 1 to sessions/s1.json
      await saveSessionHistory(
        "s1",
        "codex/gpt-6.2-sol",
        [
          { role: "user", content: "turn 1 question" },
          { role: "assistant", content: "turn 1 answer" },
        ],
        env,
      );

      // Truncate s1.json and append turn 2
      await fsp.writeFile(s1Path, '{"sessionId":"s1","messages":[{"role":"user"', "utf8");
      await appendSessionTurn("s1", "codex/gpt-6.2-sol", "turn 2 question", "turn 2 answer", env);

      // Concurrent turn commits on s2
      await Promise.all([
        appendSessionTurn("s2", "codex/gpt-6.2-sol", "s2 qA", "s2 aA", env),
        appendSessionTurn("s2", "codex/gpt-6.2-sol", "s2 qB", "s2 aB", env),
      ]);

      await assertNoStrayTempOrLockFiles(sessionsDir);

      // Verify .corrupt quarantine file exists for s1 and is ignored by session listing
      const dirEntries = await fsp.readdir(sessionsDir);
      const s1Corrupt = dirEntries.filter((name) => name.startsWith("s1.json.") && name.endsWith(".corrupt"));
      assert.equal(s1Corrupt.length, 1);

      const readback = await runFreshNodeEval(
        `import { loadSessionHistory, listStoredSessions } from ${JSON.stringify(CLIENT_MODULE_URL)};
         const s1 = await loadSessionHistory("s1", process.env);
         const s2 = await loadSessionHistory("s2", process.env);
         const list = await listStoredSessions(process.env);
         console.log(JSON.stringify({ s1, s2, list }));`,
        env,
      );

      assert.equal(readback.s1.messages.length, 4);
      assert.deepEqual(
        readback.s1.messages.map((m) => m.content),
        ["turn 1 question", "turn 1 answer", "turn 2 question", "turn 2 answer"],
      );

      assert.equal(readback.s2.messages.length, 4);
      const s2Contents = new Set(readback.s2.messages.map((m) => m.content));
      assert.deepEqual(s2Contents, new Set(["s2 qA", "s2 aA", "s2 qB", "s2 aB"]));

      assert.deepEqual(readback.list.map((entry) => entry.sessionId).sort(), ["s1", "s2"]);
    });
  });

  it("concurrent askMagpieModel calls on the same sessionId retain both turns without holding lock across network calls", async () => {
    await withTempDataDir(async ({ env }) => {
      let inFlightChatCalls = 0;
      let maxConcurrentChatCalls = 0;

      const gateway = await startMockGateway(async (req, res, body) => {
        if (req.url === "/v1/models") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              data: [{ id: "auto/gpt-6.2-sol", owned_by: "auto", native_endpoints: ["/v1/chat/completions"] }],
            }),
          );
          return;
        }
        if (req.url === "/v1/chat/completions") {
          inFlightChatCalls++;
          maxConcurrentChatCalls = Math.max(maxConcurrentChatCalls, inFlightChatCalls);
          const prompt = body?.messages?.[body.messages.length - 1]?.content || "";
          // Delay slightly so both requests overlap in flight
          await new Promise((r) => setTimeout(r, prompt.includes("first") ? 60 : 30));
          inFlightChatCalls--;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              id: "chatcmpl-test",
              model: "auto/gpt-6.2-sol",
              choices: [
                {
                  index: 0,
                  message: { role: "assistant", content: `reply:${prompt}` },
                  finish_reason: "stop",
                },
              ],
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });

      try {
        const configOverrides = {
          baseUrl: gateway.baseUrl,
          apiKey: "test-key",
          stream: false,
        };

        const [r1, r2] = await Promise.all([
          askMagpieModel({ prompt: "first prompt", sessionId: "concurrent_chat", configOverrides }, env),
          askMagpieModel({ prompt: "second prompt", sessionId: "concurrent_chat", configOverrides }, env),
        ]);

        assert.equal(r1.content, "reply:first prompt");
        assert.equal(r2.content, "reply:second prompt");
        assert.equal(
          maxConcurrentChatCalls,
          2,
          "Expected both network requests to run concurrently without lock serialization",
        );

        const history = await loadSessionHistory("concurrent_chat", env);
        assert.equal(history.messages.length, 4);
        const contents = new Set(history.messages.map((m) => m.content));
        assert.deepEqual(
          contents,
          new Set(["first prompt", "reply:first prompt", "second prompt", "reply:second prompt"]),
        );
        await assertNoStrayTempOrLockFiles(getSessionsDir(env));
      } finally {
        await gateway.close();
      }
    });
  });

  it("session operations fail closed when primary file is corrupt and backup is missing or corrupt", async () => {
    await withTempDataDir(async ({ env }) => {
      const sessionsDir = getSessionsDir(env);
      const sPath = path.join(sessionsDir, "broken.json");
      const bakPath = getBackupPath(sPath);

      await saveSessionHistory(
        "broken",
        "codex/gpt-6.2-sol",
        [
          { role: "user", content: "u1" },
          { role: "assistant", content: "a1" },
        ],
        env,
      );

      // Corrupt both primary and backup
      await fsp.writeFile(sPath, "{not-valid-json", "utf8");
      await fsp.writeFile(bakPath, '{"sessionId":"broken","messages":"not-an-array"}', "utf8");

      await assert.rejects(
        () => loadSessionHistory("broken", env),
        (err) => err?.code === "ERR_JSON_STORE_CORRUPT" && err.message.includes(".corrupt"),
      );
      await assert.rejects(
        () => appendSessionTurn("broken", "codex/gpt-6.2-sol", "u2", "a2", env),
        (err) => err?.code === "ERR_JSON_STORE_CORRUPT" && err.message.includes(".corrupt"),
      );
      await assert.rejects(
        () => saveSessionHistory("broken", "codex/gpt-6.2-sol", [{ role: "user", content: "u3" }], env),
        (err) => err?.code === "ERR_JSON_STORE_CORRUPT" && err.message.includes(".corrupt"),
      );

      // Primary file must still be untouched
      assert.equal(await fsp.readFile(sPath, "utf8"), "{not-valid-json");
    });
  });

  it("expires stale lockfiles and serializes cross-process concurrent config updates", async () => {
    await withTempDataDir(async ({ tmpDir, env }) => {
      const cfgPath = getConfigFilePath(env);
      const lockPath = getLockPath(cfgPath);

      // Create an artificially stale lockfile (mtime 10 seconds in the past)
      await fsp.writeFile(
        lockPath,
        JSON.stringify({ pid: 999999, createdAt: Date.now() - 10000, token: "stale" }),
        "utf8",
      );
      const past = new Date(Date.now() - 10_000);
      await fsp.utimes(lockPath, past, past);

      let ran = false;
      await withJsonFileLock(
        cfgPath,
        async () => {
          ran = true;
        },
        { staleMs: 500, timeoutMs: 2000 },
      );
      assert.equal(ran, true);
      await assertNoStrayTempOrLockFiles(tmpDir);

      // Cross-process concurrent config updates
      await Promise.all([
        runFreshNodeEval(
          `import { updateStoredConfig } from ${JSON.stringify(CONFIG_MODULE_URL)};
           await updateStoredConfig({ baseUrl: "http://127.0.0.1:4555" }, process.env);
           console.log(JSON.stringify({ ok: true }));`,
          env,
        ),
        runFreshNodeEval(
          `import { updateStoredConfig } from ${JSON.stringify(CONFIG_MODULE_URL)};
           await updateStoredConfig({ timeoutMs: 75000, aliases: { crossproc: "codex/gpt-6.2-sol" } }, process.env);
           console.log(JSON.stringify({ ok: true }));`,
          env,
        ),
      ]);

      const stored = readStoredConfigSync(env);
      assert.equal(stored.baseUrl, "http://127.0.0.1:4555");
      assert.equal(stored.timeoutMs, 75000);
      assert.equal(stored.aliases?.crossproc, "codex/gpt-6.2-sol");
      await assertNoStrayTempOrLockFiles(tmpDir);
    });
  });

  it("ignores .tmp, .bak, .corrupt, and .lock files in isRecordJsonFile and cleans up .bak on clearStoredSession", async () => {
    assert.equal(isRecordJsonFile("s1.json"), true);
    assert.equal(isRecordJsonFile("s1.tmp.json"), true);
    assert.equal(isRecordJsonFile("s1.json.bak"), false);
    assert.equal(isRecordJsonFile("s1.json.123.1.tmp"), false);
    assert.equal(isRecordJsonFile("s1.json.2026-12-21T00-00-00-000Z.corrupt"), false);
    assert.equal(isRecordJsonFile("s1.json.lock"), false);

    await withTempDataDir(async ({ env }) => {
      const sessionsDir = getSessionsDir(env);
      const sPath = path.join(sessionsDir, "ephemeral.json");
      const bakPath = getBackupPath(sPath);

      await saveSessionHistory(
        "ephemeral",
        "codex/gpt-6.2-sol",
        [
          { role: "user", content: "hi" },
          { role: "assistant", content: "hello" },
        ],
        env,
      );
      await fsp.access(bakPath);

      await clearStoredSession("ephemeral", env);
      await assert.rejects(() => fsp.access(sPath));
      await assert.rejects(() => fsp.access(bakPath));
      assert.deepEqual((await loadSessionHistory("ephemeral", env)).messages, []);
    });
  });

  it("distinguishes post-commit .bak refresh EIO from primary commit failure so retry retains only one turn", async () => {
    await withTempDataDir(async ({ tmpDir, env }) => {
      const sessionsDir = getSessionsDir(env);
      const origRename = fsp.rename;

      // 1. Empty session: simulate ONLY the final .bak rename returning EIO (Phase 3 failure).
      let bakRenameFailures = 0;
      fsp.rename = async (src, dst) => {
        if (String(dst).endsWith(".bak") && bakRenameFailures === 0) {
          bakRenameFailures++;
          throw Object.assign(new Error("simulated backup rename EIO"), { code: "EIO" });
        }
        return origRename(src, dst);
      };

      try {
        let attempts = 0;
        let saved = null;
        while (attempts < 2) {
          attempts++;
          try {
            saved = await appendSessionTurn(
              "retry_bak_eio",
              "codex/gpt-6.2-sol",
              "single turn prompt",
              "single turn reply",
              env,
            );
            break;
          } catch {
            // Standard retry-on-failure caller: should NOT trigger for post-commit .bak refresh failure.
          }
        }

        assert.equal(bakRenameFailures, 1);
        assert.equal(attempts, 1, "Post-commit .bak refresh failure must not be reported as a normal append failure");
        assert.equal(saved.messages.length, 2);
        assert.equal(saved.backupRefreshed, false);
        assert.equal(saved.backupError?.code, "EIO");

        // Primary file and metadata index must have exactly 1 turn (2 messages), no stray temp/lock files.
        const history = await loadSessionHistory("retry_bak_eio", env);
        assert.equal(history.messages.length, 2);
        assert.deepEqual(
          history.messages.map((m) => m.content),
          ["single turn prompt", "single turn reply"],
        );
        const sessions = await listStoredSessions(env);
        assert.equal(sessions.find((s) => s.sessionId === "retry_bak_eio")?.turns, 1);
        await assertNoStrayTempOrLockFiles(sessionsDir);

        // Verify direct writeJsonAtomicWithBackup return contract on Phase 3 EIO.
        bakRenameFailures = 0;
        const directPath = path.join(tmpDir, "direct.json");
        const directRes = await writeJsonAtomicWithBackup(directPath, { ok: true });
        assert.equal(directRes.committed, true);
        assert.equal(directRes.backupRefreshed, false);
        assert.equal(directRes.backupError?.code, "EIO");
        assert.deepEqual(JSON.parse(await fsp.readFile(directPath, "utf8")), { ok: true });

        // Verify updateStoredConfig still commits and invalidates cache when Phase 3 .bak rename fails.
        bakRenameFailures = 0;
        const updatedCfg = await updateStoredConfig({ timeoutMs: 88000 }, env);
        assert.equal(updatedCfg.timeoutMs, 88000);
        assert.equal(readStoredConfigSync(env).timeoutMs, 88000);
        await assertNoStrayTempOrLockFiles(tmpDir);
      } finally {
        fsp.rename = origRename;
      }

      // 2. Empty session: simulate Phase 2 primary .json rename returning EIO once, then succeeding on retry.
      let primaryRenameFailures = 0;
      fsp.rename = async (src, dst) => {
        if (String(dst).endsWith("retry_primary_eio.json") && primaryRenameFailures === 0) {
          primaryRenameFailures++;
          throw Object.assign(new Error("simulated primary rename EIO"), { code: "EIO" });
        }
        return origRename(src, dst);
      };

      try {
        let attempts = 0;
        let firstError = null;
        let saved = null;
        while (attempts < 2) {
          attempts++;
          try {
            saved = await appendSessionTurn(
              "retry_primary_eio",
              "codex/gpt-6.2-sol",
              "retry prompt",
              "retry reply",
              env,
            );
            break;
          } catch (err) {
            firstError = err;
            // On primary commit failure, primary file must still be empty before retry.
            const mid = await loadSessionHistory("retry_primary_eio", env);
            assert.equal(mid.messages.length, 0);
          }
        }

        assert.equal(primaryRenameFailures, 1);
        assert.equal(firstError?.code, "EIO");
        assert.equal(attempts, 2, "Primary commit failure must throw so caller retries");
        assert.equal(saved.messages.length, 2);
        assert.equal(saved.backupRefreshed, true);
        assert.equal(saved.backupError, null);

        const history = await loadSessionHistory("retry_primary_eio", env);
        assert.equal(history.messages.length, 2);
        assert.deepEqual(
          history.messages.map((m) => m.content),
          ["retry prompt", "retry reply"],
        );
        const bakData = JSON.parse(
          await fsp.readFile(getBackupPath(path.join(sessionsDir, "retry_primary_eio.json")), "utf8"),
        );
        assert.equal(bakData.messages.length, 2);
        await assertNoStrayTempOrLockFiles(sessionsDir);
      } finally {
        fsp.rename = origRename;
      }
    });
  });
});

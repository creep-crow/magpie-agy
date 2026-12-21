import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  startMagpieSwarm,
  stopMagpieSwarm,
  getMagpieSwarmSnapshot
} from "./swarm-engine.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SWARM_ENGINE_PATH = path.join(__dirname, "swarm-engine.mjs");

function runGit(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  });
}

async function createMockGateway() {
  const server = http.createServer((req, res) => {
    if (req.url && req.url.includes("/v1/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            {
              id: "codex/gpt-6.2-astra",
              owned_by: "codex",
              display_name: "GPT-6.2 Astra",
              tool_call: true
            }
          ]
        })
      );
      return;
    }
    // Keep completion requests open until aborted by stopMagpieSwarm
    res.writeHead(200, { "Content-Type": "application/json" });
    const timer = setTimeout(() => {
      if (!res.writableEnded) {
        res.end(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: "done" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 5 }
          })
        );
      }
    }, 30_000);
    timer.unref?.();
    req.on("close", () => clearTimeout(timer));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections?.();
      })
  };
}

async function waitForWorktrees(swarmId, env, expectedCount, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snap = await getMagpieSwarmSnapshot(swarmId, env);
    const created = (snap?.workers || []).filter((w) => w.isolatedWorktree && w.worktreePath);
    if (created.length >= expectedCount) {
      return snap;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for ${expectedCount} worktrees to be created for ${swarmId}`);
}

test("live-runtime stop handles partial cleanup failure, persists remaining path, and recovers after process restart", async () => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-live-stop-partial-"));
  const repoDir = path.join(tmpRoot, "repo");
  const dataDir = path.join(tmpRoot, "data");
  await fsp.mkdir(repoDir, { recursive: true });
  await fsp.mkdir(dataDir, { recursive: true });

  const gateway = await createMockGateway();
  let lockedSubDir = null;

  try {
    runGit(["init"], repoDir);
    runGit(["config", "user.email", "test@magpie.local"], repoDir);
    runGit(["config", "user.name", "Magpie Test"], repoDir);
    runGit(["config", "core.autocrlf", "false"], repoDir);
    await fsp.writeFile(path.join(repoDir, "README.md"), "# test\n", "utf8");
    runGit(["add", "."], repoDir);
    runGit(["commit", "-m", "init"], repoDir);

    const env = {
      ...process.env,
      PLUGIN_DATA: dataDir,
      MAGPIE_BASE_URL: gateway.baseUrl,
      MAGPIE_API_KEY: "test-key"
    };

    const { swarmId } = await startMagpieSwarm(
      {
        title: "Live Partial Cleanup Test",
        workspaceRoot: repoDir,
        model: "codex/gpt-6.2-astra",
        allowWrite: true,
        isolatedWorktree: true,
        workers: [
          { name: "worker_ok", task: "Edit file A", isolatedWorktree: true },
          { name: "worker_busy", task: "Edit file B", isolatedWorktree: true }
        ]
      },
      env
    );

    const runningSnap = await waitForWorktrees(swarmId, env, 2);
    const wtOkPath = runningSnap.workers.find((w) => w.name === "worker_ok").worktreePath;
    const wtBusyPath = runningSnap.workers.find((w) => w.name === "worker_busy").worktreePath;
    assert.ok(wtOkPath && fs.existsSync(wtOkPath));
    assert.ok(wtBusyPath && fs.existsSync(wtBusyPath));

    // Lock worker_busy directory so real cleanupSwarmWorktrees fails on it
    const canEnforceChmod = typeof process.getuid === "function" && process.getuid() !== 0;
    if (canEnforceChmod) {
      lockedSubDir = path.join(wtBusyPath, "locked_dir");
      await fsp.mkdir(lockedSubDir, { recursive: true });
      await fsp.writeFile(path.join(lockedSubDir, "in-use.txt"), "busy\n", "utf8");
      await fsp.chmod(lockedSubDir, 0o555);
    }

    // Stop live swarm with cleanupWorktrees=true
    const stoppedLive = await stopMagpieSwarm(
      swarmId,
      env,
      canEnforceChmod
        ? { cleanupWorktrees: true }
        : {
            cleanupWorktrees: true,
            _cleanupWorktrees: async () => {
              await fsp.rm(wtOkPath, { recursive: true, force: true });
              return {
                removed: [path.resolve(wtOkPath)],
                errors: [`Failed to remove worktree ${wtBusyPath}: EBUSY: locked`]
              };
            }
          }
    );

    assert.equal(stoppedLive.status, "stopped");
    assert.equal(stoppedLive.worktreesCleanedUp, false);
    assert.ok(stoppedLive.worktreeCleanupErrors.length > 0);
    assert.equal(stoppedLive.workers.find((w) => w.name === "worker_ok")?.worktreePath, null);
    assert.equal(stoppedLive.workers.find((w) => w.name === "worker_busy")?.worktreePath, wtBusyPath);
    assert.equal(fs.existsSync(wtOkPath), false);
    assert.equal(fs.existsSync(wtBusyPath), true);

    // Unlock the directory before simulating a full process restart
    if (lockedSubDir) {
      await fsp.chmod(lockedSubDir, 0o755);
      lockedSubDir = null;
    }

    // Spawn a fresh Node process (empty activeSwarms) to verify post-restart disk recovery
    const childScript = `
      import { pathToFileURL } from "node:url";
      const mod = await import(pathToFileURL(${JSON.stringify(SWARM_ENGINE_PATH)}).href);
      const before = await mod.getMagpieSwarmSnapshot(${JSON.stringify(swarmId)}, process.env);
      const after = await mod.stopMagpieSwarm(${JSON.stringify(swarmId)}, process.env, { cleanupWorktrees: true });
      process.stdout.write(JSON.stringify({ before, after }));
    `;
    const childOut = execFileSync(process.execPath, ["--input-type=module", "-e", childScript], {
      env,
      encoding: "utf8"
    });
    const { before, after } = JSON.parse(childOut);

    // Before retry (immediately after restart), failed path & error are still intact
    assert.equal(before.worktreesCleanedUp, false);
    assert.ok(before.worktreeCleanupErrors.length > 0);
    assert.equal(before.workers.find((w) => w.name === "worker_ok")?.worktreePath, null);
    assert.equal(before.workers.find((w) => w.name === "worker_busy")?.worktreePath, wtBusyPath);

    // After retry in the fresh process, remaining worktree is removed & errors cleared
    assert.equal(after.worktreesCleanedUp, true);
    assert.deepEqual(after.worktreeCleanupErrors, []);
    assert.equal(after.workers.find((w) => w.name === "worker_busy")?.worktreePath, null);
    assert.equal(fs.existsSync(wtBusyPath), false);
  } finally {
    if (lockedSubDir) {
      await fsp.chmod(lockedSubDir, 0o755).catch(() => {});
    }
    await gateway.close().catch(() => {});
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("live-runtime stop does not swallow cleanupSwarmWorktrees thrown exceptions", async () => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-live-stop-throw-"));
  const repoDir = path.join(tmpRoot, "repo");
  const dataDir = path.join(tmpRoot, "data");
  await fsp.mkdir(repoDir, { recursive: true });
  await fsp.mkdir(dataDir, { recursive: true });

  const gateway = await createMockGateway();

  try {
    runGit(["init"], repoDir);
    runGit(["config", "user.email", "test@magpie.local"], repoDir);
    runGit(["config", "user.name", "Magpie Test"], repoDir);
    runGit(["config", "core.autocrlf", "false"], repoDir);
    await fsp.writeFile(path.join(repoDir, "README.md"), "# test\n", "utf8");
    runGit(["add", "."], repoDir);
    runGit(["commit", "-m", "init"], repoDir);

    const env = {
      ...process.env,
      PLUGIN_DATA: dataDir,
      MAGPIE_BASE_URL: gateway.baseUrl,
      MAGPIE_API_KEY: "test-key"
    };

    const { swarmId } = await startMagpieSwarm(
      {
        title: "Live Throw Cleanup Test",
        workspaceRoot: repoDir,
        model: "codex/gpt-6.2-astra",
        allowWrite: true,
        isolatedWorktree: true,
        workers: [{ name: "worker_a", task: "Edit file A", isolatedWorktree: true }]
      },
      env
    );

    const runningSnap = await waitForWorktrees(swarmId, env, 1);
    const wtPath = runningSnap.workers[0].worktreePath;
    assert.ok(wtPath && fs.existsSync(wtPath));

    const stopped = await stopMagpieSwarm(swarmId, env, {
      cleanupWorktrees: true,
      _cleanupWorktrees: async () => {
        throw new Error("EPERM: simulated worktree lock");
      }
    });

    assert.equal(stopped.status, "stopped");
    assert.equal(stopped.worktreesCleanedUp, false);
    assert.ok(stopped.worktreeCleanupErrors.some((e) => e.includes("EPERM: simulated worktree lock")));
    assert.equal(stopped.workers[0].worktreePath, wtPath);
    assert.equal(fs.existsSync(wtPath), true);

    // Retry on the live runtime recovers cleanly
    const recovered = await stopMagpieSwarm(swarmId, env, { cleanupWorktrees: true });
    assert.equal(recovered.worktreesCleanedUp, true);
    assert.deepEqual(recovered.worktreeCleanupErrors, []);
    assert.equal(recovered.workers[0].worktreePath, null);
    assert.equal(fs.existsSync(wtPath), false);
  } finally {
    await gateway.close().catch(() => {});
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

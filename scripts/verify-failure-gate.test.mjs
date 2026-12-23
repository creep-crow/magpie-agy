import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runBoundedShellCommand } from "./agent-loop.mjs";
import { formatSwarmSnapshotMarkdown } from "./mcp-server.mjs";
import { startMagpieSwarm, stopMagpieSwarm } from "./swarm-engine.mjs";

function runGit(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

async function createTempGitRepo(prefix) {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  const repoDir = path.join(tmpRoot, "repo");
  const dataDir = path.join(tmpRoot, "data");
  await fsp.mkdir(repoDir, { recursive: true });
  await fsp.mkdir(dataDir, { recursive: true });

  runGit(["init"], repoDir);
  runGit(["config", "user.email", "test@magpie.local"], repoDir);
  runGit(["config", "user.name", "Magpie Test"], repoDir);
  runGit(["config", "core.autocrlf", "false"], repoDir);
  await fsp.writeFile(path.join(repoDir, "README.md"), "# test\n", "utf8");
  runGit(["add", "."], repoDir);
  runGit(["commit", "-m", "init"], repoDir);

  return { tmpRoot, repoDir, dataDir };
}

async function createMockGateway(onChatCompletion) {
  const server = http.createServer((req, res) => {
    if (req.url?.includes("/v1/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            {
              id: "codex/gpt-6.2-astra",
              owned_by: "codex",
              display_name: "GPT-6.2 Astra",
              tool_call: true,
            },
          ],
        }),
      );
      return;
    }

    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        const reply = await onChatCompletion(body, req);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [{ message: reply, finish_reason: reply.tool_calls ? "tool_calls" : "stop" }],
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

function getWorkerNameFromMessages(messages) {
  const systemText = String(messages?.[0]?.content || "");
  const match = systemText.match(/You are worker @([^\s(]+)/);
  return match ? match[1] : "unknown";
}

function buildNodeVerifyCommand(script, platform = process.platform, execPath = process.execPath) {
  if (platform === "win32") {
    const psQuote = (value) => `'${String(value).replace(/'/g, "''")}'`;
    return `& ${psQuote(execPath)} -e ${psQuote(script)}`;
  }
  const shQuote = (value) => `'${String(value).replace(/'/g, "'\\''")}'`;
  return `${shQuote(execPath)} -e ${shQuote(script)}`;
}

test("non-zero verifyCommand fails worker, cascades downstream DAG, skips autoMergeWorktrees, and marks swarm failed", async () => {
  const { tmpRoot, repoDir, dataDir } = await createTempGitRepo("magpie-verify-fail-");
  const callsByWorker = new Map();

  const gateway = await createMockGateway((body) => {
    const workerName = getWorkerNameFromMessages(body.messages);
    const count = (callsByWorker.get(workerName) || 0) + 1;
    callsByWorker.set(workerName, count);

    if (workerName === "builder") {
      if (count === 1) {
        return {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: "call_write_broken",
              type: "function",
              function: {
                name: "write_file",
                arguments: JSON.stringify({
                  path: "broken.txt",
                  content: "unverified broken change\n",
                }),
              },
            },
          ],
        };
      }
      return {
        role: "assistant",
        content: "Attempted change, returning plain text despite failing verification.",
      };
    }

    return {
      role: "assistant",
      content: "Downstream should never run.",
    };
  });

  let swarmId = null;
  const env = {
    ...process.env,
    PLUGIN_DATA: dataDir,
    MAGPIE_BASE_URL: gateway.baseUrl,
    MAGPIE_API_KEY: "test-key",
  };

  try {
    const res = await startMagpieSwarm(
      {
        title: "Verify Failure Gate Test",
        workspaceRoot: repoDir,
        model: "codex/gpt-6.2-astra",
        endpoint: "chat",
        background: false,
        allowWrite: true,
        allowShell: true,
        isolatedWorktree: true,
        autoMergeWorktrees: true,
        workers: [
          {
            name: "builder",
            role: "coder",
            task: "Write broken.txt",
            isolatedWorktree: true,
            allowWrite: true,
            allowShell: true,
            verifyCommand: buildNodeVerifyCommand("process.exit(1)"),
            maxSteps: 6,
          },
          {
            name: "downstream",
            role: "reviewer",
            dependsOn: ["builder"],
            task: "Inspect builder output",
            allowWrite: false,
            allowShell: false,
            isolatedWorktree: false,
          },
        ],
      },
      env,
    );

    swarmId = res.swarmId;
    const snap = res.snapshot;
    const builder = snap.workers.find((w) => w.name === "builder");
    const downstream = snap.workers.find((w) => w.name === "downstream");

    assert.equal(snap.status, "failed");
    assert.equal(builder.status, "failed");
    assert.equal(builder.verifyResult?.exitCode, 1);
    assert.match(String(builder.error || ""), /exit code 1/i);
    assert.ok(String(builder.error || "").includes(builder.verifyCommand));
    assert.equal(builder.lastSummary, "Attempted change, returning plain text despite failing verification.");

    // Downstream DAG dependent must cascade to failed and never invoke the model
    assert.equal(downstream.status, "failed");
    assert.equal(callsByWorker.get("downstream") || 0, 0);

    // System failure message posted, no [done] message from builder
    assert.ok(
      snap.board.some((m) => m.from === "system" && m.kind === "system" && m.text.includes("Worker @builder failed:")),
      "Expected system board message recording builder failure",
    );
    assert.equal(
      snap.board.some((m) => m.from === "builder" && m.kind === "done"),
      false,
      "Failed builder must not post a done board message",
    );

    // autoMergeWorktrees must be skipped and broken.txt must NOT exist in main repo
    assert.equal(snap.worktreeMergeSummary, null);
    assert.equal(fs.existsSync(path.join(repoDir, "broken.txt")), false);
  } finally {
    if (swarmId) {
      await stopMagpieSwarm(swarmId, env, { cleanupWorktrees: true }).catch(() => {});
    }
    await gateway.close();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("passing verifyCommand (exit 0) marks worker done, unlocks downstream, and merges worktree cleanly", async () => {
  const { tmpRoot, repoDir, dataDir } = await createTempGitRepo("magpie-verify-pass-");
  const callsByWorker = new Map();

  const gateway = await createMockGateway((body) => {
    const workerName = getWorkerNameFromMessages(body.messages);
    const count = (callsByWorker.get(workerName) || 0) + 1;
    callsByWorker.set(workerName, count);

    if (workerName === "builder") {
      if (count === 1) {
        return {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: "call_write_good",
              type: "function",
              function: {
                name: "write_file",
                arguments: JSON.stringify({
                  path: "good.txt",
                  content: "verified change\n",
                }),
              },
            },
          ],
        };
      }
      return {
        role: "assistant",
        content: "Wrote good.txt and verified.",
      };
    }

    return {
      role: "assistant",
      content: "Downstream verified builder completion.",
    };
  });

  let swarmId = null;
  const env = {
    ...process.env,
    PLUGIN_DATA: dataDir,
    MAGPIE_BASE_URL: gateway.baseUrl,
    MAGPIE_API_KEY: "test-key",
  };

  try {
    const res = await startMagpieSwarm(
      {
        title: "Verify Pass Test",
        workspaceRoot: repoDir,
        model: "codex/gpt-6.2-astra",
        endpoint: "chat",
        background: false,
        allowWrite: true,
        allowShell: true,
        isolatedWorktree: true,
        autoMergeWorktrees: true,
        workers: [
          {
            name: "builder",
            role: "coder",
            task: "Write good.txt",
            isolatedWorktree: true,
            allowWrite: true,
            allowShell: true,
            verifyCommand: buildNodeVerifyCommand(
              "const fs=require('node:fs'); process.exit(fs.existsSync('good.txt') ? 0 : 1)",
            ),
            maxSteps: 6,
          },
          {
            name: "downstream",
            role: "reviewer",
            dependsOn: ["builder"],
            task: "Review builder",
            allowWrite: false,
            allowShell: false,
            isolatedWorktree: false,
          },
        ],
      },
      env,
    );

    swarmId = res.swarmId;
    const snap = res.snapshot;
    const builder = snap.workers.find((w) => w.name === "builder");
    const downstream = snap.workers.find((w) => w.name === "downstream");

    assert.equal(snap.status, "completed");
    assert.equal(builder.status, "done");
    assert.equal(builder.verifyResult?.exitCode, 0);
    assert.equal(downstream.status, "done");
    assert.equal(snap.worktreeMergeSummary?.ok, true);
    assert.equal(fs.readFileSync(path.join(repoDir, "good.txt"), "utf8"), "verified change\n");
  } finally {
    if (swarmId) {
      await stopMagpieSwarm(swarmId, env, { cleanupWorktrees: true }).catch(() => {});
    }
    await gateway.close();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("final-step edit gets one post-turn verification pass so valid late edits still succeed", async () => {
  const { tmpRoot, repoDir, dataDir } = await createTempGitRepo("magpie-verify-late-edit-");
  const callsByWorker = new Map();

  const gateway = await createMockGateway((body) => {
    const workerName = getWorkerNameFromMessages(body.messages);
    const count = (callsByWorker.get(workerName) || 0) + 1;
    callsByWorker.set(workerName, count);

    if (workerName === "builder") {
      if (count === 1) {
        // Step 1 of maxSteps=1: write file, leaving dirtySinceVerify=true and verifyResult=null
        return {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: "call_write_late",
              type: "function",
              function: {
                name: "write_file",
                arguments: JSON.stringify({
                  path: "late-fix.txt",
                  content: "fixed on final step\n",
                }),
              },
            },
          ],
        };
      }
      // Step-budget wrap-up summary call
      return {
        role: "assistant",
        content: "Applied late fix on final step.",
      };
    }

    return { role: "assistant", content: "ok" };
  });

  let swarmId = null;
  const env = {
    ...process.env,
    PLUGIN_DATA: dataDir,
    MAGPIE_BASE_URL: gateway.baseUrl,
    MAGPIE_API_KEY: "test-key",
  };

  try {
    const res = await startMagpieSwarm(
      {
        title: "Final-Step Late Edit Verification Test",
        workspaceRoot: repoDir,
        model: "codex/gpt-6.2-astra",
        endpoint: "chat",
        background: false,
        allowWrite: true,
        allowShell: true,
        isolatedWorktree: true,
        autoMergeWorktrees: true,
        workers: [
          {
            name: "builder",
            role: "coder",
            task: "Fix late-fix.txt in one step",
            isolatedWorktree: true,
            allowWrite: true,
            allowShell: true,
            verifyCommand: buildNodeVerifyCommand(
              "const fs=require('node:fs'); process.exit(fs.existsSync('late-fix.txt') ? 0 : 1)",
            ),
            maxSteps: 1,
          },
        ],
      },
      env,
    );

    swarmId = res.swarmId;
    const snap = res.snapshot;
    const builder = snap.workers.find((w) => w.name === "builder");

    assert.equal(snap.status, "completed");
    assert.equal(builder.status, "done");
    assert.equal(builder.verifyResult?.exitCode, 0);
    assert.equal(snap.worktreeMergeSummary?.ok, true);
    assert.equal(fs.readFileSync(path.join(repoDir, "late-fix.txt"), "utf8"), "fixed on final step\n");
  } finally {
    if (swarmId) {
      await stopMagpieSwarm(swarmId, env, { cleanupWorktrees: true }).catch(() => {});
    }
    await gateway.close();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("peer handoff (fix_request) keeps worker in waiting state instead of failing verification early", async () => {
  const { tmpRoot, repoDir, dataDir } = await createTempGitRepo("magpie-verify-peer-handoff-");
  const callsByWorker = new Map();

  const gateway = await createMockGateway((body) => {
    const workerName = getWorkerNameFromMessages(body.messages);
    const count = (callsByWorker.get(workerName) || 0) + 1;
    callsByWorker.set(workerName, count);

    if (workerName === "author") {
      if (count === 1) {
        return {
          role: "assistant",
          content: "Initial draft complete without fix.txt.",
        };
      }
      if (count === 2) {
        // Woken up by verifier's fix_request: write the required file
        return {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: "call_author_fix",
              type: "function",
              function: {
                name: "write_file",
                arguments: JSON.stringify({
                  path: "fix.txt",
                  content: "fixed by author\n",
                }),
              },
            },
          ],
        };
      }
      return {
        role: "assistant",
        content: "",
        tool_calls: [
          {
            id: "call_author_finish",
            type: "function",
            function: {
              name: "finish_task",
              arguments: JSON.stringify({
                summary: "Created fix.txt",
                nextMention: "@verifier",
              }),
            },
          },
        ],
      };
    }

    if (workerName === "verifier") {
      if (count === 1) {
        // Post fix_request to author before fix.txt exists
        return {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: "call_verifier_fix_req",
              type: "function",
              function: {
                name: "board_post",
                arguments: JSON.stringify({
                  to: ["@author"],
                  kind: "fix_request",
                  text: "Please create fix.txt so verification passes.",
                }),
              },
            },
          ],
        };
      }
      if (count === 2) {
        // Pause turn after posting fix_request
        return {
          role: "assistant",
          content: "Waiting for @author to create fix.txt.",
        };
      }
      // Woken up after author fixed fix.txt -> now verification passes
      return {
        role: "assistant",
        content: "Verification passed after author fix.",
      };
    }

    return { role: "assistant", content: "ok" };
  });

  let swarmId = null;
  const env = {
    ...process.env,
    PLUGIN_DATA: dataDir,
    MAGPIE_BASE_URL: gateway.baseUrl,
    MAGPIE_API_KEY: "test-key",
  };

  try {
    const res = await startMagpieSwarm(
      {
        title: "Peer Handoff Waiting State Test",
        workspaceRoot: repoDir,
        model: "codex/gpt-6.2-astra",
        endpoint: "chat",
        background: false,
        allowWrite: true,
        allowShell: true,
        isolatedWorktree: false,
        workers: [
          {
            name: "author",
            role: "coder",
            task: "Author changes",
            allowWrite: true,
            allowShell: false,
            isolatedWorktree: false,
          },
          {
            name: "verifier",
            role: "verifier",
            dependsOn: ["author"],
            task: "Verify fix.txt exists; send fix_request to @author if missing",
            allowWrite: false,
            allowShell: true,
            isolatedWorktree: false,
            verifyCommand: buildNodeVerifyCommand(
              "const fs=require('node:fs'); process.exit(fs.existsSync('fix.txt') ? 0 : 1)",
            ),
          },
        ],
      },
      env,
    );

    swarmId = res.swarmId;
    const snap = res.snapshot;
    const author = snap.workers.find((w) => w.name === "author");
    const verifier = snap.workers.find((w) => w.name === "verifier");

    assert.equal(snap.status, "completed");
    assert.equal(author.status, "done");
    assert.equal(author.wakeups, 1);
    assert.equal(verifier.status, "done");
    assert.equal(verifier.wakeups, 1);
    assert.equal(verifier.verifyResult?.exitCode, 0);
    assert.equal(fs.readFileSync(path.join(repoDir, "fix.txt"), "utf8"), "fixed by author\n");
    assert.equal(
      snap.board.some((m) => m.from === "system" && m.text.includes("Worker @verifier failed")),
      false,
      "Verifier must stay waiting on fix_request instead of failing verification early",
    );
  } finally {
    if (swarmId) {
      await stopMagpieSwarm(swarmId, env, { cleanupWorktrees: true }).catch(() => {});
    }
    await gateway.close();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("rework worker failing verification skips reworkRequester wakeup and marks swarm failed", async () => {
  const { tmpRoot, repoDir, dataDir } = await createTempGitRepo("magpie-verify-rework-fail-");
  const callsByWorker = new Map();

  const gateway = await createMockGateway((body) => {
    const workerName = getWorkerNameFromMessages(body.messages);
    const count = (callsByWorker.get(workerName) || 0) + 1;
    callsByWorker.set(workerName, count);

    if (workerName === "author") {
      if (count === 1) {
        // Initial turn passes because good.flag exists initially
        return {
          role: "assistant",
          content: "Initial author work complete.",
        };
      }
      if (count === 2) {
        // Rework turn removes good.flag so verification will fail
        return {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: "call_break_flag",
              type: "function",
              function: {
                name: "write_file",
                arguments: JSON.stringify({
                  path: "good.flag",
                  content: "broken\n",
                }),
              },
            },
          ],
        };
      }
      return {
        role: "assistant",
        content: "Rework attempted but verification still fails.",
      };
    }

    if (workerName === "verifier") {
      if (count === 1) {
        return {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: "call_req_rework",
              type: "function",
              function: {
                name: "board_post",
                arguments: JSON.stringify({
                  to: ["@author"],
                  kind: "fix_request",
                  text: "Please rework good.flag.",
                }),
              },
            },
          ],
        };
      }
      return {
        role: "assistant",
        content: "Waiting for author rework.",
      };
    }

    return { role: "assistant", content: "ok" };
  });

  let swarmId = null;
  const env = {
    ...process.env,
    PLUGIN_DATA: dataDir,
    MAGPIE_BASE_URL: gateway.baseUrl,
    MAGPIE_API_KEY: "test-key",
  };

  try {
    await fsp.writeFile(path.join(repoDir, "good.flag"), "ok\n", "utf8");
    runGit(["add", "."], repoDir);
    runGit(["commit", "-m", "add good.flag"], repoDir);

    const res = await startMagpieSwarm(
      {
        title: "Rework Verification Failure Test",
        workspaceRoot: repoDir,
        model: "codex/gpt-6.2-astra",
        endpoint: "chat",
        background: false,
        allowWrite: true,
        allowShell: true,
        isolatedWorktree: false,
        workers: [
          {
            name: "author",
            role: "coder",
            task: "Author changes",
            allowWrite: true,
            allowShell: true,
            isolatedWorktree: false,
            verifyCommand: buildNodeVerifyCommand(
              "const fs=require('node:fs'); process.exit(fs.readFileSync('good.flag','utf8').trim() === 'ok' ? 0 : 1)",
            ),
            maxSteps: 6,
          },
          {
            name: "verifier",
            role: "verifier",
            dependsOn: ["author"],
            task: "Request rework from @author",
            allowWrite: false,
            allowShell: false,
            isolatedWorktree: false,
          },
        ],
      },
      env,
    );

    swarmId = res.swarmId;
    const snap = res.snapshot;
    const author = snap.workers.find((w) => w.name === "author");
    const verifier = snap.workers.find((w) => w.name === "verifier");

    assert.equal(snap.status, "failed");
    assert.equal(author.status, "failed");
    assert.equal(author.verifyResult?.exitCode, 1);
    assert.equal(author.lastSummary, "Rework attempted but verification still fails.");
    assert.equal(verifier.wakeups, 0, "Failed rework worker must not wake reworkRequester");
    assert.ok(
      snap.board.some((m) => m.from === "system" && m.kind === "system" && m.text.includes("Worker @author failed:")),
    );
  } finally {
    if (swarmId) {
      await stopMagpieSwarm(swarmId, env, { cleanupWorktrees: true }).catch(() => {});
    }
    await gateway.close();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("verification failure appends bounded stderr excerpt (or stdout fallback) to worker.error and board system message", async () => {
  const { tmpRoot, repoDir, dataDir } = await createTempGitRepo("magpie-verify-excerpt-");

  const gateway = await createMockGateway(() => ({
    role: "assistant",
    content: "Done editing, running verification.",
  }));

  const env = {
    ...process.env,
    PLUGIN_DATA: dataDir,
    MAGPIE_BASE_URL: gateway.baseUrl,
    MAGPIE_API_KEY: "test-key",
  };

  const swarmIds = [];
  try {
    // 1. stderr present -> worker.error and system board message include stderr tail
    const stderrRes = await startMagpieSwarm(
      {
        title: "Verify Stderr Excerpt Test",
        workspaceRoot: repoDir,
        model: "codex/gpt-6.2-astra",
        endpoint: "chat",
        background: false,
        allowWrite: false,
        allowShell: true,
        isolatedWorktree: false,
        workers: [
          {
            name: "stderr-worker",
            role: "coder",
            task: "Trigger stderr verification failure",
            allowWrite: false,
            allowShell: true,
            isolatedWorktree: false,
            verifyCommand: buildNodeVerifyCommand(
              "console.log('stdout ok line'); console.error('line 1\\nline 2\\nAssertionError: expected 401 to equal 200'); process.exit(1);",
            ),
            maxSteps: 4,
          },
        ],
      },
      env,
    );
    swarmIds.push(stderrRes.swarmId);
    const stderrWorker = stderrRes.snapshot.workers.find((w) => w.name === "stderr-worker");
    assert.equal(stderrWorker.status, "failed");
    assert.match(String(stderrWorker.error || ""), /stderr:/i);
    assert.ok(String(stderrWorker.error || "").includes("AssertionError: expected 401 to equal 200"));
    assert.ok(
      stderrRes.snapshot.board.some(
        (m) =>
          m.from === "system" &&
          m.kind === "system" &&
          m.text.includes("Worker @stderr-worker failed:") &&
          m.text.includes("AssertionError: expected 401 to equal 200"),
      ),
    );

    // 2. stderr empty -> falls back to stdout tail
    const stdoutRes = await startMagpieSwarm(
      {
        title: "Verify Stdout Fallback Excerpt Test",
        workspaceRoot: repoDir,
        model: "codex/gpt-6.2-astra",
        endpoint: "chat",
        background: false,
        allowWrite: false,
        allowShell: true,
        isolatedWorktree: false,
        workers: [
          {
            name: "stdout-worker",
            role: "coder",
            task: "Trigger stdout-only verification failure",
            allowWrite: false,
            allowShell: true,
            isolatedWorktree: false,
            verifyCommand: buildNodeVerifyCommand(
              "console.log('step 1\\nTests: 1 failed, 3 passed'); process.exit(2);",
            ),
            maxSteps: 4,
          },
        ],
      },
      env,
    );
    swarmIds.push(stdoutRes.swarmId);
    const stdoutWorker = stdoutRes.snapshot.workers.find((w) => w.name === "stdout-worker");
    assert.equal(stdoutWorker.status, "failed");
    assert.match(String(stdoutWorker.error || ""), /stdout:/i);
    assert.ok(String(stdoutWorker.error || "").includes("Tests: 1 failed, 3 passed"));
    assert.ok(
      stdoutRes.snapshot.board.some(
        (m) =>
          m.from === "system" &&
          m.kind === "system" &&
          m.text.includes("Worker @stdout-worker failed:") &&
          m.text.includes("Tests: 1 failed, 3 passed"),
      ),
    );
  } finally {
    for (const id of swarmIds) {
      await stopMagpieSwarm(id, env, { cleanupWorktrees: true }).catch(() => {});
    }
    await gateway.close();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("verification output preserves bounded marked tail after capture (16k) and snapshot (4k) limits including stdout fallback", async () => {
  const { tmpRoot, repoDir, dataDir } = await createTempGitRepo("magpie-verify-tail-limits-");

  const gateway = await createMockGateway(() => ({
    role: "assistant",
    content: "Done editing, running verbose verification.",
  }));

  const env = {
    ...process.env,
    PLUGIN_DATA: dataDir,
    MAGPIE_BASE_URL: gateway.baseUrl,
    MAGPIE_API_KEY: "test-key",
  };

  const swarmIds = [];
  try {
    // 1. Direct capture-layer check (> 16,000 chars on both stdout and stderr)
    const captureStderrToken = "UNIQUE_CAPTURE_STDERR_ERR_9911";
    const captureStdoutToken = "UNIQUE_CAPTURE_STDOUT_ERR_9912";
    const captureCmd = buildNodeVerifyCommand(
      [
        "const chunk = 'progress-capture-line-' + 'P'.repeat(180) + '\\n';",
        "for (let i = 0; i < 110; i++) { process.stdout.write(chunk); process.stderr.write(chunk); }",
        `process.stdout.write('${captureStdoutToken}\\n');`,
        `process.stderr.write('${captureStderrToken}\\n');`,
        "process.exitCode = 1;",
      ].join(" "),
    );
    const captureRes = await runBoundedShellCommand(captureCmd, repoDir, 30);
    assert.equal(captureRes.exitCode, 1);
    assert.ok(captureRes.stderr.length <= 16_000, `capture stderr exceeded 16k limit: ${captureRes.stderr.length}`);
    assert.ok(captureRes.stdout.length <= 16_000, `capture stdout exceeded 16k limit: ${captureRes.stdout.length}`);
    assert.ok(captureRes.stderr.startsWith("... [truncated; showing tail]\n"));
    assert.ok(captureRes.stdout.startsWith("... [truncated; showing tail]\n"));
    assert.ok(captureRes.stderr.includes(captureStderrToken));
    assert.ok(captureRes.stdout.includes(captureStdoutToken));

    // 2. End-to-end swarm stderr after > 16,000 chars (exceeds both 16k capture and 4k snapshot limits)
    const stderrFinalToken = "AssertionError: UNIQUE_STDERR_TAIL_AFTER_BOTH_LIMITS_7741";
    const stderrSwarm = await startMagpieSwarm(
      {
        title: "Verify Stderr Tail After Both Limits",
        workspaceRoot: repoDir,
        model: "codex/gpt-6.2-astra",
        endpoint: "chat",
        background: false,
        allowWrite: false,
        allowShell: true,
        isolatedWorktree: false,
        workers: [
          {
            name: "verbose-stderr-worker",
            role: "coder",
            task: "Run verbose failing verification on stderr",
            allowWrite: false,
            allowShell: true,
            isolatedWorktree: false,
            verifyCommand: buildNodeVerifyCommand(
              [
                "const pad = 'progress-stderr-' + 'x'.repeat(180) + '\\n';",
                "for (let i = 0; i < 115; i++) process.stderr.write(pad);",
                `process.stderr.write('${stderrFinalToken}\\n');`,
                "process.exitCode = 1;",
              ].join(" "),
            ),
            maxSteps: 4,
          },
        ],
      },
      env,
    );
    swarmIds.push(stderrSwarm.swarmId);
    const stderrWorker = stderrSwarm.snapshot.workers.find((w) => w.name === "verbose-stderr-worker");
    assert.equal(stderrWorker.status, "failed");
    assert.ok(
      stderrWorker.verifyResult.stderr.length <= 4000,
      `snapshot stderr exceeded 4k limit: ${stderrWorker.verifyResult.stderr.length}`,
    );
    assert.ok(stderrWorker.verifyResult.stderr.startsWith("... [truncated; showing tail]\n"));
    assert.ok(stderrWorker.verifyResult.stderr.includes(stderrFinalToken));
    assert.match(String(stderrWorker.error || ""), /stderr:/i);
    assert.ok(String(stderrWorker.error || "").includes(stderrFinalToken));
    assert.ok(
      stderrSwarm.snapshot.board.some(
        (m) =>
          m.from === "system" &&
          m.kind === "system" &&
          m.text.includes("Worker @verbose-stderr-worker failed:") &&
          m.text.includes(stderrFinalToken),
      ),
    );
    const stderrMd = formatSwarmSnapshotMarkdown(stderrSwarm.snapshot);
    assert.ok(stderrMd.includes("- **Verify stderr**:"));
    assert.ok(stderrMd.includes(stderrFinalToken));

    // 3. End-to-end swarm stdout fallback after > 16,000 chars (empty stderr)
    const stdoutFinalToken = "AssertionError: UNIQUE_STDOUT_FALLBACK_AFTER_BOTH_LIMITS_8852";
    const stdoutSwarm = await startMagpieSwarm(
      {
        title: "Verify Stdout Fallback Tail After Both Limits",
        workspaceRoot: repoDir,
        model: "codex/gpt-6.2-astra",
        endpoint: "chat",
        background: false,
        allowWrite: false,
        allowShell: true,
        isolatedWorktree: false,
        workers: [
          {
            name: "verbose-stdout-worker",
            role: "coder",
            task: "Run verbose failing verification on stdout only",
            allowWrite: false,
            allowShell: true,
            isolatedWorktree: false,
            verifyCommand: buildNodeVerifyCommand(
              [
                "const pad = 'progress-stdout-' + 'y'.repeat(180) + '\\n';",
                "for (let i = 0; i < 115; i++) process.stdout.write(pad);",
                `process.stdout.write('${stdoutFinalToken}\\n');`,
                "process.exitCode = 2;",
              ].join(" "),
            ),
            maxSteps: 4,
          },
        ],
      },
      env,
    );
    swarmIds.push(stdoutSwarm.swarmId);
    const stdoutWorker = stdoutSwarm.snapshot.workers.find((w) => w.name === "verbose-stdout-worker");
    assert.equal(stdoutWorker.status, "failed");
    assert.equal(stdoutWorker.verifyResult.stderr, "");
    assert.ok(
      stdoutWorker.verifyResult.stdout.length <= 4000,
      `snapshot stdout exceeded 4k limit: ${stdoutWorker.verifyResult.stdout.length}`,
    );
    assert.ok(stdoutWorker.verifyResult.stdout.startsWith("... [truncated; showing tail]\n"));
    assert.ok(stdoutWorker.verifyResult.stdout.includes(stdoutFinalToken));
    assert.match(String(stdoutWorker.error || ""), /stdout:/i);
    assert.ok(String(stdoutWorker.error || "").includes(stdoutFinalToken));
    assert.ok(
      stdoutSwarm.snapshot.board.some(
        (m) =>
          m.from === "system" &&
          m.kind === "system" &&
          m.text.includes("Worker @verbose-stdout-worker failed:") &&
          m.text.includes(stdoutFinalToken),
      ),
    );
    const stdoutMd = formatSwarmSnapshotMarkdown(stdoutSwarm.snapshot);
    assert.ok(stdoutMd.includes("- **Verify stdout**:"));
    assert.ok(stdoutMd.includes(stdoutFinalToken));
  } finally {
    for (const id of swarmIds) {
      await stopMagpieSwarm(id, env, { cleanupWorktrees: true }).catch(() => {});
    }
    await gateway.close();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

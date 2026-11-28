import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import fsp from "node:fs/promises";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.join(__dirname, "mcp-server.mjs");
const WORKSPACE_ROOT = path.resolve(__dirname, "..");

function createMcpTestClient(envOverrides = {}) {
  const child = spawn(process.execPath, [SERVER_PATH], {
    cwd: WORKSPACE_ROOT,
    env: { ...process.env, ...envOverrides },
    stdio: ["pipe", "pipe", "pipe"]
  });

  let buf = "";
  let nextId = 1;
  const pending = new Map();
  let stderrLog = "";

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderrLog += chunk;
  });

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.method === "roots/list" && msg.id !== undefined) {
        child.stdin.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              roots: [{ uri: `file:///${WORKSPACE_ROOT.replace(/\\/g, "/")}`, name: "magpie-agy" }]
            }
          }) + "\n"
        );
        continue;
      }
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      }
    }
  });

  child.on("exit", (code) => {
    for (const { reject } of pending.values()) {
      reject(new Error(`MCP server exited unexpectedly (code ${code}). Stderr:\n${stderrLog}`));
    }
    pending.clear();
  });

  const request = (method, params = {}) => {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  };

  const notify = (method, params = {}) => {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  };

  const close = () => {
    child.stdin.end();
  };

  return { request, notify, close };
}

function runGit(args, cwd) {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed (exit ${res.status}): ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

async function main() {
  const tmpDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-bridge-test-"));
  const tmpDagDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-swarm-dag-"));
  const tmpGitDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-swarm-git-"));
  const client = createMcpTestClient({ PLUGIN_DATA: tmpDataDir });

  try {
    console.log("1. Testing MCP initialize (v2.0.0 + resources), tools/list _meta, resources/read & silent startup...");
    assert.equal(fs.existsSync(path.join(WORKSPACE_ROOT, "hooks.json")), false, "hooks.json must not exist");
    assert.equal(
      fs.existsSync(path.join(WORKSPACE_ROOT, "scripts", "session-hook.mjs")),
      false,
      "scripts/session-hook.mjs must not exist"
    );

    const initRes = await client.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: { roots: { listChanged: true } },
      clientInfo: { name: "antigravity-self-test", version: "2.0.0" }
    });
    assert.equal(initRes.serverInfo.version, "2.0.0");
    assert.ok(initRes.capabilities?.tools && typeof initRes.capabilities.tools === "object");
    assert.ok(initRes.capabilities?.resources && typeof initRes.capabilities.resources === "object");
    client.notify("notifications/initialized", {});

    const toolsRes = await client.request("tools/list", {});
    const toolMap = new Map(toolsRes.tools.map((t) => [t.name, t]));
    const expectedModelTools = [
      "magpie_swarm",
      "magpie_swarm_control",
      "open_magpie_swarm",
      "magpie_agent_task",
      "magpie_list_models",
      "magpie_ask",
      "magpie_batch",
      "magpie_council",
      "magpie_config"
    ];
    const expectedAppTools = [
      "magpie_ui_list_swarms",
      "magpie_ui_get_swarm",
      "magpie_ui_post_message",
      "magpie_ui_stop_swarm",
      "magpie_ui_merge_worktrees",
      "magpie_ui_start_swarm"
    ];
    for (const name of [...expectedModelTools, ...expectedAppTools]) {
      assert.ok(toolMap.has(name), `Missing expected MCP tool: ${name}`);
    }

    assert.equal(toolMap.get("magpie_swarm")?._meta?.ui?.resourceUri, "ui://magpie/swarm.html");
    assert.equal(toolMap.get("magpie_swarm_control")?._meta?.ui?.resourceUri, "ui://magpie/swarm.html");
    const openTool = toolMap.get("open_magpie_swarm");
    assert.equal(openTool?._meta?.ui?.resourceUri, "ui://magpie/swarm.html");
    const entrypoints = openTool?._meta?.["com.google.antigravity/ui"]?.entrypoints || [];
    assert.ok(
      entrypoints.some((e) => e.type === "aux_pane" && e.title === "Magpie 蜂群看板"),
      "open_magpie_swarm missing aux_pane entrypoint"
    );
    assert.ok(
      entrypoints.some((e) => e.type === "global" && e.title === "Magpie 蜂群看板"),
      "open_magpie_swarm missing global entrypoint"
    );
    assert.ok(!openTool.inputSchema?.required?.length, "open_magpie_swarm must have all arguments optional");

    for (const appToolName of expectedAppTools) {
      assert.deepEqual(
        toolMap.get(appToolName)?._meta?.ui?.visibility,
        ["app"],
        `${appToolName} must declare _meta.ui.visibility = ['app']`
      );
    }

    const resourcesList = await client.request("resources/list", {});
    const uiResMeta = resourcesList.resources.find((r) => r.uri === "ui://magpie/swarm.html");
    assert.ok(uiResMeta, "ui://magpie/swarm.html missing from resources/list");
    assert.equal(uiResMeta.mimeType, "text/html;profile=mcp-app");
    assert.equal(uiResMeta._meta?.ui?.prefersBorder, false);

    const resourceRead = await client.request("resources/read", { uri: "ui://magpie/swarm.html" });
    const uiContent = resourceRead.contents?.[0];
    assert.ok(uiContent, "resources/read returned empty contents");
    assert.equal(uiContent.uri, "ui://magpie/swarm.html");
    assert.equal(uiContent.mimeType, "text/html;profile=mcp-app");
    assert.equal(uiContent._meta?.ui?.prefersBorder, false);
    const html = uiContent.text || "";
    const htmlBytes = Buffer.byteLength(html, "utf8");
    assert.ok(htmlBytes > 1024 && htmlBytes < 1024 * 1024, `Unexpected Swarm UI HTML size: ${htmlBytes} bytes`);
    assert.ok(/<!doctype html>/i.test(html) && /<script[\s>]/i.test(html), "Swarm UI HTML missing doctype or inline script");
    assert.ok(/<html[^>]+lang=["']zh-CN["']/i.test(html), "Swarm UI HTML missing lang='zh-CN'");
    assert.ok(html.includes("<title>Magpie 蜂群看板</title>"), "Swarm UI HTML missing Chinese title");
    assert.ok(!/<script[^>]+src=["']https?:/i.test(html), "Swarm UI HTML must not load external scripts");
    console.log(
      `   OK -> ${toolsRes.tools.length} tools verified, ui://magpie/swarm.html ready (${(htmlBytes / 1024).toFixed(1)} KiB)`
    );

    console.log("2. Testing open_magpie_swarm({}) entrypoint launch & app-only UI tool...");
    const openEmptyRes = await client.request("tools/call", {
      name: "open_magpie_swarm",
      arguments: {}
    });
    assert.ok(!openEmptyRes.isError, openEmptyRes.content?.[0]?.text);
    assert.ok(openEmptyRes.structuredContent?.gateway, "open_magpie_swarm missing structuredContent.gateway");
    assert.ok(Array.isArray(openEmptyRes.structuredContent?.swarms), "open_magpie_swarm missing structuredContent.swarms");
    assert.equal(openEmptyRes.structuredContent.gateway.online, true, "Expected local Magpie gateway to be online");
    const uiListRes = await client.request("tools/call", {
      name: "magpie_ui_list_swarms",
      arguments: {}
    });
    assert.ok(!uiListRes.isError, uiListRes.content?.[0]?.text);
    assert.ok(Array.isArray(uiListRes.structuredContent?.swarms));
    console.log(
      `   OK -> open_magpie_swarm({}) returned gateway online (${openEmptyRes.structuredContent.gateway.modelCount} external models)`
    );

    console.log("3. Testing ToS guardrail (agy/* blocked) & native default effort / 1x tier...");
    const blockedRes = await client.request("tools/call", {
      name: "magpie_ask",
      arguments: { model: "agy/gemini-4-neon", prompt: "Hello" }
    });
    assert.equal(blockedRes.isError, true);
    assert.ok(blockedRes.content[0].text.includes("ToS"));

    const askDefault = await client.request("tools/call", {
      name: "magpie_ask",
      arguments: {
        model: "terra",
        files: ["plugin.json:1-8"],
        prompt: "What is the exact 'version' value in plugin.json? Reply with ONLY that version string."
      }
    });
    const askText = askDefault.content[0].text;
    assert.ok(!askDefault.isError, askText);
    assert.ok(askText.includes("2.0.0"), askText);
    assert.ok(askText.includes("effort=`default`"), askText);
    assert.ok(!askText.includes("tier="), askText);
    console.log("   OK -> agy/* blocked; native default effort & 1x standard tier preserved");

    console.log("4. Testing live magpie_swarm DAG (Phase 0 Author -> Phase 1 Verifier @mention) & magpie_swarm_control...");
    await fsp.writeFile(path.join(tmpDagDir, "math.js"), "export const add = (a, b) => a - b;\n", "utf8");
    const tDag = performance.now();
    const dagRes = await client.request("tools/call", {
      name: "magpie_swarm",
      arguments: {
        title: "DAG Author-Verifier Self-Test",
        model: "codex-terra",
        workspaceRoot: tmpDagDir,
        allowWrite: true,
        allowShell: true,
        workers: [
          {
            name: "author",
            role: "author",
            seedFiles: ["math.js"],
            task:
              "Fix the bug in math.js so add(a, b) returns a + b. Then call board_post to '@verifier' (kind 'handoff') stating math.js is fixed, and finish with finish_task.",
            verifyCommand:
              "node -e \"import('./math.js').then(m => { if (m.add(2,3)!==5) process.exit(1); console.log('MATH_OK'); })\""
          },
          {
            name: "verifier",
            role: "verifier",
            dependsOn: ["author"],
            allowWrite: false,
            allowShell: true,
            seedFiles: ["math.js"],
            task:
              "Read the board using board_read and inspect math.js to confirm add(a, b) returns a + b. Post a concise review to '@author' using board_post (kind 'review') confirming verification passed, then call finish_task."
          }
        ]
      }
    });
    const dagSec = ((performance.now() - tDag) / 1000).toFixed(2);
    assert.ok(!dagRes.isError, dagRes.content?.[0]?.text);
    const dagSnapshot = dagRes.structuredContent?.swarm;
    assert.ok(dagSnapshot?.swarmId, "magpie_swarm missing structuredContent.swarm.swarmId");
    assert.ok(
      Buffer.byteLength(JSON.stringify(dagRes.structuredContent), "utf8") < 512 * 1024,
      "structuredContent exceeded 512 KiB budget"
    );
    assert.equal(dagSnapshot.status, "completed", `Expected completed DAG swarm, got ${dagSnapshot.status}`);
    const authorW = dagSnapshot.workers.find((w) => w.name === "author");
    const verifierW = dagSnapshot.workers.find((w) => w.name === "verifier");
    assert.ok(authorW && verifierW, "Expected author and verifier workers in snapshot");
    assert.equal(authorW.phase, 0, `Expected author phase 0, got ${authorW.phase}`);
    assert.equal(verifierW.phase, 1, `Expected verifier phase 1, got ${verifierW.phase}`);
    assert.equal(authorW.status, "done", `author status=${authorW.status}`);
    assert.equal(verifierW.status, "done", `verifier status=${verifierW.status}`);
    assert.equal(authorW.verifyResult?.exitCode, 0, "author verifyCommand did not pass");

    const boardMsgs = dagSnapshot.board || [];
    assert.ok(boardMsgs.length >= 2, `Expected >=2 board messages, got ${boardMsgs.length}`);
    const hasInterWorkerPost = boardMsgs.some(
      (m) =>
        (m.from === "author" || m.from === "verifier") &&
        (m.kind === "handoff" ||
          m.kind === "review" ||
          m.kind === "message" ||
          m.kind === "done" ||
          (Array.isArray(m.to) && m.to.some((t) => String(t).includes("@"))))
    );
    assert.ok(hasInterWorkerPost, "Expected inter-worker board communication between author and verifier");

    const fixedMath = await fsp.readFile(path.join(tmpDagDir, "math.js"), "utf8");
    assert.ok(fixedMath.includes("+"), `math.js not fixed:\n${fixedMath}`);

    const statusRes = await client.request("tools/call", {
      name: "magpie_swarm_control",
      arguments: { action: "status", swarmId: dagSnapshot.swarmId }
    });
    assert.ok(!statusRes.isError, statusRes.content?.[0]?.text);
    assert.equal(statusRes.structuredContent?.swarm?.swarmId, dagSnapshot.swarmId);

    const boardRes = await client.request("tools/call", {
      name: "magpie_swarm_control",
      arguments: { action: "board", swarmId: dagSnapshot.swarmId, sinceSeq: 0 }
    });
    assert.ok(!boardRes.isError, boardRes.content?.[0]?.text);
    assert.ok(boardRes.content[0].text.includes("#1"), "board output missing #1 message");

    const prevBoardCount = boardMsgs.length;
    const sendRes = await client.request("tools/call", {
      name: "magpie_swarm_control",
      arguments: {
        action: "send",
        swarmId: dagSnapshot.swarmId,
        to: "@verifier",
        kind: "message",
        text: "Coordinator note recorded by self-test."
      }
    });
    assert.ok(!sendRes.isError, sendRes.content?.[0]?.text);
    assert.ok(
      (sendRes.structuredContent?.swarm?.board?.length || 0) > prevBoardCount,
      "magpie_swarm_control send did not append board message"
    );

    // Stop swarm cleanly after testing send so no background wakeup runs against deleted temp dirs
    const stopRes = await client.request("tools/call", {
      name: "magpie_swarm_control",
      arguments: { action: "stop", swarmId: dagSnapshot.swarmId }
    });
    assert.ok(!stopRes.isError, stopRes.content?.[0]?.text);
    assert.equal(stopRes.structuredContent?.swarm?.status, "stopped");

    const openWithIdRes = await client.request("tools/call", {
      name: "open_magpie_swarm",
      arguments: { swarmId: dagSnapshot.swarmId }
    });
    assert.ok(!openWithIdRes.isError);
    assert.equal(openWithIdRes.structuredContent?.swarm?.swarmId, dagSnapshot.swarmId);

    const uiGetRes = await client.request("tools/call", {
      name: "magpie_ui_get_swarm",
      arguments: { swarmId: dagSnapshot.swarmId }
    });
    assert.ok(!uiGetRes.isError);
    assert.equal(uiGetRes.structuredContent?.swarm?.swarmId, dagSnapshot.swarmId);
    console.log(
      `   OK -> DAG Phase 0->1 + @mention board (${boardMsgs.length} msgs) + control/UI tools verified in ${dagSec}s`
    );

    console.log("5. Testing isolated git worktree creation & clean merge in a temp git repo...");
    runGit(["init"], tmpGitDir);
    runGit(["config", "user.email", "selftest@magpie.local"], tmpGitDir);
    runGit(["config", "user.name", "Magpie SelfTest"], tmpGitDir);
    runGit(["config", "core.autocrlf", "false"], tmpGitDir);
    await fsp.writeFile(path.join(tmpGitDir, "alpha.js"), "export const alpha = 1;\n", "utf8");
    await fsp.writeFile(path.join(tmpGitDir, "beta.js"), "export const beta = 2;\n", "utf8");
    runGit(["add", "."], tmpGitDir);
    runGit(["commit", "-m", "initial"], tmpGitDir);

    const tWt = performance.now();
    const wtRes = await client.request("tools/call", {
      name: "magpie_swarm",
      arguments: {
        title: "Worktree Isolation Self-Test",
        model: "codex-terra",
        workspaceRoot: tmpGitDir,
        allowWrite: true,
        allowShell: false,
        isolatedWorktree: true,
        autoMergeWorktrees: false,
        workers: [
          {
            name: "wt-alpha",
            role: "author",
            seedFiles: ["alpha.js"],
            task: "Change alpha.js so it exports `export const alpha = 42;` and call finish_task."
          },
          {
            name: "wt-beta",
            role: "author",
            seedFiles: ["beta.js"],
            task: "Change beta.js so it exports `export const beta = 99;` and call finish_task."
          }
        ]
      }
    });
    const wtSec = ((performance.now() - tWt) / 1000).toFixed(2);
    assert.ok(!wtRes.isError, wtRes.content?.[0]?.text);
    const wtSnap = wtRes.structuredContent?.swarm;
    assert.ok(wtSnap?.swarmId, "Worktree swarm missing swarmId");
    assert.equal(wtSnap.status, "completed", `Worktree swarm status=${wtSnap.status}`);
    for (const w of wtSnap.workers) {
      assert.equal(w.status, "done", `Worker ${w.name} failed: ${w.error}`);
      assert.equal(w.isolatedWorktree, true, `Worker ${w.name} did not run in isolatedWorktree`);
      assert.ok(w.worktreePath && path.resolve(w.worktreePath) !== path.resolve(tmpGitDir), "Expected distinct worktreePath");
    }

    const mergeRes = await client.request("tools/call", {
      name: "magpie_swarm_control",
      arguments: { action: "merge", swarmId: wtSnap.swarmId }
    });
    assert.ok(!mergeRes.isError, mergeRes.content?.[0]?.text);
    assert.equal(mergeRes.structuredContent?.mergeResult?.ok, true, JSON.stringify(mergeRes.structuredContent?.mergeResult));
    assert.equal((mergeRes.structuredContent?.mergeResult?.conflicts || []).length, 0);

    const mergedAlpha = await fsp.readFile(path.join(tmpGitDir, "alpha.js"), "utf8");
    const mergedBeta = await fsp.readFile(path.join(tmpGitDir, "beta.js"), "utf8");
    assert.ok(mergedAlpha.includes("42"), `alpha.js not merged:\n${mergedAlpha}`);
    assert.ok(mergedBeta.includes("99"), `beta.js not merged:\n${mergedBeta}`);
    console.log(`   OK -> 2 isolated git worktrees edited & cleanly merged in ${wtSec}s`);

    console.log("\nALL 5 v2.0.0 MAGPIE SWARM, MCP APP UI & WORKTREE TESTS PASSED!");
  } finally {
    client.close();
    await fsp.rm(tmpDataDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(tmpDagDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(tmpGitDir, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error("SELF-TEST FAILED:", err);
  process.exit(1);
});

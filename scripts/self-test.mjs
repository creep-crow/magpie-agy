import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import fsp from "node:fs/promises";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.join(__dirname, "mcp-server.mjs");
const HOOK_PATH = path.join(__dirname, "session-hook.mjs");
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

async function main() {
  const tmpDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-bridge-test-"));
  const tmpWorkDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-swarm-work-"));
  const client = createMcpTestClient({ PLUGIN_DATA: tmpDataDir });

  try {
    console.log("1. Testing MCP initialize & 7-tool registry...");
    const initRes = await client.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: { roots: { listChanged: true } },
      clientInfo: { name: "antigravity-self-test", version: "2.0.0" }
    });
    assert.equal(initRes.serverInfo.version, "1.2.0");
    client.notify("notifications/initialized", {});

    const toolsRes = await client.request("tools/list", {});
    const toolNames = toolsRes.tools.map((t) => t.name);
    assert.deepEqual(toolNames, [
      "magpie_swarm",
      "magpie_agent_task",
      "magpie_list_models",
      "magpie_ask",
      "magpie_batch",
      "magpie_council",
      "magpie_config"
    ]);
    console.log("   OK -> tools:", toolNames.join(", "));

    console.log("2. Testing SessionStart hook snapshot injection...");
    const tHook = performance.now();
    const hookRun = spawnSync(process.execPath, [HOOK_PATH], {
      cwd: WORKSPACE_ROOT,
      env: { ...process.env, PLUGIN_DATA: tmpDataDir },
      input: "{}",
      encoding: "utf8"
    });
    const hookMs = performance.now() - tHook;
    assert.equal(hookRun.status, 0, hookRun.stderr);
    const hookJson = JSON.parse(hookRun.stdout.trim());
    assert.ok(hookJson.injectSteps?.[0]?.userMessage?.includes("magpie-bridge snapshot"));
    console.log(`   OK -> SessionStart hook injected live model snapshot in ${hookMs.toFixed(1)}ms`);

    console.log("3. Testing ToS guardrail (blocking agy/* upstream models)...");
    const blockedRes = await client.request("tools/call", {
      name: "magpie_ask",
      arguments: { model: "agy/gemini-4-neon", prompt: "Hello" }
    });
    assert.equal(blockedRes.isError, true);
    assert.ok(blockedRes.content[0].text.includes("ToS"));
    console.log("   OK -> Blocked agy/* model");

    console.log("4. Verifying default magpie_ask preserves native effort & 1x tier...");
    const askDefault = await client.request("tools/call", {
      name: "magpie_ask",
      arguments: {
        model: "terra",
        files: ["plugin.json:1-6"],
        prompt: "What is the exact 'version' value in plugin.json? Reply with ONLY that version string."
      }
    });
    const askText = askDefault.content[0].text;
    assert.ok(!askDefault.isError, askText);
    assert.ok(askText.includes("1.2.0"), askText);
    assert.ok(askText.includes("effort=`default`"), askText);
    assert.ok(!askText.includes("tier="), askText);
    console.log("   OK -> Native default effort and 1x standard tier preserved");

    console.log("5. Testing magpie_swarm (2 parallel Magpie coding workers with write + verifyCommand)...");
    await fsp.writeFile(path.join(tmpWorkDir, "a.js"), "export const add = (a, b) => a - b;\n", "utf8");
    await fsp.writeFile(path.join(tmpWorkDir, "b.js"), "export const mul = (a, b) => a + b;\n", "utf8");
    const tSwarm = performance.now();
    const swarmRes = await client.request("tools/call", {
      name: "magpie_swarm",
      arguments: {
        model: "codex-terra",
        workspaceRoot: tmpWorkDir,
        allowWrite: true,
        allowShell: true,
        workers: [
          {
            name: "fix-add",
            seedFiles: ["a.js"],
            task: "Fix the bug in a.js so add(a, b) returns a + b.",
            verifyCommand: "node -e \"import('./a.js').then(m => { if (m.add(2,3)!==5) process.exit(1); console.log('ADD_OK'); })\""
          },
          {
            name: "fix-mul",
            seedFiles: ["b.js"],
            task: "Fix the bug in b.js so mul(a, b) returns a * b.",
            verifyCommand: "node -e \"import('./b.js').then(m => { if (m.mul(3,4)!==12) process.exit(1); console.log('MUL_OK'); })\""
          }
        ]
      }
    });
    const swarmWallMs = performance.now() - tSwarm;
    const swarmText = swarmRes.content[0].text;
    assert.ok(!swarmRes.isError, swarmText);
    assert.ok(swarmText.includes("2/2 workers succeeded"), swarmText);
    assert.ok(swarmText.includes("verify: ✅ PASS"), swarmText);
    const fixedA = await fsp.readFile(path.join(tmpWorkDir, "a.js"), "utf8");
    const fixedB = await fsp.readFile(path.join(tmpWorkDir, "b.js"), "utf8");
    assert.ok(fixedA.includes("+") && fixedB.includes("*"), `Unexpected outputs:\n${fixedA}\n${fixedB}`);
    console.log(`   OK -> 2 parallel native Magpie coding workers edited & verified in ${(swarmWallMs / 1000).toFixed(2)}s`);

    console.log("\nALL 5 v1.2.0 DIRECT-SWARM & ZERO-OVERHEAD TESTS PASSED!");
  } finally {
    client.close();
    await fsp.rm(tmpDataDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(tmpWorkDir, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error("SELF-TEST FAILED:", err);
  process.exit(1);
});

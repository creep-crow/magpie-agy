import assert from "node:assert/strict";
import { spawn } from "node:child_process";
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
  const client = createMcpTestClient({ PLUGIN_DATA: tmpDataDir });

  try {
    console.log("1. Testing MCP initialize & 6-tool registry...");
    const initRes = await client.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: { roots: { listChanged: true } },
      clientInfo: { name: "antigravity-self-test", version: "2.0.0" }
    });
    assert.equal(initRes.serverInfo.version, "1.1.1");
    client.notify("notifications/initialized", {});

    const toolsRes = await client.request("tools/list", {});
    const toolNames = toolsRes.tools.map((t) => t.name);
    assert.deepEqual(toolNames, [
      "magpie_list_models",
      "magpie_ask",
      "magpie_batch",
      "magpie_council",
      "magpie_agent_task",
      "magpie_config"
    ]);
    console.log("   OK -> tools:", toolNames.join(", "));

    console.log("2. Testing startup-prewarmed /v1/models cache latency...");
    await new Promise((r) => setTimeout(r, 120));
    const t0 = performance.now();
    const listRes = await client.request("tools/call", {
      name: "magpie_list_models",
      arguments: { provider: "codex" }
    });
    const listMs = performance.now() - t0;
    assert.ok(!listRes.isError);
    assert.ok(listRes.content[0].text.includes("cached:"), listRes.content[0].text);
    assert.ok(listRes.content[0].text.includes("effort=`model-default`, tier=`standard 1x`"), listRes.content[0].text);
    console.log(`   OK -> L1 cached magpie_list_models round-trip: ${listMs.toFixed(2)}ms`);

    console.log("3. Testing ToS guardrail (blocking agy/* upstream models)...");
    const blockedRes = await client.request("tools/call", {
      name: "magpie_ask",
      arguments: { model: "agy/gemini-4-neon", prompt: "Hello" }
    });
    assert.equal(blockedRes.isError, true);
    assert.ok(blockedRes.content[0].text.includes("ToS"));
    console.log("   OK -> Blocked agy/* model");

    console.log("4. Verifying default magpie_ask keeps native effort='default' & does NOT enable fast tier...");
    const askDefault = await client.request("tools/call", {
      name: "magpie_ask",
      arguments: {
        model: "terra",
        files: ["plugin.json:1-6"],
        prompt: "What is the exact 'version' value in plugin.json? Reply with ONLY the version string."
      }
    });
    const askText = askDefault.content[0].text;
    assert.ok(!askDefault.isError, askText);
    assert.ok(askText.includes("1.1.1"), askText);
    assert.ok(askText.includes("effort=`default`"), `Expected native default effort, got: ${askText}`);
    assert.ok(!askText.includes("tier="), `Expected NO fast serviceTier by default, got: ${askText}`);
    console.log("   OK -> Preserved native default effort and standard 1x usage tier");

    console.log("5. Testing magpie_batch (concurrent execution with untouched defaults)...");
    const batchRes = await client.request("tools/call", {
      name: "magpie_batch",
      arguments: {
        defaultModel: "flash",
        tasks: [
          { name: "calc_1", prompt: "Reply ONLY with 42" },
          { name: "ver_check", model: "codex-terra", files: ["plugin.json:1-5"], prompt: "Reply ONLY with plugin name" }
        ]
      }
    });
    assert.ok(!batchRes.isError, batchRes.content[0].text);
    assert.ok(batchRes.content[0].text.includes("2/2 succeeded"), batchRes.content[0].text);
    assert.ok(!batchRes.content[0].text.includes("tier="), "Batch must not auto-enable fast tier");
    console.log("   OK -> Concurrent batch succeeded without forcing fast tier or effort");

    console.log("\nALL E2E COMPLIANCE & DEFAULT-PRESERVATION TESTS PASSED!");
  } finally {
    client.close();
    await fsp.rm(tmpDataDir, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error("SELF-TEST FAILED:", err);
  process.exit(1);
});

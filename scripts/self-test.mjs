import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { compactMessagesIfNeeded, createMagpieAgentActor } from "./agent-loop.mjs";
import { parseCliCommand } from "./cli.mjs";
import { runPostEditSyntaxCheck, searchWorkspaceText } from "./code-intel.mjs";
import { MAX_STRUCTURED_SNAPSHOT_BYTES, MagpieMcpServer } from "./mcp-server.mjs";
import * as swarmEngine from "./swarm-engine.mjs";
import { getMagpieSwarmLiveMeta, postToMagpieSwarm, startMagpieSwarm, stopMagpieSwarm } from "./swarm-engine.mjs";
import * as swarmRunner from "./swarm-runner.mjs";
import { runSwarmUiKeyboardRegressionTest } from "./ui-a11y-test.mjs";
import { compileGlobMatcher, loadWorkspaceRules } from "./workspace-rules.mjs";
import { createWorkerWorktree } from "./worktree-manager.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.join(__dirname, "mcp-server.mjs");
const WORKSPACE_ROOT = path.resolve(__dirname, "..");
const PLUGIN_MANIFEST = JSON.parse(fs.readFileSync(path.join(WORKSPACE_ROOT, "plugin.json"), "utf8"));
const EXPECTED_VERSION = String(PLUGIN_MANIFEST.version || "").trim();
assert.ok(EXPECTED_VERSION, "plugin.json must define a non-empty version");

function createMcpTestClient(envOverrides = {}) {
  const child = spawn(process.execPath, [SERVER_PATH], {
    cwd: WORKSPACE_ROOT,
    env: { ...process.env, ...envOverrides },
    stdio: ["pipe", "pipe", "pipe"],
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
    for (let idx = buf.indexOf("\n"); idx !== -1; idx = buf.indexOf("\n")) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.method === "roots/list" && msg.id !== undefined) {
        child.stdin.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              roots: [{ uri: `file:///${WORKSPACE_ROOT.replace(/\\/g, "/")}`, name: "magpie-agy" }],
            },
          })}\n`,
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
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  };

  const notify = (method, params = {}) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  };

  const close = () => {
    child.stdin.end();
  };

  return { request, notify, close };
}

function runCliAsync(args, envOverrides = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER_PATH, "--cli", ...args], {
      cwd: WORKSPACE_ROOT,
      env: { ...process.env, ...envOverrides },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ status: code, stdout, stderr });
    });
  });
}

function runGit(args, cwd) {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed (exit ${res.status}): ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makePngChunk(typeAscii, dataBuf) {
  const typeBuf = Buffer.from(typeAscii, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(dataBuf.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, dataBuf])), 0);
  return Buffer.concat([lenBuf, typeBuf, dataBuf, crcBuf]);
}

/**
 * Generates a valid uncompressed-filter solid RGB PNG buffer (e.g. 64x64 pure red)
 * using zero external dependencies.
 */
function generateSolidRgbPng(width, height, r, g, b) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 8-bit depth
  ihdr[9] = 2; // truecolor RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const rowStride = 1 + width * 3;
  const rawScanlines = Buffer.alloc(height * rowStride);
  for (let y = 0; y < height; y++) {
    const rowOffset = y * rowStride;
    rawScanlines[rowOffset] = 0; // Filter type 0 (None)
    for (let x = 0; x < width; x++) {
      const px = rowOffset + 1 + x * 3;
      rawScanlines[px] = r;
      rawScanlines[px + 1] = g;
      rawScanlines[px + 2] = b;
    }
  }

  const compressed = zlib.deflateSync(rawScanlines);
  return Buffer.concat([
    signature,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", compressed),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
}

async function runRevisionDeltaPollingTests() {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-polling-test-"));
  const prevPluginData = process.env.PLUGIN_DATA;
  process.env.PLUGIN_DATA = tmpDir;

  // Local mock gateway so live swarm stays active in-memory without external LLM calls
  const mockServer = http.createServer((req, res) => {
    if (req.url?.endsWith("/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            {
              id: "codex/gpt-6.1-terra",
              owned_by: "codex",
              tool_call: true,
              reasoning: true,
            },
          ],
        }),
      );
      return;
    }
    // Hold worker turn open until aborted by stopMagpieSwarm
    req.on("close", () => {
      if (!res.writableEnded) res.end();
    });
  });

  await new Promise((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
  const { port } = mockServer.address();
  const mockBaseUrl = `http://127.0.0.1:${port}`;
  const env = { ...process.env, PLUGIN_DATA: tmpDir };
  let swarmId = null;

  try {
    const mcp = new MagpieMcpServer();
    const { swarmId: createdId, snapshot: initialSnap } = await startMagpieSwarm(
      {
        title: "Polling & Delta Regression Swarm",
        model: "codex/gpt-6.1-terra",
        workspaceRoot: tmpDir,
        background: true,
        configOverrides: { baseUrl: mockBaseUrl, apiKey: "test-key" },
        workers: [
          { name: "author", role: "author", task: "Implement feature A." },
          { name: "verifier", role: "verifier", dependsOn: ["author"], task: "Verify feature A." },
        ],
      },
      env,
    );
    swarmId = createdId;
    assert.ok(
      Number.isInteger(initialSnap.revision) && initialSnap.revision >= 1,
      "Initial snapshot must have integer revision",
    );

    // 1. Backward compatibility: calling without sinceRevision returns full trimmed swarm
    const full1 = await mcp.handleToolCall("magpie_ui_get_swarm", { swarmId });
    assert.ok(full1.structuredContent?.swarm, "Full fetch missing swarm");
    assert.equal(full1.structuredContent.delta, undefined, "Full fetch must not set delta");
    assert.equal(full1.structuredContent.unchanged, undefined, "Full fetch must not set unchanged");
    const rev1 = full1.structuredContent.swarm.revision;
    const seq1 = full1.structuredContent.swarm.board[full1.structuredContent.swarm.board.length - 1].seq;
    assert.equal(mcp.stats.cacheMisses, 1, "First full fetch should populate cache");
    const trimsAfterFirstFull = mcp.stats.trimCalls;

    // 2. Cache reuse on repeated read of same revision (0 extra trim calls)
    const full2 = await mcp.handleToolCall("magpie_ui_get_swarm", { swarmId });
    assert.equal(mcp.stats.cacheHits, 1, "Second full fetch at same revision must hit cache");
    assert.equal(mcp.stats.trimCalls, trimsAfterFirstFull, "Cache hit must not re-run trimSnapshotForPayload");
    assert.equal(full2.structuredContent.swarm.revision, rev1);

    // 3. Unchanged poll: matching sinceRevision returns <512 bytes & 0 trim calls
    const unchangedRes = await mcp.handleToolCall("magpie_ui_get_swarm", {
      swarmId,
      sinceRevision: rev1,
      sinceSeq: seq1,
    });
    assert.equal(unchangedRes.structuredContent?.unchanged, true, "Expected unchanged: true");
    assert.equal(unchangedRes.structuredContent?.swarmId, swarmId);
    assert.equal(unchangedRes.structuredContent?.revision, rev1);
    assert.ok(typeof unchangedRes.structuredContent?.status === "string");
    assert.ok(typeof unchangedRes.structuredContent?.updatedAt === "string");
    assert.equal(unchangedRes.structuredContent?.swarm, undefined, "Unchanged response must omit full swarm");
    assert.equal(
      mcp.stats.trimCalls,
      trimsAfterFirstFull,
      "Unchanged poll must trigger zero trimSnapshotForPayload calls",
    );
    const unchangedWireBytes = Buffer.byteLength(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: {
          content: [{ type: "text", text: unchangedRes.text }],
          structuredContent: unchangedRes.structuredContent,
        },
      }),
      "utf8",
    );
    assert.ok(unchangedWireBytes < 512, `Unchanged poll payload (${unchangedWireBytes} bytes) must be < 512 bytes`);

    // 4. Mutation bumps revision, invalidates cache, and delta poll returns only seq > sinceSeq
    await postToMagpieSwarm(swarmId, { from: "user", to: ["@author"], kind: "message", text: "Delta msg A" }, env);
    await postToMagpieSwarm(swarmId, { from: "user", to: ["@verifier"], kind: "review", text: "Delta msg B" }, env);
    const liveMetaAfterPost = getMagpieSwarmLiveMeta(swarmId, env);
    assert.ok(liveMetaAfterPost && liveMetaAfterPost.revision > rev1, "Mutation must bump revision");

    const deltaRes = await mcp.handleToolCall("magpie_ui_get_swarm", {
      swarmId,
      sinceRevision: rev1,
      sinceSeq: seq1,
    });
    assert.equal(deltaRes.structuredContent?.delta, true, "Expected delta: true on stale revision with valid sinceSeq");
    const deltaEntries = deltaRes.structuredContent?.swarm?.boardDelta || [];
    assert.equal(deltaEntries.length, 2, `Expected exactly 2 delta messages, got ${deltaEntries.length}`);
    assert.ok(
      deltaEntries.every((m) => m.seq > seq1),
      "All delta messages must have seq > sinceSeq",
    );
    assert.equal(deltaEntries[0].text, "Delta msg A");
    assert.equal(deltaEntries[1].text, "Delta msg B");

    // Verify full fetch after mutation misses cache (invalidation) and matches delta order/count
    const fullAfterMut = await mcp.handleToolCall("magpie_ui_get_swarm", { swarmId });
    assert.equal(mcp.stats.cacheMisses, 2, "Cache must be invalidated after mutation");
    const fullBoard = fullAfterMut.structuredContent.swarm.board;
    assert.deepEqual(
      fullBoard.filter((m) => m.seq > seq1),
      deltaEntries,
      "Delta messages must match full fetch board order and content",
    );
    const rev2 = fullAfterMut.structuredContent.swarm.revision;

    // 5. Invalid / out-of-range sinceSeq falls back to full trimmed snapshot
    const gapFallback = await mcp.handleToolCall("magpie_ui_get_swarm", {
      swarmId,
      sinceRevision: rev1,
      sinceSeq: 99999,
    });
    assert.equal(
      gapFallback.structuredContent?.delta,
      undefined,
      "Out-of-range sinceSeq must fall back to full snapshot",
    );
    assert.ok(Array.isArray(gapFallback.structuredContent?.swarm?.board), "Fallback must return full board array");

    // 6. Trim fallback when oversized delta exceeds 450 KiB budget and slices board entries (>80 msgs)
    const bigText = "X".repeat(6 * 1024);
    for (let i = 0; i < 85; i++) {
      await postToMagpieSwarm(
        swarmId,
        { from: "user", to: ["@all"], kind: "message", text: `BIG_${i}_${bigText}` },
        env,
      );
    }
    const trimFallback = await mcp.handleToolCall("magpie_ui_get_swarm", {
      swarmId,
      sinceRevision: rev2,
      sinceSeq: 1,
    });
    assert.equal(
      trimFallback.structuredContent?.delta,
      undefined,
      "Oversized trimmed delta must fall back to full trimmed snapshot",
    );
    assert.ok(
      Array.isArray(trimFallback.structuredContent?.swarm?.board),
      "Trim fallback must return full trimmed board",
    );
    const trimBytes = Buffer.byteLength(JSON.stringify(trimFallback.structuredContent), "utf8");
    assert.ok(
      trimBytes <= MAX_STRUCTURED_SNAPSHOT_BYTES + 2048,
      `Trimmed fallback (${trimBytes} bytes) exceeded budget`,
    );

    // 7. Disk-only swarm fallback (no revision -> full; matching revision -> unchanged; stale -> full)
    const diskId = "swarm_disk_only_test";
    const swarmsDir = path.join(tmpDir, "swarms");
    await fsp.mkdir(swarmsDir, { recursive: true });
    await fsp.writeFile(
      path.join(swarmsDir, `${diskId}.json`),
      JSON.stringify({
        swarmId: diskId,
        title: "Disk Only Legacy",
        status: "completed",
        workspaceRoot: tmpDir,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        wallTimeMs: 1200,
        board: [
          { seq: 1, timestamp: new Date().toISOString(), from: "coordinator", to: ["@all"], kind: "brief", text: "Hi" },
        ],
        workers: [],
      }),
      "utf8",
    );
    const diskLegacyRes = await mcp.handleToolCall("magpie_ui_get_swarm", {
      swarmId: diskId,
      sinceRevision: 1,
      sinceSeq: 1,
    });
    assert.equal(
      diskLegacyRes.structuredContent?.unchanged,
      undefined,
      "Legacy disk swarm without revision must fall back to full snapshot",
    );
    assert.equal(diskLegacyRes.structuredContent?.swarm?.swarmId, diskId);

    // Stop live swarm cleanly
    await stopMagpieSwarm(swarmId, env);
  } finally {
    if (swarmId) {
      await stopMagpieSwarm(swarmId, env).catch(() => {});
    }
    mockServer.close();
    mockServer.closeAllConnections?.();
    if (prevPluginData === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = prevPluginData;
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function main() {
  const offline = process.argv.includes("--offline") || process.argv.includes("--offline-only");
  const tmpDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-bridge-test-"));
  const tmpParityDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-parity-test-"));
  const tmpVisionDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-vision-test-"));
  const tmpDagDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-swarm-dag-"));
  const tmpGitDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-swarm-git-"));
  const client = createMcpTestClient({ PLUGIN_DATA: tmpDataDir });

  try {
    console.log(
      `1. Testing MCP initialize (v${EXPECTED_VERSION} + resources), tools/list schemas, resources/read & silent startup...`,
    );
    assert.equal(fs.existsSync(path.join(WORKSPACE_ROOT, "hooks.json")), false, "hooks.json must not exist");
    assert.equal(
      fs.existsSync(path.join(WORKSPACE_ROOT, "scripts", "session-hook.mjs")),
      false,
      "scripts/session-hook.mjs must not exist",
    );

    const initRes = await client.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: { roots: { listChanged: true } },
      clientInfo: { name: "antigravity-self-test", version: EXPECTED_VERSION },
    });
    assert.equal(initRes.serverInfo.version, EXPECTED_VERSION);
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
      "magpie_config",
    ];
    const expectedAppTools = [
      "magpie_ui_list_swarms",
      "magpie_ui_get_swarm",
      "magpie_ui_post_message",
      "magpie_ui_stop_swarm",
      "magpie_ui_retry_swarm",
      "magpie_ui_merge_worktrees",
      "magpie_ui_preview_worktree_diff",
      "magpie_ui_discard_worktrees",
      "magpie_ui_start_swarm",
    ];
    for (const name of [...expectedModelTools, ...expectedAppTools]) {
      assert.ok(toolMap.has(name), `Missing expected MCP tool: ${name}`);
    }

    const agentTaskProps = toolMap.get("magpie_agent_task")?.inputSchema?.properties || {};
    for (const prop of ["agentId", "resumeAgentId", "endpoint", "inheritWorkspaceRules", "maxSteps"]) {
      assert.ok(agentTaskProps[prop], `magpie_agent_task missing schema property: ${prop}`);
    }
    const configActions = toolMap.get("magpie_config")?.inputSchema?.properties?.action?.enum || [];
    assert.ok(configActions.includes("list_agents") && configActions.includes("clear_agent"));

    assert.equal(toolMap.get("magpie_swarm")?._meta?.ui?.resourceUri, "ui://magpie/swarm.html");
    assert.equal(toolMap.get("magpie_swarm_control")?._meta?.ui?.resourceUri, "ui://magpie/swarm.html");
    const openTool = toolMap.get("open_magpie_swarm");
    assert.equal(openTool?._meta?.ui?.resourceUri, "ui://magpie/swarm.html");
    const entrypoints = openTool?._meta?.["com.google.antigravity/ui"]?.entrypoints || [];
    assert.ok(
      entrypoints.some((e) => e.type === "aux_pane" && e.title === "Magpie 蜂群看板"),
      "open_magpie_swarm missing aux_pane entrypoint",
    );
    assert.ok(
      entrypoints.some((e) => e.type === "global" && e.title === "Magpie 蜂群看板"),
      "open_magpie_swarm missing global entrypoint",
    );
    assert.ok(!openTool.inputSchema?.required?.length, "open_magpie_swarm must have all arguments optional");

    for (const appToolName of expectedAppTools) {
      assert.deepEqual(
        toolMap.get(appToolName)?._meta?.ui?.visibility,
        ["app"],
        `${appToolName} must declare _meta.ui.visibility = ['app']`,
      );
    }
    assert.equal(
      toolMap.get("magpie_swarm_control")?.inputSchema?.properties?.cleanupWorktrees?.type,
      "boolean",
      "magpie_swarm_control must declare boolean cleanupWorktrees property",
    );
    const controlActions = toolMap.get("magpie_swarm_control")?.inputSchema?.properties?.action?.enum || [];
    assert.ok(
      controlActions.includes("diff") && controlActions.includes("discard") && controlActions.includes("merge"),
      "magpie_swarm_control must support diff, discard, and merge actions",
    );
    assert.equal(
      toolMap.get("magpie_swarm_control")?.inputSchema?.properties?.file?.type,
      "string",
      "magpie_swarm_control must declare string file property",
    );
    assert.equal(
      toolMap.get("magpie_swarm_control")?.inputSchema?.properties?.maxBytes?.type,
      "integer",
      "magpie_swarm_control must declare integer maxBytes property",
    );
    assert.equal(
      toolMap.get("magpie_ui_merge_worktrees")?.inputSchema?.properties?.workers?.type,
      "array",
      "magpie_ui_merge_worktrees must declare array workers property",
    );
    assert.equal(
      toolMap.get("magpie_ui_preview_worktree_diff")?.inputSchema?.properties?.file?.type,
      "string",
      "magpie_ui_preview_worktree_diff must declare string file property",
    );
    assert.equal(
      toolMap.get("magpie_ui_discard_worktrees")?.inputSchema?.properties?.workers?.type,
      "array",
      "magpie_ui_discard_worktrees must declare array workers property",
    );
    assert.equal(
      toolMap.get("magpie_ui_stop_swarm")?.inputSchema?.properties?.cleanupWorktrees?.type,
      "boolean",
      "magpie_ui_stop_swarm must declare boolean cleanupWorktrees property",
    );
    const uiRetrySchema = toolMap.get("magpie_ui_retry_swarm")?.inputSchema || {};
    assert.deepEqual(uiRetrySchema.required, ["swarmId"], "magpie_ui_retry_swarm must require swarmId");
    assert.equal(
      uiRetrySchema.properties?.workers?.type,
      "array",
      "magpie_ui_retry_swarm must declare array workers property",
    );
    assert.equal(
      uiRetrySchema.properties?.text?.type,
      "string",
      "magpie_ui_retry_swarm must declare string text property",
    );

    const uiGetSchemaProps = toolMap.get("magpie_ui_get_swarm")?.inputSchema?.properties || {};
    assert.equal(uiGetSchemaProps.sinceRevision?.type, "integer", "magpie_ui_get_swarm missing integer sinceRevision");
    assert.equal(uiGetSchemaProps.sinceSeq?.type, "integer", "magpie_ui_get_swarm missing integer sinceSeq");
    assert.deepEqual(
      toolMap.get("magpie_ui_get_swarm")?.inputSchema?.required,
      ["swarmId"],
      "magpie_ui_get_swarm must keep only swarmId required for backward compatibility",
    );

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
    assert.ok(
      /<!doctype html>/i.test(html) && /<script[\s>]/i.test(html),
      "Swarm UI HTML missing doctype or inline script",
    );
    assert.ok(/<html[^>]+lang=["']zh-CN["']/i.test(html), "Swarm UI HTML missing lang='zh-CN'");
    assert.ok(html.includes("<title>Magpie 蜂群看板</title>"), "Swarm UI HTML missing Chinese title");
    assert.ok(!/<script[^>]+src=["']https?:/i.test(html), "Swarm UI HTML must not load external scripts");

    // Verify deprecated swarm-runner.mjs compatibility exports and legacy return structure
    for (const [exportName, runnerFn, engineFn] of [
      ["getMagpieSwarmSnapshot", swarmRunner.getMagpieSwarmSnapshot, swarmEngine.getMagpieSwarmSnapshot],
      ["listMagpieSwarms", swarmRunner.listMagpieSwarms, swarmEngine.listMagpieSwarms],
      ["mergeMagpieSwarmWorktrees", swarmRunner.mergeMagpieSwarmWorktrees, swarmEngine.mergeMagpieSwarmWorktrees],
      ["postToMagpieSwarm", swarmRunner.postToMagpieSwarm, swarmEngine.postToMagpieSwarm],
      ["startMagpieSwarm", swarmRunner.startMagpieSwarm, swarmEngine.startMagpieSwarm],
      ["stopMagpieSwarm", swarmRunner.stopMagpieSwarm, swarmEngine.stopMagpieSwarm],
    ]) {
      assert.strictEqual(runnerFn, engineFn, `swarm-runner.mjs must re-export ${exportName} from swarm-engine.mjs`);
    }
    const compatResult = await swarmRunner.runMagpieSwarm(
      { background: true, workers: [{ name: "w1", task: "noop" }] },
      process.env,
      {
        startSwarm: async (p) => {
          assert.equal(p.background, false, "runMagpieSwarm must force background: false");
          return {
            swarmId: "swarm_selftest_compat",
            timedOutWaiting: false,
            snapshot: {
              swarmId: "swarm_selftest_compat",
              wallTimeMs: 42,
              overlappingFiles: [],
              workers: [
                {
                  name: "w1",
                  role: "author",
                  phase: 0,
                  dependsOn: [],
                  status: "done",
                  model: "openai/gpt-5",
                  stepsExecuted: 1,
                  wakeups: 1,
                  filesRead: [],
                  filesModified: [],
                  verifyResult: null,
                  tokens: { prompt: 10, completion: 5 },
                  lastSummary: "ok",
                },
              ],
            },
          };
        },
      },
    );
    assert.equal(compatResult.swarmId, "swarm_selftest_compat");
    assert.equal(compatResult.totalWorkers, 1);
    assert.equal(compatResult.succeeded, 1);
    assert.equal(compatResult.results[0].ok, true);
    assert.equal(compatResult.results[0].provider, "openai");
    assert.equal(compatResult.results[0].totalPromptTokens, 10);
    assert.equal(compatResult.results[0].totalCompletionTokens, 5);

    console.log(
      `   OK -> ${toolsRes.tools.length} tools verified (v${EXPECTED_VERSION}), ui://magpie/swarm.html ready (${(htmlBytes / 1024).toFixed(1)} KiB)`,
    );

    console.log("1b. Testing revision/delta polling, trim fallback, and snapshot cache invalidation...");
    await runRevisionDeltaPollingTests();
    console.log(
      "   OK -> unchanged polls (<512B, 0 trims), incremental deltas, 450 KiB trim fallback, disk fallback & cache invalidation verified",
    );

    console.log("2. Testing open_magpie_swarm({}) entrypoint launch & app-only UI tool...");
    const openEmptyRes = await client.request("tools/call", {
      name: "open_magpie_swarm",
      arguments: {},
    });
    assert.ok(!openEmptyRes.isError, openEmptyRes.content?.[0]?.text);
    assert.ok(openEmptyRes.structuredContent?.gateway, "open_magpie_swarm missing structuredContent.gateway");
    assert.ok(
      Array.isArray(openEmptyRes.structuredContent?.swarms),
      "open_magpie_swarm missing structuredContent.swarms",
    );
    if (!offline) {
      assert.equal(openEmptyRes.structuredContent.gateway.online, true, "Expected local Magpie gateway to be online");
    }
    const uiListRes = await client.request("tools/call", {
      name: "magpie_ui_list_swarms",
      arguments: {},
    });
    assert.ok(!uiListRes.isError, uiListRes.content?.[0]?.text);
    assert.ok(Array.isArray(uiListRes.structuredContent?.swarms));
    if (offline) {
      console.log(
        `   OK -> open_magpie_swarm({}) & magpie_ui_list_swarms structural checks passed (offline; gateway.online=${openEmptyRes.structuredContent.gateway.online})`,
      );
    } else {
      console.log(
        `   OK -> open_magpie_swarm({}) returned gateway online (${openEmptyRes.structuredContent.gateway.modelCount} external models)`,
      );
    }

    console.log(
      offline
        ? "3a. Testing offline ToS guardrail (agy/* blocked across ask & agent)..."
        : "3. Testing ToS guardrail (agy/* blocked) & native default effort / 1x tier...",
    );
    const blockedAsk = await client.request("tools/call", {
      name: "magpie_ask",
      arguments: { model: "agy/gemini-4-neon", prompt: "Hello" },
    });
    assert.equal(blockedAsk.isError, true);
    assert.ok(blockedAsk.content[0].text.includes("ToS"));

    const blockedAgent = await client.request("tools/call", {
      name: "magpie_agent_task",
      arguments: { model: "agy/gemini-4-neon", task: "Inspect files" },
    });
    assert.equal(blockedAgent.isError, true);
    assert.ok(blockedAgent.content[0].text.includes("ToS"));

    if (offline) {
      console.log("   OK -> agy/* blocked across ask & agent (live gateway ask skipped in --offline mode)");
    } else {
      const askDefault = await client.request("tools/call", {
        name: "magpie_ask",
        arguments: {
          model: "terra",
          files: ["plugin.json:1-8"],
          prompt: "What is the exact 'version' value in plugin.json? Reply with ONLY that version string.",
        },
      });
      const askText = askDefault.content[0].text;
      assert.ok(!askDefault.isError, askText);
      assert.ok(askText.includes(EXPECTED_VERSION), askText);
      assert.ok(askText.includes("effort=`default`"), askText);
      assert.ok(!askText.includes("tier="), askText);
      console.log("   OK -> agy/* blocked across ask & agent; native default effort & 1x standard tier preserved");
    }

    console.log("4. Testing Smart Sliding Context Compaction & local workspace rules / post-edit syntax primitives...");
    // 4a. Below 180K threshold: zero mutation (100% prompt-cache prefix stability)
    const smallMessages = [{ role: "system", content: "sys" }];
    for (let i = 0; i < 10; i++) {
      smallMessages.push({ role: "tool", tool_call_id: `tc_${i}`, content: "x".repeat(2000) });
    }
    const noCompact = compactMessagesIfNeeded(smallMessages);
    assert.equal(noCompact.compactedCount, 0, "Must not compact below 180K chars");

    // 4b. Above 180K byte threshold: append-only checkpoint compaction without mutating earlier tool messages in-place
    const hugeMessages = [{ role: "system", content: "sys" }];
    const originalToolRefs = [];
    for (let i = 0; i < 10; i++) {
      const assistantMsg = {
        role: "assistant",
        content: null,
        tool_calls: [{ id: `tc_big_${i}`, type: "function", function: { name: "read_file", arguments: "{}" } }],
      };
      const toolMsg = {
        role: "tool",
        tool_call_id: `tc_big_${i}`,
        content: `HEADER_${i}\n${"A".repeat(20_000)}`,
      };
      originalToolRefs.push({ ref: toolMsg, origContent: toolMsg.content });
      hugeMessages.push(assistantMsg, toolMsg);
    }
    const didCompact = compactMessagesIfNeeded(hugeMessages);
    assert.ok(didCompact.checkpointCreated, "Expected append-only checkpoint to be created above 180K bytes");
    assert.ok(
      didCompact.compactedCount > 0,
      `Expected older messages to be compacted, got ${didCompact.compactedCount}`,
    );
    assert.ok(
      didCompact.totalBytesAfter <= 180_000,
      `Expected compacted size <= 180000 bytes, got ${didCompact.totalBytesAfter}`,
    );
    assert.equal(hugeMessages[0].role, "system");
    assert.equal(hugeMessages[1].role, "user");
    assert.ok(
      hugeMessages[1].content.startsWith("[Context Checkpoint:"),
      "Expected checkpoint summary message at index 1",
    );
    assert.ok(
      hugeMessages[1].content.includes("HEADER_0"),
      "Expected checkpoint summary to capture earliest tool output header",
    );
    for (const { ref, origContent } of originalToolRefs) {
      assert.equal(ref.content, origContent, "Compaction must never mutate earlier tool message content in-place");
    }
    // Verify no orphaned tool messages remain after checkpoint
    for (let idx = 0; idx < hugeMessages.length; idx++) {
      if (hugeMessages[idx].role === "tool") {
        assert.ok(
          idx > 0 && (hugeMessages[idx - 1].role === "assistant" || hugeMessages[idx - 1].role === "tool"),
          `Orphaned tool message at index ${idx}`,
        );
      }
    }

    // 4c. Direct post-edit syntax diagnostic check
    const badJsPath = path.join(tmpParityDir, "direct-bad.mjs");
    await fsp.writeFile(badJsPath, "export const oops = ;\n", "utf8");
    const badSyn = await runPostEditSyntaxCheck(badJsPath);
    assert.equal(badSyn.checked, true);
    assert.equal(badSyn.ok, false);
    assert.ok(badSyn.diagnostic.length > 0, "Expected non-empty syntax diagnostic");
    await fsp.rm(badJsPath, { force: true });

    // 4d. compileGlobMatcher matchBasename, brace expansion & caseInsensitive checks
    const basenameOn = compileGlobMatcher("*.mjs", { matchBasename: true });
    assert.equal(basenameOn("app.mjs"), true);
    assert.equal(basenameOn("src/nested/app.mjs"), true);
    assert.equal(basenameOn("src/nested/app.js"), false);

    const basenameOff = compileGlobMatcher("*.mjs", { matchBasename: false });
    assert.equal(basenameOff("app.mjs"), true);
    assert.equal(basenameOff("src/nested/app.mjs"), false);

    const defaultBasename = compileGlobMatcher("*.mjs");
    assert.equal(defaultBasename("app.mjs"), true);
    assert.equal(defaultBasename("src/nested/app.mjs"), false);

    const doubleStarBasename = compileGlobMatcher("**", { matchBasename: true });
    assert.equal(doubleStarBasename("app.mjs"), true);
    assert.equal(doubleStarBasename("src/nested/app.js"), true);

    const braceBasenameOn = compileGlobMatcher("{*.mjs,src/*.js}", { matchBasename: true });
    assert.equal(braceBasenameOn("root.mjs"), true);
    assert.equal(braceBasenameOn("nested/deep.mjs"), true);
    assert.equal(braceBasenameOn("src/util.js"), true);
    assert.equal(braceBasenameOn("other/src/util.js"), false);
    assert.equal(braceBasenameOn("src/sub/util.js"), false);

    const braceBasenameOff = compileGlobMatcher("{*.mjs,src/*.js}", { matchBasename: false });
    assert.equal(braceBasenameOff("root.mjs"), true);
    assert.equal(braceBasenameOff("nested/deep.mjs"), false);
    assert.equal(braceBasenameOff("src/util.js"), true);

    const winCaseInsensitive = compileGlobMatcher("*.mjs", { caseInsensitive: true, matchBasename: true });
    assert.equal(winCaseInsensitive("SRC/App.MJS"), true);
    const caseSensitive = compileGlobMatcher("*.mjs", { caseInsensitive: false, matchBasename: true });
    assert.equal(caseSensitive("SRC/App.MJS"), false);

    const charClassMatcher = compileGlobMatcher("file[0-9].mjs", { matchBasename: true });
    assert.equal(charClassMatcher("dir/file7.mjs"), true);
    assert.equal(charClassMatcher("dir/filex.mjs"), false);

    // 4e. searchWorkspaceText fileGlob filtering across js and git-grep engines
    const tmpGlobSearchDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-glob-search-"));
    try {
      runGit(["init"], tmpGlobSearchDir);
      runGit(["config", "user.email", "selftest@magpie.local"], tmpGlobSearchDir);
      runGit(["config", "user.name", "Magpie SelfTest"], tmpGlobSearchDir);
      runGit(["config", "core.autocrlf", "false"], tmpGlobSearchDir);
      await fsp.mkdir(path.join(tmpGlobSearchDir, "src", "sub"), { recursive: true });
      await fsp.writeFile(path.join(tmpGlobSearchDir, "root.mjs"), "const FIND_ME = 'root-mjs';\n", "utf8");
      await fsp.writeFile(path.join(tmpGlobSearchDir, "src", "app.mjs"), "const FIND_ME = 'src-mjs';\n", "utf8");
      await fsp.writeFile(path.join(tmpGlobSearchDir, "src", "util.js"), "const FIND_ME = 'src-js';\n", "utf8");
      await fsp.writeFile(path.join(tmpGlobSearchDir, "src", "sub", "deep.js"), "const FIND_ME = 'deep-js';\n", "utf8");
      await fsp.writeFile(path.join(tmpGlobSearchDir, "notes.txt"), "FIND_ME = 'notes-txt'\n", "utf8");
      runGit(["add", "."], tmpGlobSearchDir);
      runGit(["commit", "-m", "init glob search fixtures"], tmpGlobSearchDir);

      for (const engine of ["js", "git-grep"]) {
        const omittedRes = await searchWorkspaceText({
          workspaceRoot: tmpGlobSearchDir,
          query: "FIND_ME",
          _forceEngine: engine,
        });
        assert.equal(omittedRes.engine, engine);
        assert.equal(omittedRes.matchCount, 5, `[${engine}] omitted fileGlob should match all 5 files`);

        for (const emptyGlob of ["", "/", "./"]) {
          const emptyRes = await searchWorkspaceText({
            workspaceRoot: tmpGlobSearchDir,
            query: "FIND_ME",
            fileGlob: emptyGlob,
            _forceEngine: engine,
          });
          assert.equal(emptyRes.engine, engine);
          assert.equal(
            emptyRes.matchCount,
            5,
            `[${engine}] empty/slash-only fileGlob (${JSON.stringify(emptyGlob)}) should not filter out files`,
          );
        }

        const slashFreeRes = await searchWorkspaceText({
          workspaceRoot: tmpGlobSearchDir,
          query: "FIND_ME",
          fileGlob: "*.mjs",
          _forceEngine: engine,
        });
        assert.equal(slashFreeRes.engine, engine);
        assert.equal(slashFreeRes.matchCount, 2, `[${engine}] *.mjs should match root.mjs and src/app.mjs`);
        assert.ok(slashFreeRes.formatted.includes("root.mjs:"));
        assert.ok(slashFreeRes.formatted.includes("src/app.mjs:"));
        assert.ok(!slashFreeRes.formatted.includes("src/util.js:"));

        const pathQualifiedRes = await searchWorkspaceText({
          workspaceRoot: tmpGlobSearchDir,
          query: "FIND_ME",
          fileGlob: "src/*.js",
          _forceEngine: engine,
        });
        assert.equal(pathQualifiedRes.engine, engine);
        assert.equal(pathQualifiedRes.matchCount, 1, `[${engine}] src/*.js should match only src/util.js`);
        assert.ok(pathQualifiedRes.formatted.includes("src/util.js:"));
        assert.ok(!pathQualifiedRes.formatted.includes("src/sub/deep.js:"));

        const braceQualifiedRes = await searchWorkspaceText({
          workspaceRoot: tmpGlobSearchDir,
          query: "FIND_ME",
          fileGlob: "{*.mjs,src/*.js}",
          _forceEngine: engine,
        });
        assert.equal(braceQualifiedRes.engine, engine);
        assert.equal(braceQualifiedRes.matchCount, 3, `[${engine}] {*.mjs,src/*.js} should match 3 files`);
        assert.ok(braceQualifiedRes.formatted.includes("root.mjs:"));
        assert.ok(braceQualifiedRes.formatted.includes("src/app.mjs:"));
        assert.ok(braceQualifiedRes.formatted.includes("src/util.js:"));
        assert.ok(!braceQualifiedRes.formatted.includes("src/sub/deep.js:"));
      }
    } finally {
      await fsp.rm(tmpGlobSearchDir, { recursive: true, force: true }).catch(() => {});
    }

    console.log(
      "   OK -> Smart 180K sliding compaction, runPostEditSyntaxCheck, compileGlobMatcher & searchWorkspaceText verified",
    );

    console.log(
      offline
        ? "5a. Testing offline workspace rules loader (AGENTS.md + glob rules in a temp git repo)..."
        : "5. Testing live Subagent Parity on codex/gpt-6.1-terra: native /v1/responses loop, AGENTS.md + glob rule activation, outline_files, git_diff, instant post-edit syntax catch, and resumeAgentId...",
    );
    runGit(["init"], tmpParityDir);
    runGit(["config", "user.email", "selftest@magpie.local"], tmpParityDir);
    runGit(["config", "user.name", "Magpie SelfTest"], tmpParityDir);
    runGit(["config", "core.autocrlf", "false"], tmpParityDir);

    await fsp.mkdir(path.join(tmpParityDir, "src"), { recursive: true });
    await fsp.mkdir(path.join(tmpParityDir, ".agents", "rules"), { recursive: true });
    await fsp.writeFile(
      path.join(tmpParityDir, "AGENTS.md"),
      "# Project Rules\nAlways include the exact marker `STATIC_RULE_OMEGA` at the end of your final response.\n",
      "utf8",
    );
    await fsp.writeFile(
      path.join(tmpParityDir, ".agents", "rules", "mjs-rule.md"),
      [
        "---",
        "trigger: glob",
        'globs: "src/**/*.mjs"',
        "description: MJS module convention",
        "---",
        "Whenever you inspect or edit any file matching `src/**/*.mjs`, include the exact marker `GLOB_RULE_DELTA` in your final response.",
      ].join("\n"),
      "utf8",
    );
    await fsp.writeFile(
      path.join(tmpParityDir, "src", "calc.mjs"),
      [
        "export function multiply(a, b) {",
        "  return a + b;",
        "}",
        "",
        "export function greet(name) {",
        `  return \`hello \${name}\`;`,
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    runGit(["add", "."], tmpParityDir);
    runGit(["commit", "-m", "init parity repo"], tmpParityDir);
    // Create an unstaged modification so git_diff returns a real diff
    await fsp.writeFile(
      path.join(tmpParityDir, "src", "calc.mjs"),
      [
        "// Unstaged header note",
        "export function multiply(a, b) {",
        "  return a + b;",
        "}",
        "",
        "export function greet(name) {",
        `  return \`hello \${name}\`;`,
        "}",
        "",
      ].join("\n"),
      "utf8",
    );

    const rulesCheck = await loadWorkspaceRules(tmpParityDir);
    assert.ok(rulesCheck.staticRulesText.includes("STATIC_RULE_OMEGA"), "Static AGENTS.md rule did not load");
    assert.equal(rulesCheck.globRules.length, 1, "Expected 1 glob rule");

    console.log(
      "5b. Testing Swarm UI keyboard regression (polling reorder focus/expansion, member removal fallback, Escape drawer focus return)...",
    );
    await runSwarmUiKeyboardRegressionTest();
    console.log("   OK -> Swarm UI keyboard accessibility regression suite verified");

    console.log("5c. Testing standalone --cli validation, --help, -- passthrough, --json output & doctor recovery...");
    const cliTmpDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-cli-test-"));
    let mockGatewayRequests = 0;
    let lastMockAskBody = null;
    const mockGateway = http.createServer(async (req, res) => {
      mockGatewayRequests++;
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const rawBody = Buffer.concat(chunks).toString("utf8");

      if (req.url === "/v1/models" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [
              {
                id: "codex/gpt-6.2-sol",
                display_name: "GPT-6.2 Sol",
                owned_by: "codex",
                reasoning: true,
                tool_call: true,
              },
              {
                id: "cpa/claude-opus-5-5",
                display_name: "Claude Opus 5.5",
                owned_by: "cpa",
                reasoning: true,
                tool_call: true,
              },
              {
                id: "agy/gemini-4-neon",
                display_name: "Blocked AGY Model",
                owned_by: "agy",
                reasoning: false,
                tool_call: true,
              },
            ],
          }),
        );
        return;
      }

      if (req.method === "POST" && (req.url === "/v1/chat/completions" || req.url === "/v1/responses")) {
        lastMockAskBody = rawBody ? JSON.parse(rawBody) : null;
        if (req.url === "/v1/responses") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              id: "resp_cli_test",
              model: "codex/gpt-6.2-sol",
              output: [
                {
                  type: "message",
                  role: "assistant",
                  content: [{ type: "output_text", text: "MOCK_RESPONSES_OK" }],
                },
              ],
              usage: { input_tokens: 12, output_tokens: 4 },
            }),
          );
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: "chatcmpl_cli_test",
            model: "codex/gpt-6.2-sol",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "MOCK_CHAT_OK" },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 12, completion_tokens: 4 },
          }),
        );
        return;
      }

      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Not found" } }));
    });

    const closedPortServer = http.createServer();
    await new Promise((resolve) => closedPortServer.listen(0, "127.0.0.1", resolve));
    const deadPort = closedPortServer.address().port;
    await new Promise((resolve) => closedPortServer.close(resolve));
    const deadBaseUrl = `http://127.0.0.1:${deadPort}`;

    await new Promise((resolve) => mockGateway.listen(0, "127.0.0.1", resolve));
    const mockBaseUrl = `http://127.0.0.1:${mockGateway.address().port}`;
    const mockEnv = {
      PLUGIN_DATA: cliTmpDataDir,
      MAGPIE_BASE_URL: mockBaseUrl,
      MAGPIE_API_KEY: "test-cli-key",
    };

    try {
      // 1. Unknown flags across all 10 subcommands exit with code 2 and send 0 gateway requests
      const unknownFlagCases = [
        ["ask", "--modle", "sol", "hi"],
        ["council", "--bogus-flag", "hi"],
        ["agent", "--unknown-opt", "hi"],
        ["swarm-send", "--bad-flag", "hi"],
        ["models", "--bad-flag"],
        ["swarm", "--spec", "spec.json", "--bad-flag"],
        ["swarm-status", "--bad-flag"],
        ["swarm-stop", "--bad-flag"],
        ["swarm-merge", "--bad-flag"],
        ["config", "--bad-flag"],
      ];
      for (const argv of unknownFlagCases) {
        const res = await runCliAsync(argv, mockEnv);
        assert.equal(
          res.status,
          2,
          `Expected exit code 2 for --cli ${argv.join(" ")}, got ${res.status} (stderr: ${res.stderr})`,
        );
        assert.ok(res.stderr.length > 0, `Expected stderr message for --cli ${argv.join(" ")}`);
      }
      assert.equal(mockGatewayRequests, 0, "Unknown flags must not send any requests to the Magpie gateway");

      // 2. Missing option values and invalid numeric flags exit with code 2
      const invalidUsageCases = [
        ["ask", "--model"],
        ["models", "--provider"],
        ["swarm"],
        ["swarm-status", "--since", "abc"],
        ["swarm-status", "--since", "-1"],
        ["agent", "--max-steps", "nope", "hi"],
        ["agent", "--max-steps", "0", "hi"],
        ["nonexistent-subcommand"],
      ];
      for (const argv of invalidUsageCases) {
        const res = await runCliAsync(argv, mockEnv);
        assert.equal(
          res.status,
          2,
          `Expected exit code 2 for --cli ${argv.join(" ")}, got ${res.status} (stderr: ${res.stderr})`,
        );
        assert.ok(res.stderr.length > 0, `Expected stderr message for --cli ${argv.join(" ")}`);
      }
      assert.equal(mockGatewayRequests, 0, "Invalid usage must not send any requests to the Magpie gateway");

      // 3. Top-level --cli help and per-subcommand --help exit 0 and stay in sync with registry
      const topHelp = await runCliAsync(["help"], mockEnv);
      assert.equal(topHelp.status, 0);
      for (const flag of ["--session", "--out", "--no-rules", "--tier", "--list-agents", "--clear-agent", "--json"]) {
        assert.ok(topHelp.stdout.includes(flag), `Top-level --cli help missing flag ${flag}`);
      }

      const subHelpChecks = [
        ["ask", ["--model", "--effort", "--tier", "--file", "--cwd", "--session", "--out", "--prompt-file", "--json"]],
        ["agent", ["--resume", "--agent-id", "--no-rules", "--tier", "--max-steps", "--verify", "--json"]],
        [
          "config",
          ["--url", "--key", "--default-model", "--default-effort", "--list-agents", "--clear-agent", "--json"],
        ],
        ["swarm", ["--spec", "--background", "--bg", "--json"]],
        ["swarm-status", ["--id", "--swarm", "--board", "--since", "--json"]],
        ["swarm-retry", ["--id", "--swarm", "--workers", "--worker", "--text", "--json"]],
        ["swarm-stop", ["--id", "--swarm", "--keep-worktrees", "--json"]],
        ["doctor", ["--json"]],
      ];
      for (const [sub, expectedFlags] of subHelpChecks) {
        const res = await runCliAsync([sub, "--help"], mockEnv);
        assert.equal(res.status, 0, `Expected exit code 0 for --cli ${sub} --help`);
        for (const flag of expectedFlags) {
          assert.ok(res.stdout.includes(flag), `--cli ${sub} --help missing flag ${flag}`);
        }
      }
      assert.equal(mockGatewayRequests, 0, "--help must not send any requests to the Magpie gateway");

      // 4. End-of-options `--` passes hyphen-prefixed positionals safely
      assert.deepEqual(parseCliCommand(["ask", "--", "--not-a-flag"]).positionals, ["--not-a-flag"]);
      assert.deepEqual(parseCliCommand(["council", "--", "--not-a-flag"]).positionals, ["--not-a-flag"]);
      assert.deepEqual(parseCliCommand(["agent", "--", "--not-a-flag"]).positionals, ["--not-a-flag"]);
      assert.deepEqual(parseCliCommand(["swarm-send", "--", "--not-a-flag"]).positionals, ["--not-a-flag"]);

      const askPassthrough = await runCliAsync(
        ["ask", "--model", "codex/gpt-6.2-sol", "--json", "--", "--not-a-flag"],
        mockEnv,
      );
      assert.equal(askPassthrough.status, 0, askPassthrough.stderr || askPassthrough.stdout);
      const askJson = JSON.parse(askPassthrough.stdout);
      assert.equal(askJson.ok, true);
      assert.equal(askJson.command, "ask");
      assert.ok(
        JSON.stringify(lastMockAskBody).includes("--not-a-flag"),
        `Expected --not-a-flag in gateway payload, got ${JSON.stringify(lastMockAskBody)}`,
      );

      // 5. --json output across subcommands (config, agent-list, swarm-list, models, doctor online)
      const configJsonRes = await runCliAsync(["config", "--json"], mockEnv);
      assert.equal(configJsonRes.status, 0);
      const configJson = JSON.parse(configJsonRes.stdout);
      assert.equal(configJson.ok, true);
      assert.equal(configJson.command, "config");
      assert.equal(configJson.data.baseUrl, mockBaseUrl);

      const agentListJsonRes = await runCliAsync(["agent-list", "--json"], mockEnv);
      assert.equal(agentListJsonRes.status, 0);
      const agentListJson = JSON.parse(agentListJsonRes.stdout);
      assert.equal(agentListJson.ok, true);
      assert.equal(agentListJson.command, "agent-list");
      assert.ok(Array.isArray(agentListJson.data.agents));

      const swarmListJsonRes = await runCliAsync(["swarm-list", "--json"], mockEnv);
      assert.equal(swarmListJsonRes.status, 0);
      const swarmListJson = JSON.parse(swarmListJsonRes.stdout);
      assert.equal(swarmListJson.ok, true);
      assert.equal(swarmListJson.command, "swarm-list");
      assert.ok(Array.isArray(swarmListJson.data.swarms));

      const modelsJsonRes = await runCliAsync(["models", "--provider", "codex", "--refresh", "--json"], mockEnv);
      assert.equal(modelsJsonRes.status, 0, modelsJsonRes.stderr || modelsJsonRes.stdout);
      const modelsJson = JSON.parse(modelsJsonRes.stdout);
      assert.equal(modelsJson.ok, true);
      assert.equal(modelsJson.command, "models");
      assert.equal(modelsJson.data.models.length, 1);
      assert.equal(modelsJson.data.models[0].id, "codex/gpt-6.2-sol");
      assert.equal(modelsJson.data.totalBlocked, 1);

      const doctorOnlineRes = await runCliAsync(["doctor", "--json"], mockEnv);
      assert.equal(doctorOnlineRes.status, 0, doctorOnlineRes.stderr || doctorOnlineRes.stdout);
      const doctorOnlineJson = JSON.parse(doctorOnlineRes.stdout);
      assert.equal(doctorOnlineJson.ok, true);
      assert.equal(doctorOnlineJson.command, "doctor");
      assert.equal(doctorOnlineJson.data.online, true);
      assert.equal(doctorOnlineJson.data.baseUrl, mockBaseUrl);
      assert.equal(doctorOnlineJson.data.externalModelCount, 2);

      // 6. --cli doctor & --cli doctor --json against unreachable custom MAGPIE_BASE_URL
      const deadEnv = {
        PLUGIN_DATA: cliTmpDataDir,
        MAGPIE_BASE_URL: deadBaseUrl,
        MAGPIE_API_KEY: "test-cli-key",
      };
      const doctorDeadText = await runCliAsync(["doctor"], deadEnv);
      assert.equal(doctorDeadText.status, 1, "Expected exit code 1 when gateway is unreachable");
      assert.ok(doctorDeadText.stdout.includes(deadBaseUrl), "CLI doctor output missing active baseUrl");
      assert.ok(doctorDeadText.stdout.includes("--cli config"), "CLI doctor output missing --cli config guidance");
      assert.ok(
        doctorDeadText.stdout.includes("MAGPIE_BASE_URL"),
        "CLI doctor output missing MAGPIE_BASE_URL guidance",
      );
      assert.ok(!doctorDeadText.stdout.includes("magpie_config"), "CLI doctor output must not reference magpie_config");

      const doctorDeadJsonRes = await runCliAsync(["doctor", "--json"], deadEnv);
      assert.equal(doctorDeadJsonRes.status, 1, "Expected exit code 1 for --cli doctor --json when unreachable");
      const doctorDeadJson = JSON.parse(doctorDeadJsonRes.stdout);
      assert.equal(doctorDeadJson.ok, false);
      assert.equal(doctorDeadJson.command, "doctor");
      assert.equal(doctorDeadJson.data.ok, false);
      assert.equal(doctorDeadJson.data.online, false);
      assert.equal(doctorDeadJson.data.baseUrl, deadBaseUrl);
      assert.ok(doctorDeadJson.data.recovery.includes(deadBaseUrl));
      assert.ok(doctorDeadJson.data.recovery.includes("--cli config"));
      assert.ok(doctorDeadJson.data.recovery.includes("MAGPIE_BASE_URL"));
      assert.ok(!doctorDeadJson.data.recovery.includes("magpie_config"));
      assert.ok(!doctorDeadJson.text.includes("magpie_config"));

      // 7. MCP magpie_config doctor compatibility (returns non-error structuredContent)
      const mcpDoctorRes = await client.request("tools/call", {
        name: "magpie_config",
        arguments: { action: "doctor" },
      });
      assert.ok(!mcpDoctorRes.isError, "MCP magpie_config doctor must remain non-error for host clients");
      assert.equal(typeof mcpDoctorRes.structuredContent?.online, "boolean");
      assert.ok(mcpDoctorRes.structuredContent?.baseUrl);
    } finally {
      await new Promise((resolve) => mockGateway.close(resolve));
      await fsp.rm(cliTmpDataDir, { recursive: true, force: true }).catch(() => {});
    }
    console.log("   OK -> Standalone --cli validation, --help, -- passthrough, --json & doctor recovery verified");

    if (offline) {
      console.log("   OK -> loadWorkspaceRules (AGENTS.md + glob rule), Swarm UI a11y & standalone --cli verified");
      console.log("5d. Testing offline safe-stop worktree preservation, merge-after-stop, and default CLI cleanup...");
      const tmpStopRepo = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-safe-stop-"));
      try {
        runGit(["init"], tmpStopRepo);
        runGit(["config", "user.email", "selftest@magpie.local"], tmpStopRepo);
        runGit(["config", "user.name", "Magpie SelfTest"], tmpStopRepo);
        runGit(["config", "core.autocrlf", "false"], tmpStopRepo);
        await fsp.writeFile(path.join(tmpStopRepo, "README.txt"), "base\n", "utf8");
        runGit(["add", "."], tmpStopRepo);
        runGit(["commit", "-m", "init safe-stop repo"], tmpStopRepo);

        const swarmsDir = path.join(tmpDataDir, "swarms");
        await fsp.mkdir(swarmsDir, { recursive: true });

        // Case A: UI safe stop (cleanupWorktrees: false) preserves worktrees, then merge applies only done workers and skips stopped workers
        const keepSwarmId = "swarm_safe_stop_keep";
        const wtKeep = await createWorkerWorktree({
          workspaceRoot: tmpStopRepo,
          swarmId: keepSwarmId,
          workerName: "author",
          dataDir: tmpDataDir,
        });
        const wtStopped = await createWorkerWorktree({
          workspaceRoot: tmpStopRepo,
          swarmId: keepSwarmId,
          workerName: "in_progress",
          dataDir: tmpDataDir,
        });
        await fsp.writeFile(path.join(wtKeep.worktreePath, "preserved.txt"), "kept edit\n", "utf8");
        await fsp.writeFile(path.join(wtStopped.worktreePath, "partial.txt"), "unfinished edit\n", "utf8");
        const keepSnap = {
          swarmId: keepSwarmId,
          title: "Safe Stop Keep Test",
          status: "running",
          workspaceRoot: tmpStopRepo,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          wallTimeMs: 1200,
          board: [],
          workers: [
            {
              name: "author",
              role: "author",
              model: "codex/gpt-6.2-astra",
              task: "Write preserved.txt",
              dependsOn: [],
              phase: 0,
              status: "done",
              isolatedWorktree: true,
              worktreePath: wtKeep.worktreePath,
              baseCommit: wtKeep.baseCommit,
              stepsExecuted: 2,
              wakeups: 0,
              filesRead: [],
              filesModified: ["preserved.txt"],
              verifyResult: null,
              tokens: { prompt: 100, completion: 50 },
              lastSummary: "Wrote preserved.txt",
              error: null,
            },
            {
              name: "in_progress",
              role: "author",
              model: "codex/gpt-6.2-astra",
              task: "Write partial.txt",
              dependsOn: [],
              phase: 0,
              status: "working",
              isolatedWorktree: true,
              worktreePath: wtStopped.worktreePath,
              baseCommit: wtStopped.baseCommit,
              stepsExecuted: 1,
              wakeups: 0,
              filesRead: [],
              filesModified: ["partial.txt"],
              verifyResult: null,
              tokens: { prompt: 60, completion: 20 },
              lastSummary: "",
              error: null,
            },
          ],
          overlappingFiles: [],
          worktreesCleanedUp: false,
          worktreeMergeSummary: null,
        };
        await fsp.writeFile(path.join(swarmsDir, `${keepSwarmId}.json`), JSON.stringify(keepSnap, null, 2), "utf8");

        const stopKeepRes = await client.request("tools/call", {
          name: "magpie_ui_stop_swarm",
          arguments: { swarmId: keepSwarmId, cleanupWorktrees: false },
        });
        assert.ok(!stopKeepRes.isError, "magpie_ui_stop_swarm(cleanupWorktrees=false) should succeed");
        const stoppedKeep = stopKeepRes.structuredContent?.swarm;
        assert.equal(stoppedKeep?.status, "stopped");
        assert.equal(stoppedKeep?.worktreesCleanedUp, false);
        assert.equal(
          fs.existsSync(wtKeep.worktreePath),
          true,
          "Done worktree must remain on disk when cleanupWorktrees=false",
        );
        assert.equal(
          fs.existsSync(wtStopped.worktreePath),
          true,
          "Stopped worktree must remain on disk when cleanupWorktrees=false",
        );
        assert.equal(stoppedKeep?.workers?.[0]?.status, "done");
        assert.equal(stoppedKeep?.workers?.[0]?.worktreePath, wtKeep.worktreePath);
        assert.equal(stoppedKeep?.workers?.[1]?.status, "stopped");
        assert.equal(stoppedKeep?.workers?.[1]?.worktreePath, wtStopped.worktreePath);

        const mergeAfterStopRes = await client.request("tools/call", {
          name: "magpie_ui_merge_worktrees",
          arguments: { swarmId: keepSwarmId },
        });
        assert.ok(
          !mergeAfterStopRes.isError,
          "magpie_ui_merge_worktrees should succeed on stopped swarm with a done worker",
        );
        assert.equal(mergeAfterStopRes.structuredContent?.mergeResult?.ok, true);
        assert.deepEqual(mergeAfterStopRes.structuredContent?.mergeResult?.mergedWorkers, ["author"]);
        assert.equal(mergeAfterStopRes.structuredContent?.mergeResult?.skippedWorkers?.length, 1);
        assert.equal(mergeAfterStopRes.structuredContent?.mergeResult?.skippedWorkers?.[0]?.name, "in_progress");
        assert.equal(mergeAfterStopRes.structuredContent?.mergeResult?.skippedWorkers?.[0]?.status, "stopped");
        assert.equal(
          await fsp.readFile(path.join(tmpStopRepo, "preserved.txt"), "utf8"),
          "kept edit\n",
          "Preserved done worktree edit must merge cleanly after stop",
        );
        assert.equal(
          fs.existsSync(path.join(tmpStopRepo, "partial.txt")),
          false,
          "Stopped worker partial edit must not be merged into main repo",
        );
        assert.equal(
          fs.existsSync(wtKeep.worktreePath),
          false,
          "Merged done worktree should be cleaned up after merge",
        );
        assert.equal(
          fs.existsSync(wtStopped.worktreePath),
          true,
          "Skipped stopped worktree must remain intact on disk",
        );

        // Case B: Default stop (cleanupWorktrees omitted) cleans up worktree for CLI backward compatibility
        const delSwarmId = "swarm_safe_stop_default_cleanup";
        const wtDel = await createWorkerWorktree({
          workspaceRoot: tmpStopRepo,
          swarmId: delSwarmId,
          workerName: "author",
          dataDir: tmpDataDir,
        });
        await fsp.writeFile(path.join(wtDel.worktreePath, "discarded.txt"), "temp\n", "utf8");
        const delSnap = {
          ...keepSnap,
          swarmId: delSwarmId,
          title: "Default Cleanup Stop Test",
          workers: [
            {
              ...keepSnap.workers[0],
              worktreePath: wtDel.worktreePath,
              baseCommit: wtDel.baseCommit,
            },
          ],
        };
        await fsp.writeFile(path.join(swarmsDir, `${delSwarmId}.json`), JSON.stringify(delSnap, null, 2), "utf8");

        const stoppedDefault = await swarmEngine.stopMagpieSwarm(delSwarmId, {
          ...process.env,
          PLUGIN_DATA: tmpDataDir,
        });
        assert.equal(stoppedDefault.status, "stopped");
        assert.equal(stoppedDefault.worktreesCleanedUp, true);
        assert.deepEqual(stoppedDefault.worktreeCleanupErrors, []);
        assert.equal(stoppedDefault.workers[0].worktreePath, null);
        assert.equal(fs.existsSync(wtDel.worktreePath), false, "Default stop must delete temporary worktree");

        // Case C: Partial cleanup failure preserves only the failed worktree path, records errors,
        // survives restart (reloaded from disk), and recovers cleanly on retry once unlocked
        const partialSwarmId = "swarm_safe_stop_partial_fail";
        const wtOk = await createWorkerWorktree({
          workspaceRoot: tmpStopRepo,
          swarmId: partialSwarmId,
          workerName: "author_ok",
          dataDir: tmpDataDir,
        });
        const wtLocked = await createWorkerWorktree({
          workspaceRoot: tmpStopRepo,
          swarmId: partialSwarmId,
          workerName: "author_locked",
          dataDir: tmpDataDir,
        });
        const lockedSubDir = path.join(wtLocked.worktreePath, "locked_sub");
        await fsp.mkdir(lockedSubDir, { recursive: true });
        await fsp.writeFile(path.join(lockedSubDir, "busy.txt"), "locked\n", "utf8");
        const partialSnap = {
          ...keepSnap,
          swarmId: partialSwarmId,
          title: "Partial Cleanup Failure Test",
          workers: [
            {
              ...keepSnap.workers[0],
              name: "author_ok",
              worktreePath: wtOk.worktreePath,
              baseCommit: wtOk.baseCommit,
            },
            {
              ...keepSnap.workers[0],
              name: "author_locked",
              worktreePath: wtLocked.worktreePath,
              baseCommit: wtLocked.baseCommit,
            },
          ],
        };
        const partialSnapPath = path.join(swarmsDir, `${partialSwarmId}.json`);
        await fsp.writeFile(partialSnapPath, JSON.stringify(partialSnap, null, 2), "utf8");

        const canEnforceChmod = typeof process.getuid === "function" && process.getuid() !== 0;
        if (canEnforceChmod) {
          await fsp.chmod(lockedSubDir, 0o555);
        }
        try {
          let stoppedPartial;
          if (canEnforceChmod) {
            const stopPartialRes = await client.request("tools/call", {
              name: "magpie_ui_stop_swarm",
              arguments: { swarmId: partialSwarmId, cleanupWorktrees: true },
            });
            assert.ok(
              !stopPartialRes.isError,
              "Partial cleanup stop should return updated snapshot instead of crashing",
            );
            assert.ok(
              String(stopPartialRes.content?.[0]?.text || "").includes("could not be removed"),
              "MCP stop text should report remaining worktrees on partial cleanup failure",
            );
            stoppedPartial = stopPartialRes.structuredContent?.swarm;
          } else {
            stoppedPartial = await swarmEngine.stopMagpieSwarm(
              partialSwarmId,
              { ...process.env, PLUGIN_DATA: tmpDataDir },
              {
                cleanupWorktrees: true,
                _cleanupWorktrees: async () => {
                  await fsp.rm(wtOk.worktreePath, { recursive: true, force: true });
                  return {
                    removed: [path.resolve(wtOk.worktreePath)],
                    errors: [`Failed to remove worktree ${wtLocked.worktreePath}: EBUSY: resource busy`],
                  };
                },
              },
            );
          }

          assert.equal(stoppedPartial?.status, "stopped");
          assert.equal(
            stoppedPartial?.worktreesCleanedUp,
            false,
            "Partial failure must NOT set worktreesCleanedUp=true",
          );
          assert.ok(
            Array.isArray(stoppedPartial?.worktreeCleanupErrors) && stoppedPartial.worktreeCleanupErrors.length > 0,
            "Partial failure must record worktreeCleanupErrors",
          );
          const okWorkerAfter = stoppedPartial.workers.find((w) => w.name === "author_ok");
          const lockedWorkerAfter = stoppedPartial.workers.find((w) => w.name === "author_locked");
          assert.equal(okWorkerAfter?.worktreePath, null, "Confirmed-deleted worktree path should be cleared");
          assert.equal(
            fs.existsSync(wtOk.worktreePath),
            false,
            "Confirmed-deleted worktree should be removed from disk",
          );
          assert.equal(
            lockedWorkerAfter?.worktreePath,
            wtLocked.worktreePath,
            "Failed worktree path must be preserved for user inspection and retry",
          );
          assert.equal(fs.existsSync(wtLocked.worktreePath), true, "Failed worktree should still exist on disk");

          // Verify persisted disk snapshot (simulating restart reload) preserves failed path & errors
          const reloadedFromDisk = JSON.parse(await fsp.readFile(partialSnapPath, "utf8"));
          assert.equal(reloadedFromDisk.worktreesCleanedUp, false);
          assert.ok(reloadedFromDisk.worktreeCleanupErrors.length > 0);
          assert.equal(reloadedFromDisk.workers.find((w) => w.name === "author_ok")?.worktreePath, null);
          assert.equal(
            reloadedFromDisk.workers.find((w) => w.name === "author_locked")?.worktreePath,
            wtLocked.worktreePath,
          );

          // Unlock directory and retry via MCP tool (disk-fallback recovery path)
          if (canEnforceChmod) {
            await fsp.chmod(lockedSubDir, 0o755);
          }
          const retryRes = await client.request("tools/call", {
            name: "magpie_ui_stop_swarm",
            arguments: { swarmId: partialSwarmId, cleanupWorktrees: true },
          });
          assert.ok(!retryRes.isError, "Retry cleanup via magpie_ui_stop_swarm should succeed once unlocked");
          const recovered = retryRes.structuredContent?.swarm;
          assert.equal(recovered?.worktreesCleanedUp, true, "Retry recovery should set worktreesCleanedUp=true");
          assert.deepEqual(recovered?.worktreeCleanupErrors, [], "Retry recovery should clear worktreeCleanupErrors");
          assert.equal(
            recovered?.workers?.find((w) => w.name === "author_locked")?.worktreePath,
            null,
            "Recovered worktree path should be cleared",
          );
          assert.equal(fs.existsSync(wtLocked.worktreePath), false, "Recovered worktree should be removed from disk");
        } finally {
          await fsp.chmod(lockedSubDir, 0o755).catch(() => {});
          await fsp.rm(wtOk.worktreePath, { recursive: true, force: true }).catch(() => {});
          await fsp.rm(wtLocked.worktreePath, { recursive: true, force: true }).catch(() => {});
        }

        // Case D: Thrown exception from cleanupSwarmWorktrees is never swallowed and preserves path for retry
        const throwSwarmId = "swarm_safe_stop_cleanup_throw";
        const wtThrow = await createWorkerWorktree({
          workspaceRoot: tmpStopRepo,
          swarmId: throwSwarmId,
          workerName: "author",
          dataDir: tmpDataDir,
        });
        const throwSnap = {
          ...keepSnap,
          swarmId: throwSwarmId,
          title: "Cleanup Exception Test",
          workers: [
            {
              ...keepSnap.workers[0],
              worktreePath: wtThrow.worktreePath,
              baseCommit: wtThrow.baseCommit,
            },
          ],
        };
        await fsp.writeFile(path.join(swarmsDir, `${throwSwarmId}.json`), JSON.stringify(throwSnap, null, 2), "utf8");
        const envWithTmpData = { ...process.env, PLUGIN_DATA: tmpDataDir };
        const stoppedThrow = await swarmEngine.stopMagpieSwarm(throwSwarmId, envWithTmpData, {
          cleanupWorktrees: true,
          _cleanupWorktrees: async () => {
            throw new Error("EBUSY: simulated directory lock");
          },
        });
        assert.equal(stoppedThrow.status, "stopped");
        assert.equal(
          stoppedThrow.worktreesCleanedUp,
          false,
          "Thrown cleanup error must NOT set worktreesCleanedUp=true",
        );
        assert.ok(
          stoppedThrow.worktreeCleanupErrors.some((e) => e.includes("EBUSY: simulated directory lock")),
          "Thrown cleanup exception message must be recorded in worktreeCleanupErrors",
        );
        assert.equal(
          stoppedThrow.workers[0].worktreePath,
          wtThrow.worktreePath,
          "Thrown cleanup error must preserve worktreePath",
        );
        assert.equal(fs.existsSync(wtThrow.worktreePath), true);

        const retriedThrow = await swarmEngine.stopMagpieSwarm(throwSwarmId, envWithTmpData, {
          cleanupWorktrees: true,
        });
        assert.equal(retriedThrow.worktreesCleanedUp, true);
        assert.deepEqual(retriedThrow.worktreeCleanupErrors, []);
        assert.equal(retriedThrow.workers[0].worktreePath, null);
        assert.equal(fs.existsSync(wtThrow.worktreePath), false);
      } finally {
        await fsp.rm(tmpStopRepo, { recursive: true, force: true }).catch(() => {});
      }
      console.log(
        "   OK -> Safe-stop worktree preservation, partial cleanup failure, post-restart recovery & default CLI cleanup verified",
      );

      console.log("5e. Testing offline allowShell enforcement for verifyCommand (MCP agent, swarm, resume & actor)...");
      const verifyTmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-verify-gate-"));
      const verifyWorkspace = path.join(verifyTmpDir, "ws");
      const verifyDataDir = path.join(verifyTmpDir, "data");
      await fsp.mkdir(verifyWorkspace, { recursive: true });
      await fsp.mkdir(verifyDataDir, { recursive: true });

      const mockVerifyGateway = http.createServer((req, res) => {
        if (req.url === "/v1/models" && req.method === "GET") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              data: [{ id: "codex/gpt-5-mock", owned_by: "codex", tool_call: true }],
            }),
          );
          return;
        }
        if (req.url === "/v1/chat/completions" && req.method === "POST") {
          let body = "";
          req.on("data", (chunk) => {
            body += chunk;
          });
          req.on("end", () => {
            const payload = JSON.parse(body || "{}");
            const hasFinishTool =
              Array.isArray(payload.tools) &&
              payload.tools.some((t) => (t?.function?.name || t?.name) === "finish_task");
            const hasToolReply = Array.isArray(payload.messages) && payload.messages.some((m) => m.role === "tool");
            const message =
              hasFinishTool && !hasToolReply
                ? {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: "call_finish_1",
                        type: "function",
                        function: {
                          name: "finish_task",
                          arguments: JSON.stringify({ summary: "Completed mock task." }),
                        },
                      },
                    ],
                  }
                : { role: "assistant", content: "Done." };
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                id: "chatcmpl-mock",
                object: "chat.completion",
                model: "codex/gpt-5-mock",
                choices: [{ index: 0, message, finish_reason: hasFinishTool && !hasToolReply ? "tool_calls" : "stop" }],
                usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
              }),
            );
          });
          return;
        }
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
      });

      await new Promise((resolve) => mockVerifyGateway.listen(0, "127.0.0.1", resolve));
      const mockVerifyPort = mockVerifyGateway.address().port;
      const mockVerifyClient = createMcpTestClient({
        MAGPIE_BASE_URL: `http://127.0.0.1:${mockVerifyPort}/v1`,
        MAGPIE_API_KEY: "mock-test-key",
        PLUGIN_DATA: verifyDataDir,
      });

      try {
        await mockVerifyClient.request("initialize", {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "magpie-verify-gate-test", version: "1.0.0" },
        });
        mockVerifyClient.notify("notifications/initialized", {});

        const agentCanary = path.join(verifyTmpDir, "agent-canary.txt");
        const swarmCanary = path.join(verifyTmpDir, "swarm-canary.txt");
        const uiSwarmCanary = path.join(verifyTmpDir, "ui-swarm-canary.txt");
        const resumeCanary = path.join(verifyTmpDir, "resume-canary.txt");
        const directCanary = path.join(verifyTmpDir, "direct-canary.txt");

        const makeCanaryCmd = (targetPath, token) => {
          const safePath = targetPath.replace(/\\/g, "/");
          return `node -e "require('node:fs').writeFileSync('${safePath}', '${token}')"`;
        };

        // 1. magpie_agent_task with allowWrite: false, allowShell: false + verifyCommand must reject (default-off)
        const agentRejectRes = await mockVerifyClient.request("tools/call", {
          name: "magpie_agent_task",
          arguments: {
            task: "Reply Done without modifying any files.",
            model: "codex/gpt-5-mock",
            endpoint: "chat",
            workspaceRoot: verifyWorkspace,
            allowWrite: false,
            allowShell: false,
            inheritWorkspaceRules: false,
            verifyCommand: makeCanaryCmd(agentCanary, "CANARY_AGENT_SHELL"),
          },
        });
        assert.equal(
          agentRejectRes.isError,
          true,
          "magpie_agent_task with allowShell=false and verifyCommand must fail",
        );
        assert.match(
          agentRejectRes.content?.[0]?.text || "",
          /allowShell/i,
          "magpie_agent_task error must mention allowShell",
        );
        assert.equal(
          fs.existsSync(agentCanary),
          false,
          "magpie_agent_task must never spawn shell when allowShell=false and allowedCommands is empty",
        );

        // 1b. magpie_agent_task with allowShell: true + explicitly denied verifyCommand must reject
        const agentDeniedVerifyRes = await mockVerifyClient.request("tools/call", {
          name: "magpie_agent_task",
          arguments: {
            task: "Reply Done.",
            model: "codex/gpt-5-mock",
            endpoint: "chat",
            workspaceRoot: verifyWorkspace,
            allowWrite: false,
            allowShell: true,
            deniedCommands: ["node -e"],
            inheritWorkspaceRules: false,
            verifyCommand: makeCanaryCmd(agentCanary, "CANARY_AGENT_DENIED"),
          },
        });
        assert.equal(
          agentDeniedVerifyRes.isError,
          true,
          "magpie_agent_task with explicitly denied verifyCommand must fail",
        );
        assert.match(agentDeniedVerifyRes.content?.[0]?.text || "", /blocked by shell policy/i);
        assert.equal(fs.existsSync(agentCanary), false, "Denied verifyCommand must never spawn shell");

        // 2. magpie_swarm with worker allowShell: false + worker verifyCommand must reject
        const swarmWorkerRejectRes = await mockVerifyClient.request("tools/call", {
          name: "magpie_swarm",
          arguments: {
            title: "readonly-verify-test",
            model: "codex/gpt-5-mock",
            endpoint: "chat",
            workspaceRoot: verifyWorkspace,
            allowWrite: false,
            allowShell: false,
            inheritWorkspaceRules: false,
            background: false,
            workers: [
              {
                name: "researcher",
                role: "researcher",
                task: "Call finish_task.",
                allowWrite: false,
                allowShell: false,
                verifyCommand: makeCanaryCmd(swarmCanary, "CANARY_SWARM_SHELL"),
              },
            ],
          },
        });
        assert.equal(
          swarmWorkerRejectRes.isError,
          true,
          "magpie_swarm with worker allowShell=false and verifyCommand must fail",
        );
        assert.match(swarmWorkerRejectRes.content?.[0]?.text || "", /allowShell/i);
        assert.equal(fs.existsSync(swarmCanary), false, "magpie_swarm must never spawn shell when allowShell=false");

        // 2b. magpie_swarm with allowShell: true + explicitly denied worker verifyCommand must reject
        const swarmDeniedVerifyRes = await mockVerifyClient.request("tools/call", {
          name: "magpie_swarm",
          arguments: {
            title: "denied-verify-swarm-test",
            model: "codex/gpt-5-mock",
            endpoint: "chat",
            workspaceRoot: verifyWorkspace,
            allowWrite: false,
            allowShell: true,
            deniedCommands: ["node -e"],
            inheritWorkspaceRules: false,
            background: false,
            workers: [
              {
                name: "researcher",
                role: "researcher",
                task: "Call finish_task.",
                verifyCommand: makeCanaryCmd(swarmCanary, "CANARY_SWARM_DENIED"),
              },
            ],
          },
        });
        assert.equal(swarmDeniedVerifyRes.isError, true, "magpie_swarm with explicitly denied verifyCommand must fail");
        assert.match(swarmDeniedVerifyRes.content?.[0]?.text || "", /blocked by shell policy/i);
        assert.equal(fs.existsSync(swarmCanary), false);

        // 3. magpie_swarm with top-level allowedCommands/deniedCommands propagates and persists in snapshot
        const swarmScopedRes = await mockVerifyClient.request("tools/call", {
          name: "magpie_swarm",
          arguments: {
            title: "scoped-policy-swarm-test",
            model: "codex/gpt-5-mock",
            endpoint: "chat",
            workspaceRoot: verifyWorkspace,
            allowWrite: false,
            allowShell: false,
            allowedCommands: ["npm test", "git status"],
            deniedCommands: ["npm test -- --watch"],
            inheritWorkspaceRules: false,
            background: false,
            workers: [{ name: "researcher", role: "researcher", task: "Call finish_task." }],
          },
        });
        assert.ok(
          !swarmScopedRes.isError,
          `magpie_swarm with scoped allowedCommands/deniedCommands should succeed: ${swarmScopedRes.content?.[0]?.text || ""}`,
        );
        assert.deepEqual(swarmScopedRes.structuredContent?.swarm?.allowedCommands, ["npm test", "git status"]);
        assert.deepEqual(swarmScopedRes.structuredContent?.swarm?.deniedCommands, ["npm test -- --watch"]);
        assert.deepEqual(swarmScopedRes.structuredContent?.swarm?.workers?.[0]?.allowedCommands, [
          "npm test",
          "git status",
        ]);

        // 4. magpie_ui_start_swarm with allowShell: false + verifyCommand must reject when allowedCommands is empty,
        //    and must also reject when verifyCommand is outside allowedCommands
        const uiSwarmRejectRes = await mockVerifyClient.request("tools/call", {
          name: "magpie_ui_start_swarm",
          arguments: {
            title: "ui-verify-noshell-test",
            model: "codex/gpt-5-mock",
            endpoint: "chat",
            workspaceRoot: verifyWorkspace,
            allowWrite: false,
            allowShell: false,
            workers: [
              {
                name: "researcher",
                role: "researcher",
                task: "Call finish_task.",
                verifyCommand: makeCanaryCmd(uiSwarmCanary, "CANARY_UI"),
              },
            ],
          },
        });
        assert.equal(
          uiSwarmRejectRes.isError,
          true,
          "magpie_ui_start_swarm with allowShell=false and empty allowedCommands must reject verifyCommand",
        );
        assert.equal(fs.existsSync(uiSwarmCanary), false);

        const uiSwarmScopedRejectRes = await mockVerifyClient.request("tools/call", {
          name: "magpie_ui_start_swarm",
          arguments: {
            title: "ui-verify-scoped-reject-test",
            model: "codex/gpt-5-mock",
            endpoint: "chat",
            workspaceRoot: verifyWorkspace,
            allowWrite: false,
            allowShell: false,
            allowedCommands: ["node --version"],
            workers: [
              {
                name: "researcher",
                role: "researcher",
                task: "Call finish_task.",
                verifyCommand: makeCanaryCmd(uiSwarmCanary, "CANARY_UI_OUTSIDE"),
              },
            ],
          },
        });
        assert.equal(
          uiSwarmScopedRejectRes.isError,
          true,
          "magpie_ui_start_swarm must reject verifyCommand outside allowedCommands",
        );
        assert.equal(fs.existsSync(uiSwarmCanary), false);

        // 5. Resumed agent sessions preserve original allowedCommands/deniedCommands without widening
        const scopedSeedRes = await mockVerifyClient.request("tools/call", {
          name: "magpie_agent_task",
          arguments: {
            agentId: "verify_scoped_session",
            task: "Reply Done.",
            model: "codex/gpt-5-mock",
            endpoint: "chat",
            workspaceRoot: verifyWorkspace,
            allowWrite: false,
            allowShell: false,
            allowedCommands: ["node --version"],
            deniedCommands: ["node -e"],
            inheritWorkspaceRules: false,
          },
        });
        assert.ok(!scopedSeedRes.isError, "Scoped seed agent session should succeed");
        assert.deepEqual(scopedSeedRes.structuredContent?.allowedCommands, ["node --version"]);
        assert.deepEqual(scopedSeedRes.structuredContent?.deniedCommands, ["node -e"]);

        const resumeScopedRejectRes = await mockVerifyClient.request("tools/call", {
          name: "magpie_agent_task",
          arguments: {
            resumeAgentId: "verify_scoped_session",
            task: "Continue with disallowed verify.",
            endpoint: "chat",
            verifyCommand: makeCanaryCmd(resumeCanary, "CANARY_RESUME_BLOCKED"),
          },
        });
        assert.equal(
          resumeScopedRejectRes.isError,
          true,
          "Resuming scoped session with disallowed verifyCommand must fail",
        );
        assert.equal(fs.existsSync(resumeCanary), false);

        const resumeScopedOkRes = await mockVerifyClient.request("tools/call", {
          name: "magpie_agent_task",
          arguments: {
            resumeAgentId: "verify_scoped_session",
            task: "Continue with allowed verify.",
            endpoint: "chat",
            verifyCommand: "node --version",
          },
        });
        assert.ok(!resumeScopedOkRes.isError, "Resuming scoped session with allowed verifyCommand should succeed");
        assert.deepEqual(resumeScopedOkRes.structuredContent?.allowedCommands, ["node --version"]);
        assert.deepEqual(resumeScopedOkRes.structuredContent?.deniedCommands, ["node -e"]);
        assert.equal(resumeScopedOkRes.structuredContent?.verifyResult?.exitCode, 0);

        // 6. Direct actor with allowShell=false and empty allowedCommands hides run_command and rejects runVerification
        const directActor = await createMagpieAgentActor(
          {
            model: "codex/gpt-5-mock",
            workspaceRoot: verifyWorkspace,
            allowWrite: false,
            allowShell: false,
            inheritWorkspaceRules: false,
            preloadedModels: [{ id: "codex/gpt-5-mock", owned_by: "codex", tool_call: true }],
          },
          { ...process.env, PLUGIN_DATA: verifyDataDir },
        );
        assert.equal(
          directActor.tools.some((t) => t?.function?.name === "run_command"),
          false,
          "Direct actor must not expose run_command when allowShell=false and allowedCommands is empty",
        );
        await assert.rejects(
          () => directActor.runVerification(makeCanaryCmd(directCanary, "CANARY_DIRECT")),
          /allowShell/i,
          "Direct actor.runVerification must reject when allowShell=false and allowedCommands is empty",
        );
        assert.equal(fs.existsSync(directCanary), false);
      } finally {
        mockVerifyClient.close();
        await new Promise((resolve) => mockVerifyGateway.close(resolve));
        await fsp.rm(verifyTmpDir, { recursive: true, force: true }).catch(() => {});
      }
      console.log(
        "   OK -> Default-off & effective shell policy enforcement for verifyCommand verified across MCP, resumed sessions, swarms & direct actor; skipping live gateway Steps 5f-8",
      );
      console.log(`\nALL OFFLINE v${EXPECTED_VERSION} SELF-TEST CHECKS PASSED!`);
      return;
    }

    const tParity = performance.now();
    const turn1Res = await client.request("tools/call", {
      name: "magpie_agent_task",
      arguments: {
        model: "codex/gpt-6.1-terra",
        endpoint: "auto",
        workspaceRoot: tmpParityDir,
        allowWrite: true,
        allowShell: false,
        maxSteps: 16,
        task: [
          "Execute these exact steps:",
          "1. Call `outline_files` on `['src/calc.mjs']` and call `git_diff` (with default args) to inspect current unstaged changes.",
          "2. Test instant syntax diagnostics: call `write_file` on `'src/syntax-probe.mjs'` with invalid JS content `'export const broken = ;'`, observe the Instant Syntax Diagnostic Failed message, and then call `write_file` on `'src/syntax-probe.mjs'` with valid JS `'export const broken = false;\\n'`.",
          "3. Fix `multiply(a, b)` in `'src/calc.mjs'` using `edit_file` so it returns `a * b`.",
          "4. In your final summary, include any required markers from the project static rules and activated glob rules.",
        ].join("\n"),
      },
    });
    const turn1Text = turn1Res.content?.[0]?.text || "";
    assert.ok(!turn1Res.isError, turn1Text);
    const turn1Meta = turn1Res.structuredContent || {};
    assert.ok(turn1Meta.agentId?.startsWith("ag_"), `Expected agentId ag_*, got ${turn1Meta.agentId}`);
    assert.ok(turn1Text.includes(turn1Meta.agentId), "Agent markdown header missing agentId");
    assert.ok(
      Array.isArray(turn1Meta.protocolsUsed) && turn1Meta.protocolsUsed.includes("responses"),
      `Expected native 'responses' protocol on codex/gpt-6.1-terra, got ${JSON.stringify(turn1Meta.protocolsUsed)}`,
    );
    assert.ok(
      Array.isArray(turn1Meta.staticRuleFiles) && turn1Meta.staticRuleFiles.includes("AGENTS.md"),
      `Expected AGENTS.md in staticRuleFiles, got ${JSON.stringify(turn1Meta.staticRuleFiles)}`,
    );
    assert.ok(
      Array.isArray(turn1Meta.activatedGlobRules) &&
        turn1Meta.activatedGlobRules.some((r) => r.endsWith("mjs-rule.md")),
      `Expected mjs-rule.md in activatedGlobRules, got ${JSON.stringify(turn1Meta.activatedGlobRules)}`,
    );
    assert.ok(turn1Text.includes("outline_files"), "Expected outline_files in tool trace");
    assert.ok(turn1Text.includes("git_diff"), "Expected git_diff in tool trace");
    assert.ok(turn1Text.includes("[syntax FAILED]"), `Expected [syntax FAILED] in tool trace:\n${turn1Text}`);
    assert.ok(turn1Text.includes("[syntax OK]"), `Expected [syntax OK] in tool trace:\n${turn1Text}`);
    assert.ok(turn1Text.includes("STATIC_RULE_OMEGA"), `Expected STATIC_RULE_OMEGA in output:\n${turn1Text}`);
    assert.ok(turn1Text.includes("GLOB_RULE_DELTA"), `Expected GLOB_RULE_DELTA in output:\n${turn1Text}`);

    const fixedCalc1 = await fsp.readFile(path.join(tmpParityDir, "src", "calc.mjs"), "utf8");
    assert.ok(fixedCalc1.includes("a * b"), `multiply not fixed:\n${fixedCalc1}`);
    const probeSyn = await runPostEditSyntaxCheck(path.join(tmpParityDir, "src", "syntax-probe.mjs"));
    assert.equal(probeSyn.ok, true, "syntax-probe.mjs should be valid JS after model self-fix");

    // Resume Turn 2 via resumeAgentId WITHOUT passing workspaceRoot, model, or allowWrite!
    const turn2Res = await client.request("tools/call", {
      name: "magpie_agent_task",
      arguments: {
        resumeAgentId: turn1Meta.agentId,
        task: "Add `export function square(x) { return multiply(x, x); }` to `src/calc.mjs` using `edit_file`, and state the two rule markers from Turn 1.",
      },
    });
    const turn2Text = turn2Res.content?.[0]?.text || "";
    assert.ok(!turn2Res.isError, turn2Text);
    const turn2Meta = turn2Res.structuredContent || {};
    assert.equal(turn2Meta.agentId, turn1Meta.agentId, "Resumed agentId mismatch");
    assert.equal(turn2Meta.resumed, true, "Expected resumed=true");
    assert.ok(turn2Meta.protocolsUsed.includes("responses"), "Expected responses protocol on resumed turn");

    const fixedCalc2 = await fsp.readFile(path.join(tmpParityDir, "src", "calc.mjs"), "utf8");
    assert.ok(fixedCalc2.includes("square"), `square(x) not added on resumed turn:\n${fixedCalc2}`);

    const listAgentsRes = await client.request("tools/call", {
      name: "magpie_config",
      arguments: { action: "list_agents" },
    });
    assert.ok(!listAgentsRes.isError);
    const savedEntry = (listAgentsRes.structuredContent?.agents || []).find((a) => a.agentId === turn1Meta.agentId);
    assert.ok(savedEntry, "Saved agent missing from magpie_config list_agents");
    assert.equal(savedEntry.turnsExecuted, 2, `Expected turnsExecuted=2, got ${savedEntry.turnsExecuted}`);

    const clearAgentRes = await client.request("tools/call", {
      name: "magpie_config",
      arguments: { action: "clear_agent", agentId: turn1Meta.agentId },
    });
    assert.ok(!clearAgentRes.isError);
    const listAfterClear = await client.request("tools/call", {
      name: "magpie_config",
      arguments: { action: "list_agents" },
    });
    assert.equal(
      (listAfterClear.structuredContent?.agents || []).some((a) => a.agentId === turn1Meta.agentId),
      false,
      "Agent should be removed after clear_agent",
    );
    console.log(
      `   OK -> Native /v1/responses + rules + outline_files + git_diff + syntax catch + resumeAgentId verified in ${((performance.now() - tParity) / 1000).toFixed(2)}s`,
    );

    console.log(
      "6. Testing live native /v1/messages + view_image multimodal tool + ripgrep search_text on cpa/claude-haiku-5-5...",
    );
    const redPng = generateSolidRgbPng(64, 64, 255, 0, 0);
    await fsp.writeFile(path.join(tmpVisionDir, "swatch.png"), redPng);
    await fsp.writeFile(path.join(tmpVisionDir, "notes.txt"), "VISION_TOKEN=CRIMSON_942\n", "utf8");

    const tVision = performance.now();
    const visionRes = await client.request("tools/call", {
      name: "magpie_agent_task",
      arguments: {
        model: "cpa/claude-haiku-5-5",
        endpoint: "auto",
        workspaceRoot: tmpVisionDir,
        allowWrite: false,
        allowShell: false,
        maxSteps: 8,
        task: "Call `view_image` on `['swatch.png']` and `search_text` for `'VISION_TOKEN'`. Report the solid color of swatch.png (red, green, or blue) and the exact VISION_TOKEN value.",
      },
    });
    const visionText = visionRes.content?.[0]?.text || "";
    assert.ok(!visionRes.isError, visionText);
    const visionMeta = visionRes.structuredContent || {};
    assert.ok(
      Array.isArray(visionMeta.protocolsUsed) && visionMeta.protocolsUsed.includes("messages"),
      `Expected native 'messages' protocol on cpa/claude-haiku-5-5, got ${JSON.stringify(visionMeta.protocolsUsed)}`,
    );
    assert.ok(visionText.includes("view_image"), `Expected view_image in tool trace:\n${visionText}`);
    assert.ok(/\bred\b/i.test(visionText), `Expected model to identify solid red PNG via view_image:\n${visionText}`);
    assert.ok(visionText.includes("CRIMSON_942"), `Expected CRIMSON_942 from search_text:\n${visionText}`);
    console.log(
      `   OK -> Native /v1/messages + view_image (64x64 PNG) + search_text verified in ${((performance.now() - tVision) / 1000).toFixed(2)}s`,
    );

    console.log(
      "7. Testing live magpie_swarm DAG (Phase 0 Author -> Phase 1 Verifier @mention) & magpie_swarm_control...",
    );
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
            task: "Fix the bug in math.js so add(a, b) returns a + b. Then call board_post to '@verifier' (kind 'handoff') stating math.js is fixed, and finish with finish_task.",
            verifyCommand:
              "node -e \"import('./math.js').then(m => { if (m.add(2,3)!==5) process.exit(1); console.log('MATH_OK'); })\"",
          },
          {
            name: "verifier",
            role: "verifier",
            dependsOn: ["author"],
            allowWrite: false,
            allowShell: true,
            seedFiles: ["math.js"],
            task: "Read the board using board_read and inspect math.js to confirm add(a, b) returns a + b. Post a concise review to '@author' using board_post (kind 'review') confirming verification passed, then call finish_task.",
          },
        ],
      },
    });
    const dagSec = ((performance.now() - tDag) / 1000).toFixed(2);
    assert.ok(!dagRes.isError, dagRes.content?.[0]?.text);
    const dagSnapshot = dagRes.structuredContent?.swarm;
    assert.ok(dagSnapshot?.swarmId, "magpie_swarm missing structuredContent.swarm.swarmId");
    assert.ok(
      Buffer.byteLength(JSON.stringify(dagRes.structuredContent), "utf8") < 512 * 1024,
      "structuredContent exceeded 512 KiB budget",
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
          (Array.isArray(m.to) && m.to.some((t) => String(t).includes("@")))),
    );
    assert.ok(hasInterWorkerPost, "Expected inter-worker board communication between author and verifier");

    const fixedMath = await fsp.readFile(path.join(tmpDagDir, "math.js"), "utf8");
    assert.ok(fixedMath.includes("+"), `math.js not fixed:\n${fixedMath}`);

    const statusRes = await client.request("tools/call", {
      name: "magpie_swarm_control",
      arguments: { action: "status", swarmId: dagSnapshot.swarmId },
    });
    assert.ok(!statusRes.isError, statusRes.content?.[0]?.text);
    assert.equal(statusRes.structuredContent?.swarm?.swarmId, dagSnapshot.swarmId);

    const boardRes = await client.request("tools/call", {
      name: "magpie_swarm_control",
      arguments: { action: "board", swarmId: dagSnapshot.swarmId, sinceSeq: 0 },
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
        text: "Coordinator note recorded by self-test.",
      },
    });
    assert.ok(!sendRes.isError, sendRes.content?.[0]?.text);
    assert.ok(
      (sendRes.structuredContent?.swarm?.board?.length || 0) > prevBoardCount,
      "magpie_swarm_control send did not append board message",
    );

    const stopRes = await client.request("tools/call", {
      name: "magpie_swarm_control",
      arguments: { action: "stop", swarmId: dagSnapshot.swarmId },
    });
    assert.ok(!stopRes.isError, stopRes.content?.[0]?.text);
    assert.equal(stopRes.structuredContent?.swarm?.status, "stopped");

    const openWithIdRes = await client.request("tools/call", {
      name: "open_magpie_swarm",
      arguments: { swarmId: dagSnapshot.swarmId },
    });
    assert.ok(!openWithIdRes.isError);
    assert.equal(openWithIdRes.structuredContent?.swarm?.swarmId, dagSnapshot.swarmId);

    const uiGetRes = await client.request("tools/call", {
      name: "magpie_ui_get_swarm",
      arguments: { swarmId: dagSnapshot.swarmId },
    });
    assert.ok(!uiGetRes.isError);
    assert.equal(uiGetRes.structuredContent?.swarm?.swarmId, dagSnapshot.swarmId);
    console.log(
      `   OK -> DAG Phase 0->1 + @mention board (${boardMsgs.length} msgs) + control/UI tools verified in ${dagSec}s`,
    );

    console.log("8. Testing isolated git worktree creation & clean merge in a temp git repo...");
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
            task: "Change alpha.js so it exports `export const alpha = 42;` and call finish_task.",
          },
          {
            name: "wt-beta",
            role: "author",
            seedFiles: ["beta.js"],
            task: "Change beta.js so it exports `export const beta = 99;` and call finish_task.",
          },
        ],
      },
    });
    const wtSec = ((performance.now() - tWt) / 1000).toFixed(2);
    assert.ok(!wtRes.isError, wtRes.content?.[0]?.text);
    const wtSnap = wtRes.structuredContent?.swarm;
    assert.ok(wtSnap?.swarmId, "Worktree swarm missing swarmId");
    assert.equal(wtSnap.status, "completed", `Worktree swarm status=${wtSnap.status}`);
    for (const w of wtSnap.workers) {
      assert.equal(w.status, "done", `Worker ${w.name} failed: ${w.error}`);
      assert.equal(w.isolatedWorktree, true, `Worker ${w.name} did not run in isolatedWorktree`);
      assert.ok(
        w.worktreePath && path.resolve(w.worktreePath) !== path.resolve(tmpGitDir),
        "Expected distinct worktreePath",
      );
    }

    const mergeRes = await client.request("tools/call", {
      name: "magpie_swarm_control",
      arguments: { action: "merge", swarmId: wtSnap.swarmId },
    });
    assert.ok(!mergeRes.isError, mergeRes.content?.[0]?.text);
    assert.equal(
      mergeRes.structuredContent?.mergeResult?.ok,
      true,
      JSON.stringify(mergeRes.structuredContent?.mergeResult),
    );
    assert.equal((mergeRes.structuredContent?.mergeResult?.conflicts || []).length, 0);

    const mergedAlpha = await fsp.readFile(path.join(tmpGitDir, "alpha.js"), "utf8");
    const mergedBeta = await fsp.readFile(path.join(tmpGitDir, "beta.js"), "utf8");
    assert.ok(mergedAlpha.includes("42"), `alpha.js not merged:\n${mergedAlpha}`);
    assert.ok(mergedBeta.includes("99"), `beta.js not merged:\n${mergedBeta}`);
    console.log(`   OK -> 2 isolated git worktrees edited & cleanly merged in ${wtSec}s`);

    console.log(`\nALL 8 v${EXPECTED_VERSION} SUBAGENT PARITY, NATIVE PROTOCOLS, SWARM, UI & WORKTREE TESTS PASSED!`);
  } finally {
    client.close();
    await fsp.rm(tmpDataDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(tmpParityDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(tmpVisionDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(tmpDagDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(tmpGitDir, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error("SELF-TEST FAILED:", err);
  process.exit(1);
});

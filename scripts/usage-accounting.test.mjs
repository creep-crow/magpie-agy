import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadSavedAgent, runMagpieAgentTask } from "./agent-loop.mjs";
import { runCostQualityEvaluation } from "./cost-quality-eval.mjs";
import { enforcePersistedHistoryBudget, serializedPrettyJsonBytes } from "./history-budget.mjs";
import { streamChatCompletion } from "./http-transport.mjs";
import { askMagpieModel, estimateUsageCostUsd, invokeMagpieRaw } from "./magpie-client.mjs";
import { MagpieMcpServer } from "./mcp-server.mjs";
import { invokeAnthropicMessagesEndpoint } from "./native-protocols.mjs";
import { startMagpieSwarm } from "./swarm-engine.mjs";
import {
  createUsageAccumulator,
  extractNormalizedUsage,
  mergeStreamUsage,
  normalizeChatUsage
} from "./usage-accounting.mjs";

function readJsonBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    });
  });
}

test("usage-accounting normalizes non-standard proxy usage keys and never fabricates missing usage", () => {
  assert.equal(extractNormalizedUsage(null), null);
  assert.equal(extractNormalizedUsage(undefined), null);
  assert.equal(extractNormalizedUsage({}), null);
  assert.equal(normalizeChatUsage({}), null);

  const geminiStyle = normalizeChatUsage({
    promptTokenCount: 1000,
    candidatesTokenCount: 250,
    cachedContentTokenCount: 600,
    thoughtsTokenCount: 80
  });
  assert.equal(geminiStyle.prompt_tokens, 1000);
  assert.equal(geminiStyle.completion_tokens, 250);
  assert.equal(geminiStyle.total_tokens, 1250);
  assert.equal(geminiStyle.prompt_tokens_details.cached_tokens, 600);
  assert.equal(geminiStyle.completion_tokens_details.reasoning_tokens, 80);

  const acc = createUsageAccumulator();
  acc.recordCall({ usage: null, estimatedCostUsd: null });
  acc.recordCall({ usage: geminiStyle, estimatedCostUsd: 0.0042 });
  const summary = acc.getSummary();
  assert.equal(summary.missingUsageCalls, 1);
  assert.equal(summary.reportedUsageCalls, 1);
  assert.equal(summary.promptTokens, 1000);
  assert.equal(summary.completionTokens, 250);
  assert.equal(summary.cachedTokens, 600);
  assert.equal(summary.reasoningTokens, 80);
  assert.equal(summary.estimatedCostUsd, 0.0042);
});

test("mergeStreamUsage preserves positive message_start fields when message_delta emits zeros", () => {
  const start = {
    input_tokens: 512,
    cache_read_input_tokens: 2048,
    cache_creation_input_tokens: 128,
    output_tokens: 1
  };
  const delta = {
    input_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
    output_tokens: 95,
    output_tokens_details: { thinking_tokens: 32 }
  };
  const merged = mergeStreamUsage(start, delta);
  assert.equal(merged.input_tokens, 512);
  assert.equal(merged.cache_read_input_tokens, 2048);
  assert.equal(merged.cache_creation_input_tokens, 128);
  assert.equal(merged.output_tokens, 95);
  assert.equal(merged.output_tokens_details.thinking_tokens, 32);
});

test("invokeAnthropicMessagesEndpoint preserves message_start input_tokens and cache counts on zeroed message_delta", async () => {
  const server = http.createServer((req, res) => {
    if (req.url === "/v1/messages") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(
        `event: message_start\ndata: ${JSON.stringify({
          type: "message_start",
          message: {
            id: "msg_1",
            model: "cpa/claude-opus-5-5",
            usage: {
              input_tokens: 320,
              cache_read_input_tokens: 1800,
              cache_creation_input_tokens: 240,
              output_tokens: 2
            }
          }
        })}\n\n`
      );
      res.write(
        `event: content_block_start\ndata: ${JSON.stringify({
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" }
        })}\n\n`
      );
      res.write(
        `event: content_block_delta\ndata: ${JSON.stringify({
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "Hello from Claude" }
        })}\n\n`
      );
      res.write(
        `event: message_delta\ndata: ${JSON.stringify({
          type: "message_delta",
          delta: { stop_reason: "end_turn" },
          usage: {
            input_tokens: 0,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
            output_tokens: 77,
            output_tokens_details: { thinking_tokens: 19 }
          }
        })}\n\n`
      );
      res.write(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const res = await invokeAnthropicMessagesEndpoint({
      cfg: { baseUrl, apiKey: "test-key", timeoutMs: 5000, stream: true },
      modelId: "cpa/claude-opus-5-5",
      modelMeta: null,
      messages: [{ role: "user", content: "hi" }]
    });

    assert.equal(res.content, "Hello from Claude");
    assert.equal(res.usage.input_tokens, 320);
    assert.equal(res.usage.cache_read_input_tokens, 1800);
    assert.equal(res.usage.cache_creation_input_tokens, 240);
    assert.equal(res.usage.prompt_tokens, 2360);
    assert.equal(res.usage.completion_tokens, 77);
    assert.equal(res.usage.prompt_tokens_details.cached_tokens, 1800);
    assert.equal(res.usage.prompt_tokens_details.cache_write_tokens, 240);
    assert.equal(res.usage.completion_tokens_details.reasoning_tokens, 19);
  } finally {
    server.close();
    server.closeAllConnections?.();
  }
});

test("streamChatCompletion retries without stream_options on HTTP 400 and normalizes proxy usage", async () => {
  const seenBodies = [];
  const server = http.createServer(async (req, res) => {
    const body = await readJsonBody(req);
    seenBodies.push(body);

    if (body.stream_options) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Unknown field: stream_options" } }));
      return;
    }

    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(
      `data: ${JSON.stringify({
        model: "proxy/model-x",
        choices: [{ delta: { content: "Recovered!" }, finish_reason: "stop" }],
        usage: {
          input_tokens: 450,
          output_tokens: 65,
          prompt_cache_hit_tokens: 150,
          reasoning_tokens: 20
        }
      })}\n\n`
    );
    res.end("data: [DONE]\n\n");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    const res = await streamChatCompletion(`http://127.0.0.1:${port}/v1/chat/completions`, {
      body: { model: "proxy/model-x", messages: [{ role: "user", content: "ping" }] },
      timeoutMs: 5000
    });

    assert.equal(seenBodies.length, 2);
    assert.deepEqual(seenBodies[0].stream_options, { include_usage: true });
    assert.equal("stream_options" in seenBodies[1], false);

    assert.equal(res.content, "Recovered!");
    assert.equal(res.usage.prompt_tokens, 450);
    assert.equal(res.usage.completion_tokens, 65);
    assert.equal(res.usage.total_tokens, 515);
    assert.equal(res.usage.prompt_tokens_details.cached_tokens, 150);
    assert.equal(res.usage.completion_tokens_details.reasoning_tokens, 20);
  } finally {
    server.close();
    server.closeAllConnections?.();
  }
});

test("estimateUsageCostUsd applies service_tier pricing multipliers and invokeMagpieRaw preserves failover spend", async () => {
  const pricing = {
    prompt: 0.00001,
    completion: 0.00002,
    input_cache_read: 0.000002
  };
  const usage = {
    prompt_tokens: 1000,
    completion_tokens: 500,
    prompt_tokens_details: { cached_tokens: 500, cache_write_tokens: 0 }
  };
  // Base cost: 500 * 0.00001 + 500 * 0.000002 + 500 * 0.00002 = 0.005 + 0.001 + 0.010 = 0.016
  assert.equal(estimateUsageCostUsd(usage, pricing), 0.016);
  // Default priority tier (2x)
  assert.equal(estimateUsageCostUsd(usage, pricing, { serviceTier: "priority" }), 0.032);
  // Explicit modelMeta.service_tiers multiplier (1.5x)
  assert.equal(
    estimateUsageCostUsd(usage, pricing, {
      serviceTier: "priority",
      modelMeta: { service_tiers: [{ id: "priority", multiplier: 1.5 }] }
    }),
    0.024
  );

  const server = http.createServer(async (req, res) => {
    const body = await readJsonBody(req);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    if (body.model === "codex/gpt-6.2-sol") {
      res.write(
        `event: response.in_progress\ndata: ${JSON.stringify({
          type: "response.in_progress",
          response: {
            model: "codex/gpt-6.2-sol",
            usage: { input_tokens: 1000, output_tokens: 50 }
          }
        })}\n\n`
      );
      res.write(
        `event: response.failed\ndata: ${JSON.stringify({
          type: "response.failed",
          response: {
            error: { type: "rate_limit_error", message: "Rate limited" }
          }
        })}\n\n`
      );
      res.end();
      return;
    }

    res.write(
      `event: response.completed\ndata: ${JSON.stringify({
        type: "response.completed",
        response: {
          model: body.model,
          status: "completed",
          output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "OK" }] }],
          usage: {
            input_tokens: 1000,
            output_tokens: 500,
            input_tokens_details: { cached_tokens: 500 },
            output_tokens_details: { reasoning_tokens: 100 }
          }
        }
      })}\n\n`
    );
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const allowedModels = [
      {
        id: "codex/gpt-6.2-sol",
        owned_by: "codex",
        native_endpoints: ["/v1/responses"],
        service_tiers: [{ id: "priority", multiplier: 2 }],
        pricing
      },
      {
        id: "auto/gpt-6.2-sol",
        owned_by: "auto",
        native_endpoints: ["/v1/responses"],
        service_tiers: [{ id: "priority", multiplier: 2 }],
        pricing
      }
    ];
    const res = await invokeMagpieRaw({
      config: { baseUrl, apiKey: "test-key", timeoutMs: 5000, stream: true, tosBlockedProviders: ["agy"] },
      allowedModels,
      modelId: "codex/gpt-6.2-sol",
      modelMeta: allowedModels[0],
      messages: [{ role: "user", content: "hello" }],
      serviceTier: "priority",
      endpoint: "responses"
    });

    assert.equal(res.model, "auto/gpt-6.2-sol");
    assert.equal(res.appliedServiceTier, "priority");
    assert.equal(res.estimatedCostUsd, 0.032);
    assert.equal(res.failedAttemptUsage.attempts, 1);
    assert.equal(res.failedAttemptUsage.promptTokens, 1000);
    assert.equal(res.failedAttemptUsage.completionTokens, 50);
    // Primary failed attempt cost: (1000 * 0.00001 + 50 * 0.00002) * 2 = 0.011 * 2 = 0.022
    assert.equal(res.failedAttemptUsage.estimatedCostUsd, 0.022);
  } finally {
    server.close();
    server.closeAllConnections?.();
  }
});

test("magpie_agent_task structuredContent, persisted JSON files, and swarm snapshots expose full usage and cost", async () => {
  const models = [
    {
      id: "codex/gpt-6.2-sol",
      owned_by: "codex",
      tool_call: true,
      native_endpoints: ["/v1/responses"],
      service_tiers: [{ id: "priority", multiplier: 2 }],
      pricing: { prompt: 0.00001, completion: 0.00002, input_cache_read: 0.000002 }
    }
  ];

  let turnCounter = 0;
  const server = http.createServer(async (req, res) => {
    if (req.url === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: models }));
      return;
    }

    await readJsonBody(req);
    turnCounter++;
    res.writeHead(200, { "Content-Type": "text/event-stream" });

    // Every 2nd call omits usage to test missingUsageCalls
    const usage =
      turnCounter === 2
        ? undefined
        : {
            input_tokens: 1000,
            output_tokens: 200,
            input_tokens_details: { cached_tokens: 400 },
            output_tokens_details: { reasoning_tokens: 50 }
          };

    res.write(
      `event: response.completed\ndata: ${JSON.stringify({
        type: "response.completed",
        response: {
          model: "codex/gpt-6.2-sol",
          status: "completed",
          output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Done." }] }],
          ...(usage ? { usage } : {})
        }
      })}\n\n`
    );
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-usage-mcp-"));
  const dataDir = path.join(tempRoot, "data");
  const prevEnv = {
    MAGPIE_BASE_URL: process.env.MAGPIE_BASE_URL,
    MAGPIE_API_KEY: process.env.MAGPIE_API_KEY,
    PLUGIN_DATA: process.env.PLUGIN_DATA,
    MAGPIE_BRIDGE_DATA_DIR: process.env.MAGPIE_BRIDGE_DATA_DIR
  };

  process.env.MAGPIE_BASE_URL = baseUrl;
  process.env.MAGPIE_API_KEY = "test-key";
  process.env.PLUGIN_DATA = dataDir;
  process.env.MAGPIE_BRIDGE_DATA_DIR = dataDir;

  try {
    // 1. MCP magpie_agent_task structuredContent + persisted agents/*.json
    const mcp = new MagpieMcpServer();
    const mcpRes = await mcp.handleToolCall("magpie_agent_task", {
      task: "Quick read-only check",
      model: "codex/gpt-6.2-sol",
      workspaceRoot: tempRoot,
      serviceTier: "priority",
      inheritWorkspaceRules: false
    });

    const sc = mcpRes.structuredContent;
    assert.ok(sc.agentId);
    assert.equal(sc.totalPromptTokens, 1000);
    assert.equal(sc.totalCompletionTokens, 200);
    assert.equal(sc.usage.cachedTokens, 400);
    assert.equal(sc.usage.reasoningTokens, 50);
    assert.equal(sc.usage.missingUsageCalls, 0);
    // (600 * 0.00001 + 400 * 0.000002 + 200 * 0.00002) * 2 = (0.006 + 0.0008 + 0.004) * 2 = 0.0216
    assert.equal(sc.estimatedCostUsd, 0.0216);

    const savedAgent = JSON.parse(
      await fsp.readFile(path.join(dataDir, "agents", `${sc.agentId}.json`), "utf8")
    );
    assert.equal(savedAgent.usage.cachedTokens, 400);
    assert.equal(savedAgent.estimatedCostUsd, 0.0216);

    // 2. Session persistence (turnCounter === 2 omits usage -> missingUsageCalls: 1)
    await askMagpieModel(
      {
        prompt: "Session turn without usage",
        model: "codex/gpt-6.2-sol",
        sessionId: "sess-missing-usage"
      },
      process.env
    );
    const savedSession = JSON.parse(
      await fsp.readFile(path.join(dataDir, "sessions", "sess-missing-usage.json"), "utf8")
    );
    assert.equal(savedSession.usage.missingUsageCalls, 1);
    assert.equal(savedSession.usage.reportedUsageCalls, 0);
    assert.equal(savedSession.estimatedCostUsd, null);

    // 3. Swarm snapshot & persisted swarms/*.json (turnCounter === 3 has full usage)
    const { swarmId, snapshot } = await startMagpieSwarm(
      {
        title: "Usage Swarm",
        workspaceRoot: tempRoot,
        inheritWorkspaceRules: false,
        background: false,
        workers: [
          {
            name: "researcher",
            role: "researcher",
            model: "codex/gpt-6.2-sol",
            serviceTier: "priority",
            task: "Inspect"
          }
        ]
      },
      process.env
    );
    assert.equal(snapshot.workers[0].tokens.prompt, 1000);
    assert.equal(snapshot.workers[0].tokens.completion, 200);
    assert.equal(snapshot.workers[0].tokens.cached, 400);
    assert.equal(snapshot.workers[0].tokens.reasoning, 50);
    assert.equal(snapshot.workers[0].tokens.estimatedCostUsd, 0.0216);
    assert.equal(snapshot.usage.cachedTokens, 400);
    assert.equal(snapshot.estimatedCostUsd, 0.0216);

    const savedSwarm = JSON.parse(
      await fsp.readFile(path.join(dataDir, "swarms", `${swarmId}.json`), "utf8")
    );
    assert.equal(savedSwarm.usage.reasoningTokens, 50);
    assert.equal(savedSwarm.estimatedCostUsd, 0.0216);
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    server.close();
    server.closeAllConnections?.();
    await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("cost-quality evaluation harness runs offline deterministically and reports cost per completed task", async () => {
  const prevPluginData = process.env.PLUGIN_DATA;
  const mockPluginDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-preset-plugin-"));
  process.env.PLUGIN_DATA = mockPluginDir;

  try {
    const report = await runCostQualityEvaluation({ live: false });
    assert.equal(report.mode, "offline");
    assert.equal(report.totalTasks, 4);
    assert.equal(report.passedTasks, 4);
    assert.equal(report.passRate, 1);
    assert.ok(report.totalEstimatedCostUsd > 0);
    assert.ok(report.costPerCompletedTaskUsd > 0);
    assert.ok(report.overallCacheHitRate > 0);
    assert.equal(report.totalUsage.missingUsageCalls, 1);
    assert.equal(report.totalUsage.failedAttemptUsage.attempts, 1);

    const serialized = JSON.stringify(report);
    assert.equal(serialized.includes("eval-mock-key"), false, "Eval report must never leak API keys");

    assert.equal(process.env.PLUGIN_DATA, mockPluginDir, "Offline eval must not mutate process.env.PLUGIN_DATA");
    const mockEntries = await fsp.readdir(mockPluginDir);
    assert.deepEqual(mockEntries, [], "Offline eval must not write into pre-existing PLUGIN_DATA directory");
  } finally {
    if (prevPluginData === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = prevPluginData;
    await fsp.rm(mockPluginDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("concurrent askMagpieModel requests on the same sessionId accumulate usage and messages atomically without overwriting", async () => {
  let activeRequests = 0;
  let releaseBoth;
  const bothArrived = new Promise((resolve) => {
    releaseBoth = resolve;
  });

  const server = http.createServer(async (req, res) => {
    if (req.url === "/v1/models" && req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            {
              id: "codex/gpt-6.2-sol",
              owned_by: "codex",
              native_endpoints: ["/v1/responses"],
              service_tiers: [{ id: "priority", multiplier: 2 }],
              pricing: {
                prompt: 0.00001,
                completion: 0.00002,
                input_cache_read: 0.000002
              }
            }
          ]
        })
      );
      return;
    }

    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const inputText = JSON.stringify(body.input || body.messages || "");
    const isReqA = inputText.includes("concurrent-prompt-A");

    activeRequests += 1;
    if (activeRequests >= 2) {
      releaseBoth();
    }
    await bothArrived;

    const usage = isReqA
      ? {
          input_tokens: 1000,
          output_tokens: 200,
          total_tokens: 1200,
          input_tokens_details: { cached_tokens: 400 },
          output_tokens_details: { reasoning_tokens: 50 }
        }
      : {
          input_tokens: 500,
          output_tokens: 100,
          total_tokens: 600,
          input_tokens_details: { cached_tokens: 100 },
          output_tokens_details: { reasoning_tokens: 20 }
        };

    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(
      `event: response.completed\ndata: ${JSON.stringify({
        type: "response.completed",
        response: {
          model: "codex/gpt-6.2-sol",
          status: "completed",
          output: [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: isReqA ? "reply-A" : "reply-B" }]
            }
          ],
          usage
        }
      })}\n\n`
    );
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-concurrent-sess-"));
  const dataDir = path.join(tempRoot, "data");
  const testEnv = {
    ...process.env,
    MAGPIE_BASE_URL: baseUrl,
    MAGPIE_API_KEY: "test-key",
    PLUGIN_DATA: dataDir,
    MAGPIE_BRIDGE_DATA_DIR: dataDir
  };

  try {
    await Promise.all([
      askMagpieModel(
        {
          prompt: "concurrent-prompt-A",
          model: "codex/gpt-6.2-sol",
          endpoint: "responses",
          serviceTier: "priority",
          sessionId: "sess-concurrent"
        },
        testEnv
      ),
      askMagpieModel(
        {
          prompt: "concurrent-prompt-B",
          model: "codex/gpt-6.2-sol",
          endpoint: "responses",
          serviceTier: "priority",
          sessionId: "sess-concurrent"
        },
        testEnv
      )
    ]);

    const saved = JSON.parse(
      await fsp.readFile(path.join(dataDir, "sessions", "sess-concurrent.json"), "utf8")
    );
    assert.equal(saved.messages.length, 4);
    const contents = saved.messages.map((m) => m.content);
    assert.ok(contents.includes("concurrent-prompt-A"));
    assert.ok(contents.includes("reply-A"));
    assert.ok(contents.includes("concurrent-prompt-B"));
    assert.ok(contents.includes("reply-B"));

    assert.equal(saved.usage.promptTokens, 1500);
    assert.equal(saved.usage.completionTokens, 300);
    assert.equal(saved.usage.totalTokens, 1800);
    assert.equal(saved.usage.cachedTokens, 500);
    assert.equal(saved.usage.reasoningTokens, 70);
    assert.equal(saved.usage.reportedUsageCalls, 2);
    assert.equal(saved.usage.missingUsageCalls, 0);
    // Req A: (600*0.00001 + 400*0.000002 + 200*0.00002)*2 = 0.0216
    // Req B: (400*0.00001 + 100*0.000002 + 100*0.00002)*2 = 0.0124
    // Total: 0.034
    assert.equal(saved.usage.estimatedCostUsd, 0.034);
    assert.equal(saved.estimatedCostUsd, 0.034);
  } finally {
    server.close();
    server.closeAllConnections?.();
    await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("enforcePersistedHistoryBudget preserves cumulative usage losslessly under tight budgets and fails closed rather than dropping non-zero usage", () => {
  // 1. Tight budget where full usage with all-zero defaults exceeds 1024B, but lossless compaction fits
  const originalUsage = createUsageAccumulator({
    promptTokens: 1500,
    completionTokens: 300,
    totalTokens: 1800,
    cachedTokens: 500,
    cacheWriteTokens: 0,
    reasoningTokens: 70,
    estimatedCostUsd: 0.034,
    reportedUsageCalls: 2,
    missingUsageCalls: 0
  }).getSummary();

  const tightPayload = {
    agentId: "agent_usage_tight",
    model: "openai/gpt-test",
    provider: "openai",
    endpoint: "chat",
    workspaceRoot: "/tmp/ws",
    allowWrite: false,
    allowShell: false,
    inheritWorkspaceRules: true,
    createdAt: "2026-12-21T00:00:00.000Z",
    updatedAt: "2026-12-21T00:00:00.000Z",
    turnsExecuted: 2,
    totalStepsExecuted: 2,
    filesRead: [],
    filesModified: [],
    activatedGlobRules: [],
    injectedSeedFiles: {},
    protocolsUsed: ["chat"],
    usage: { ...originalUsage, failedAttemptUsage: { ...originalUsage.failedAttemptUsage } },
    estimatedCostUsd: originalUsage.estimatedCostUsd,
    lastSummary: "摘".repeat(600),
    messages: [
      { role: "user", content: "old turn " + "A".repeat(400) },
      { role: "assistant", content: "old reply " + "B".repeat(400) },
      { role: "user", content: "latest" }
    ]
  };

  const res = enforcePersistedHistoryBudget(tightPayload, 1024);
  assert.ok(res.totalBytes <= 1024, `Expected totalBytes <= 1024, got ${res.totalBytes}`);
  assert.equal(serializedPrettyJsonBytes(tightPayload), res.totalBytes);
  // Re-hydrating compacted usage must be 100% lossless
  const rehydrated = createUsageAccumulator(tightPayload.usage).getSummary();
  assert.deepEqual(rehydrated, originalUsage);

  // 2. Impossibly tight budget where required fields + non-zero usage exceed maxBytes must fail closed
  const richUsage = createUsageAccumulator({
    promptTokens: 1500,
    completionTokens: 300,
    totalTokens: 1800,
    cachedTokens: 500,
    cacheWriteTokens: 100,
    reasoningTokens: 70,
    estimatedCostUsd: 0.034,
    reportedUsageCalls: 2,
    missingUsageCalls: 1,
    failedAttemptUsage: {
      attempts: 1,
      promptTokens: 200,
      completionTokens: 40,
      totalTokens: 240,
      cachedTokens: 50,
      cacheWriteTokens: 10,
      reasoningTokens: 5,
      estimatedCostUsd: 0.005,
      missingUsageCalls: 1
    }
  }).getSummary();

  const impossiblePayload = {
    agentId: "agent_usage_impossible",
    model: "openai/gpt-test",
    provider: "openai",
    endpoint: "chat",
    workspaceRoot: "/" + "segment/".repeat(60),
    usage: richUsage,
    estimatedCostUsd: richUsage.estimatedCostUsd,
    messages: [{ role: "user", content: "hi" }]
  };

  assert.throws(
    () => enforcePersistedHistoryBudget(impossiblePayload, 700),
    (err) => err instanceof RangeError && err.code === "ERR_HISTORY_BUDGET_EXCEEDED"
  );
});

test("concurrent askMagpieModel appends with tight maxSessionHistoryBytes trim history without losing cumulative usage or exceeding budget", async () => {
  let activeRequests = 0;
  let releaseAll;
  const allArrived = new Promise((resolve) => {
    releaseAll = resolve;
  });

  const server = http.createServer(async (req, res) => {
    if (req.url === "/v1/models" && req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            {
              id: "codex/gpt-6.2-sol",
              owned_by: "codex",
              native_endpoints: ["/v1/responses"],
              service_tiers: [{ id: "priority", multiplier: 2 }],
              pricing: {
                prompt: 0.00001,
                completion: 0.00002,
                input_cache_read: 0.000002
              }
            }
          ]
        })
      );
      return;
    }

    const body = await readJsonBody(req);
    const inputText = JSON.stringify(body.input || body.messages || "");
    const match = inputText.match(/trim-req-(\d+)/);
    const reqNum = match ? Number(match[1]) : 99;

    if (reqNum <= 3) {
      activeRequests += 1;
      if (activeRequests >= 3) {
        releaseAll();
      }
      await allArrived;
    }

    const usage = {
      input_tokens: 1000,
      output_tokens: 200,
      total_tokens: 1200,
      input_tokens_details: { cached_tokens: 400 },
      output_tokens_details: { reasoning_tokens: 50 }
    };

    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(
      `event: response.completed\ndata: ${JSON.stringify({
        type: "response.completed",
        response: {
          model: "codex/gpt-6.2-sol",
          status: "completed",
          output: [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: `reply-${reqNum}: ` + "汉".repeat(180) }]
            }
          ],
          usage
        }
      })}\n\n`
    );
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-concurrent-trim-usage-"));
  const dataDir = path.join(tempRoot, "data");
  const testEnv = {
    ...process.env,
    MAGPIE_BASE_URL: baseUrl,
    MAGPIE_API_KEY: "test-key",
    PLUGIN_DATA: dataDir,
    MAGPIE_BRIDGE_DATA_DIR: dataDir
  };
  const budget = 2048;

  try {
    // Fire 3 concurrent turns whose combined payloads far exceed the 2048-byte budget
    await Promise.all(
      [1, 2, 3].map((idx) =>
        askMagpieModel(
          {
            prompt: `trim-req-${idx}: ` + "问".repeat(180),
            model: "codex/gpt-6.2-sol",
            endpoint: "responses",
            serviceTier: "priority",
            sessionId: "sess-trim-usage",
            maxSessionHistoryBytes: budget
          },
          testEnv
        )
      )
    );

    const primaryPath = path.join(dataDir, "sessions", "sess-trim-usage.json");
    const backupPath = `${primaryPath}.bak`;
    const [primaryStat, backupStat] = await Promise.all([fsp.stat(primaryPath), fsp.stat(backupPath)]);
    assert.ok(primaryStat.size <= budget, `Expected primary <= ${budget} bytes, got ${primaryStat.size}`);
    assert.ok(backupStat.size <= budget, `Expected backup <= ${budget} bytes, got ${backupStat.size}`);

    const savedAfter3 = JSON.parse(await fsp.readFile(primaryPath, "utf8"));
    assert.ok(savedAfter3.messages.length < 6, "Older messages must be trimmed to respect byte budget");
    assert.ok(
      !savedAfter3.messages.some((m) => String(m.content).includes("\uFFFD")),
      "Trimmed UTF-8 messages must not contain replacement chars"
    );

    // Cumulative usage across all 3 turns must be 100% preserved despite message trimming
    const usageAfter3 = createUsageAccumulator(savedAfter3.usage).getSummary();
    assert.equal(usageAfter3.promptTokens, 3000);
    assert.equal(usageAfter3.completionTokens, 600);
    assert.equal(usageAfter3.totalTokens, 3600);
    assert.equal(usageAfter3.cachedTokens, 1200);
    assert.equal(usageAfter3.reasoningTokens, 150);
    assert.equal(usageAfter3.reportedUsageCalls, 3);
    // Each call: (600*0.00001 + 400*0.000002 + 200*0.00002)*2 = 0.0216 -> 3 * 0.0216 = 0.0648
    assert.equal(usageAfter3.estimatedCostUsd, 0.0648);
    assert.equal(savedAfter3.estimatedCostUsd, 0.0648);

    // A 4th sequential turn continues accumulating on top of the preserved usage while staying <= budget
    await askMagpieModel(
      {
        prompt: "trim-req-4: " + "问".repeat(180),
        model: "codex/gpt-6.2-sol",
        endpoint: "responses",
        serviceTier: "priority",
        sessionId: "sess-trim-usage",
        maxSessionHistoryBytes: budget
      },
      testEnv
    );

    const statAfter4 = await fsp.stat(primaryPath);
    assert.ok(statAfter4.size <= budget, `Expected primary <= ${budget} bytes after 4th turn, got ${statAfter4.size}`);
    const savedAfter4 = JSON.parse(await fsp.readFile(primaryPath, "utf8"));
    const usageAfter4 = createUsageAccumulator(savedAfter4.usage).getSummary();
    assert.equal(usageAfter4.promptTokens, 4000);
    assert.equal(usageAfter4.completionTokens, 800);
    assert.equal(usageAfter4.totalTokens, 4800);
    assert.equal(usageAfter4.cachedTokens, 1600);
    assert.equal(usageAfter4.reasoningTokens, 200);
    assert.equal(usageAfter4.reportedUsageCalls, 4);
    assert.equal(usageAfter4.estimatedCostUsd, 0.0864);
    assert.equal(savedAfter4.estimatedCostUsd, 0.0864);
  } finally {
    server.close();
    server.closeAllConnections?.();
    await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("resumed runMagpieAgentTask preserves seed deduplication, enforces maxHistoryBytes, and retains cumulative usage across trimmed turns", async () => {
  const capturedRequests = [];
  const server = http.createServer(async (req, res) => {
    if (req.url === "/v1/models" && req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            {
              id: "openai/gpt-test",
              owned_by: "openai",
              tool_call: true,
              pricing: {
                prompt: 0.00001,
                completion: 0.00002
              }
            }
          ]
        })
      );
      return;
    }

    const body = await readJsonBody(req);
    capturedRequests.push(body);
    const turnNum = capturedRequests.length;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: `cmpl_agent_trim_${turnNum}`,
        model: "openai/gpt-test",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: `Agent reply ${turnNum}: ` + "答".repeat(350) },
            finish_reason: "stop"
          }
        ],
        usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 }
      })
    );
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-agent-trim-usage-"));
  const dataDir = path.join(tempRoot, "data");
  const wsDir = path.join(tempRoot, "ws");
  await fsp.mkdir(wsDir, { recursive: true });
  await fsp.writeFile(path.join(wsDir, "seed.txt"), "UNIQUE_SEED_CONTENT_TOKEN\n", "utf8");

  const testEnv = {
    ...process.env,
    PLUGIN_DATA: dataDir,
    MAGPIE_BRIDGE_DATA_DIR: dataDir
  };
  const agentBudget = 2048;

  try {
    const turn1 = await runMagpieAgentTask(
      {
        model: "openai/gpt-test",
        endpoint: "chat",
        workspaceRoot: wsDir,
        task: "Turn 1 " + "问".repeat(300),
        seedFiles: ["seed.txt", "./seed.txt"],
        maxHistoryBytes: agentBudget,
        configOverrides: { baseUrl, apiKey: "test-key", stream: false }
      },
      testEnv
    );

    const turn2 = await runMagpieAgentTask(
      {
        resumeAgentId: turn1.agentId,
        model: "openai/gpt-test",
        endpoint: "chat",
        workspaceRoot: wsDir,
        task: "Turn 2 " + "问".repeat(300),
        seedFiles: ["seed.txt"],
        maxHistoryBytes: agentBudget,
        configOverrides: { baseUrl, apiKey: "test-key", stream: false }
      },
      testEnv
    );

    // Seed deduplication preserved: turn 2 must not re-inject unchanged seed.txt
    const turn2UserMsgs = capturedRequests[1].messages.filter((m) => m.role === "user");
    const lastUser = turn2UserMsgs.at(-1);
    assert.ok(!lastUser.content.includes("Additional Seed Files"), "Unchanged seed file must not be re-injected");

    // On-disk agent file must respect maxHistoryBytes
    const agentPath = path.join(dataDir, "agents", `${turn1.agentId}.json`);
    const agentStat = await fsp.stat(agentPath);
    assert.ok(agentStat.size <= agentBudget, `Expected agent JSON <= ${agentBudget} bytes, got ${agentStat.size}`);

    // Cumulative usage across both turns must be 100% preserved
    const saved = await loadSavedAgent(turn1.agentId, testEnv);
    const hydratedUsage = createUsageAccumulator(saved.usage).getSummary();
    assert.equal(hydratedUsage.promptTokens, 200);
    assert.equal(hydratedUsage.completionTokens, 100);
    assert.equal(hydratedUsage.totalTokens, 300);
    assert.equal(hydratedUsage.reportedUsageCalls, 2);
    // Each turn: 100*0.00001 + 50*0.00002 = 0.002 -> 2 turns = 0.004
    assert.equal(hydratedUsage.estimatedCostUsd, 0.004);
    assert.equal(turn2.usage.promptTokens, 200);
    assert.equal(turn2.usage.completionTokens, 100);
    assert.equal(turn2.estimatedCostUsd, 0.004);
  } finally {
    server.close();
    server.closeAllConnections?.();
    await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
});


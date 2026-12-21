import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runMagpieAgentTask } from "./agent-loop.mjs";
import { resolveRuntimeConfig } from "./config.mjs";
import { askMagpieModel } from "./magpie-client.mjs";
import { startMagpieSwarm } from "./swarm-engine.mjs";
import { aggregateUsageSummaries, createUsageAccumulator } from "./usage-accounting.mjs";

const MOCK_MODELS = [
  {
    id: "cpa/claude-sonnet-5-5",
    owned_by: "cpa",
    tool_call: true,
    pricing: {
      prompt: 0.000003,
      completion: 0.000015,
      input_cache_read: 0.0000003,
      input_cache_write: 0.00000375,
    },
  },
  {
    id: "openai/gpt-chat-proxy",
    owned_by: "openai",
    tool_call: true,
    pricing: {
      prompt: 0.000002,
      completion: 0.000008,
      input_cache_read: 0.0000005,
    },
  },
  {
    id: "codex/gpt-6.2-sol",
    owned_by: "codex",
    tool_call: true,
    native_endpoints: ["/v1/responses"],
    service_tiers: [{ id: "priority", multiplier: 2 }],
    pricing: {
      prompt: 0.000005,
      completion: 0.000015,
      input_cache_read: 0.00000125,
    },
  },
  {
    id: "auto/gpt-6.2-sol",
    owned_by: "auto",
    tool_call: true,
    native_endpoints: ["/v1/responses"],
    service_tiers: [{ id: "priority", multiplier: 2 }],
    pricing: {
      prompt: 0.000004,
      completion: 0.000012,
      input_cache_read: 0.000001,
    },
  },
];

function computeCacheHitRate(usage) {
  const prompt = Number(usage?.promptTokens || 0);
  const cached = Number(usage?.cachedTokens || 0);
  if (prompt <= 0) return 0;
  return Number((cached / prompt).toFixed(4));
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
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
    req.on("error", reject);
  });
}

function writeSseEvent(res, eventName, payload) {
  if (eventName) {
    res.write(`event: ${eventName}\n`);
  }
  res.write(`data: ${typeof payload === "string" ? payload : JSON.stringify(payload)}\n\n`);
}

async function startMockEvalServer() {
  let anthropicTurn = 0;
  let chatStreamOptionsRejects = 0;
  let responsesPrimaryFailures = 0;
  let swarmAuthorTurn = 0;
  let swarmVerifierTurn = 0;

  const server = http.createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: MOCK_MODELS }));
      return;
    }

    const body = await readRequestBody(req);

    // 1. Anthropic /v1/messages fixture
    if (req.method === "POST" && req.url === "/v1/messages") {
      anthropicTurn++;
      res.writeHead(200, { "Content-Type": "text/event-stream" });

      if (anthropicTurn === 1) {
        writeSseEvent(res, "message_start", {
          type: "message_start",
          message: {
            id: "msg_eval_1",
            model: "cpa/claude-sonnet-5-5",
            usage: {
              input_tokens: 400,
              cache_read_input_tokens: 1600,
              cache_creation_input_tokens: 200,
              output_tokens: 1,
            },
          },
        });
        writeSseEvent(res, "content_block_start", {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "tool_use",
            id: "toolu_eval_1",
            name: "edit_file",
            input: {},
          },
        });
        writeSseEvent(res, "content_block_delta", {
          type: "content_block_delta",
          index: 0,
          delta: {
            type: "input_json_delta",
            partial_json: JSON.stringify({
              path: "math.mjs",
              target: "return a - b;",
              replacement: "return a + b;",
            }),
          },
        });
        // Proxy emits zeroed input/cache fields in message_delta; must not overwrite message_start!
        writeSseEvent(res, "message_delta", {
          type: "message_delta",
          delta: { stop_reason: "tool_use" },
          usage: {
            input_tokens: 0,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
            output_tokens: 60,
            output_tokens_details: { thinking_tokens: 25 },
          },
        });
        writeSseEvent(res, "message_stop", { type: "message_stop" });
        res.end();
        return;
      }

      writeSseEvent(res, "message_start", {
        type: "message_start",
        message: {
          id: "msg_eval_2",
          model: "cpa/claude-sonnet-5-5",
          usage: {
            input_tokens: 150,
            cache_read_input_tokens: 2100,
            cache_creation_input_tokens: 0,
            output_tokens: 1,
          },
        },
      });
      writeSseEvent(res, "content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      });
      writeSseEvent(res, "content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "Fixed add(a, b) in math.mjs and verified tests pass." },
      });
      writeSseEvent(res, "message_delta", {
        type: "message_delta",
        delta: { stop_reason: "end_turn" },
        usage: {
          input_tokens: 0,
          cache_read_input_tokens: 0,
          output_tokens: 40,
          output_tokens_details: { thinking_tokens: 15 },
        },
      });
      writeSseEvent(res, "message_stop", { type: "message_stop" });
      res.end();
      return;
    }

    // 2. OpenAI Chat /v1/chat/completions fixture (HTTP 400 stream_options fallback + swarm workers)
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      if (body.model === "openai/gpt-chat-proxy") {
        const sysText = JSON.stringify(body.messages || []);
        const isSwarmAuthor = sysText.includes("You are worker @author");
        const isSwarmVerifier = sysText.includes("You are worker @verifier");

        if (isSwarmAuthor) {
          swarmAuthorTurn++;
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          if (swarmAuthorTurn === 1) {
            writeSseEvent(res, null, {
              model: "openai/gpt-chat-proxy",
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_author_write",
                        type: "function",
                        function: {
                          name: "write_file",
                          arguments: JSON.stringify({
                            path: "hello.txt",
                            content: "EVAL_SWARM_OK\n",
                          }),
                        },
                      },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
              usage: {
                input_tokens: 400,
                output_tokens: 50,
                cached_tokens: 200,
                reasoning_tokens: 10,
              },
            });
          } else {
            writeSseEvent(res, null, {
              model: "openai/gpt-chat-proxy",
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_author_finish",
                        type: "function",
                        function: {
                          name: "finish_task",
                          arguments: JSON.stringify({ summary: "Created hello.txt with EVAL_SWARM_OK." }),
                        },
                      },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
              usage: {
                input_tokens: 450,
                output_tokens: 30,
                cached_tokens: 350,
                reasoning_tokens: 5,
              },
            });
          }
          res.end("data: [DONE]\n\n");
          return;
        }

        if (isSwarmVerifier) {
          swarmVerifierTurn++;
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          // Deliberately omit usage to verify missingUsageCalls accounting
          writeSseEvent(res, null, {
            model: "openai/gpt-chat-proxy",
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: `call_verifier_${swarmVerifierTurn}`,
                      type: "function",
                      function: {
                        name: "finish_task",
                        arguments: JSON.stringify({ summary: "Verified hello.txt output." }),
                      },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          });
          res.end("data: [DONE]\n\n");
          return;
        }

        // Standard chat streaming fixture: reject stream_options with HTTP 400 first
        if (body.stream_options) {
          chatStreamOptionsRejects++;
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: "stream_options is not supported by this proxy" } }));
          return;
        }

        res.writeHead(200, { "Content-Type": "text/event-stream" });
        writeSseEvent(res, null, {
          model: "openai/gpt-chat-proxy",
          choices: [
            {
              index: 0,
              delta: { content: JSON.stringify({ status: "ok", answer: 42 }) },
              finish_reason: "stop",
            },
          ],
          usage: {
            input_tokens: 300,
            output_tokens: 90,
            cached_tokens: 120,
            reasoning_tokens: 30,
          },
        });
        res.end("data: [DONE]\n\n");
        return;
      }
    }

    // 3. OpenAI Responses /v1/responses fixture (priority tier + failover spend)
    if (req.method === "POST" && req.url === "/v1/responses") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (body.model === "codex/gpt-6.2-sol") {
        responsesPrimaryFailures++;
        writeSseEvent(res, "response.in_progress", {
          type: "response.in_progress",
          response: {
            id: "resp_fail_1",
            model: "codex/gpt-6.2-sol",
            usage: {
              input_tokens: 500,
              output_tokens: 20,
              input_tokens_details: { cached_tokens: 200 },
            },
          },
        });
        writeSseEvent(res, "response.failed", {
          type: "response.failed",
          response: {
            id: "resp_fail_1",
            error: { type: "rate_limit_error", message: "Upstream rate limit exceeded" },
          },
        });
        res.end();
        return;
      }

      writeSseEvent(res, "response.completed", {
        type: "response.completed",
        response: {
          id: "resp_ok_2",
          model: body.model,
          status: "completed",
          output: [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "FAILOVER_PRIORITY_OK" }],
            },
          ],
          usage: {
            input_tokens: 500,
            output_tokens: 100,
            input_tokens_details: { cached_tokens: 200 },
            output_tokens_details: { reasoning_tokens: 40 },
          },
        },
      });
      res.end();
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    getCounters: () => ({
      anthropicTurn,
      chatStreamOptionsRejects,
      responsesPrimaryFailures,
    }),
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

async function runOfflineFixtures() {
  const server = await startMockEvalServer();
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-eval-"));
  const dataDir = path.join(tempRoot, "data");
  const env = {
    ...process.env,
    MAGPIE_BASE_URL: server.baseUrl,
    MAGPIE_API_KEY: "eval-mock-key",
    PLUGIN_DATA: dataDir,
    MAGPIE_BRIDGE_DATA_DIR: dataDir,
  };

  const tasks = [];

  try {
    // Fixture 1: Anthropic streaming coding task
    {
      const ws = path.join(tempRoot, "ws-anthropic");
      await fsp.mkdir(ws, { recursive: true });
      await fsp.writeFile(path.join(ws, "math.mjs"), "export function add(a, b) {\n  return a - b;\n}\n", "utf8");
      await fsp.writeFile(
        path.join(ws, "math.test.mjs"),
        'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { add } from "./math.mjs";\ntest("add", () => { assert.equal(add(2, 3), 5); });\n',
        "utf8",
      );

      const started = Date.now();
      const res = await runMagpieAgentTask(
        {
          task: "Fix add(a, b) in math.mjs so math.test.mjs passes.",
          model: "cpa/claude-sonnet-5-5",
          endpoint: "messages",
          workspaceRoot: ws,
          allowWrite: true,
          allowShell: true,
          verifyCommand: "node --test math.test.mjs",
          inheritWorkspaceRules: false,
        },
        env,
      );
      const latencyMs = Date.now() - started;
      const updatedCode = await fsp.readFile(path.join(ws, "math.mjs"), "utf8");
      const persistedAgent = JSON.parse(
        await fsp.readFile(path.join(dataDir, "agents", `${res.agentId}.json`), "utf8"),
      );

      const qualityChecks = [
        { name: "file_fixed", passed: updatedCode.includes("return a + b;") },
        { name: "verify_command_passed", passed: res.verifyResult?.exitCode === 0 },
        { name: "prompt_tokens_exact", passed: (res.usage?.promptTokens || 0) === 4450 },
        { name: "cache_read_preserved", passed: (res.usage?.cachedTokens || 0) === 3700 },
        { name: "cache_write_preserved", passed: (res.usage?.cacheWriteTokens || 0) === 200 },
        { name: "reasoning_tokens_preserved", passed: (res.usage?.reasoningTokens || 0) === 40 },
        {
          name: "persisted_agent_usage",
          passed:
            persistedAgent.usage?.cachedTokens === 3700 &&
            typeof persistedAgent.estimatedCostUsd === "number" &&
            persistedAgent.estimatedCostUsd > 0,
        },
      ];

      tasks.push({
        id: "anthropic-coding-fix",
        name: "Anthropic streaming multi-step coding fix",
        protocol: "messages",
        passed: qualityChecks.every((c) => c.passed),
        qualityChecks,
        latencyMs,
        usage: res.usage,
        cacheHitRate: computeCacheHitRate(res.usage),
        estimatedCostUsd: res.estimatedCostUsd,
      });
    }

    // Fixture 2: Chat streaming HTTP 400 stream_options fallback & proxy normalization
    {
      const started = Date.now();
      const res = await askMagpieModel(
        {
          prompt: "Return JSON status ok.",
          model: "openai/gpt-chat-proxy",
          endpoint: "chat",
          sessionId: "eval-chat-session",
        },
        env,
      );
      const latencyMs = Date.now() - started;
      const acc = createUsageAccumulator();
      acc.recordCall(res);
      const usage = acc.getSummary();
      const persistedSession = JSON.parse(
        await fsp.readFile(path.join(dataDir, "sessions", "eval-chat-session.json"), "utf8"),
      );

      let parsedJson = null;
      try {
        parsedJson = JSON.parse(res.content);
      } catch {
        parsedJson = null;
      }

      const qualityChecks = [
        { name: "valid_json_answer", passed: parsedJson?.status === "ok" && parsedJson?.answer === 42 },
        { name: "stream_options_400_fallback", passed: server.getCounters().chatStreamOptionsRejects === 1 },
        { name: "normalized_cache_tokens", passed: usage.cachedTokens === 120 },
        { name: "normalized_reasoning_tokens", passed: usage.reasoningTokens === 30 },
        {
          name: "persisted_session_usage",
          passed:
            persistedSession.usage?.promptTokens === 300 &&
            typeof persistedSession.estimatedCostUsd === "number" &&
            persistedSession.estimatedCostUsd > 0,
        },
      ];

      tasks.push({
        id: "chat-stream-options-fallback",
        name: "Chat SSE HTTP 400 stream_options fallback & proxy usage normalization",
        protocol: "chat",
        passed: qualityChecks.every((c) => c.passed),
        qualityChecks,
        latencyMs,
        usage,
        cacheHitRate: computeCacheHitRate(usage),
        estimatedCostUsd: usage.estimatedCostUsd,
      });
    }

    // Fixture 3: Responses priority tier multiplier + sibling failover spend
    {
      const started = Date.now();
      const res = await askMagpieModel(
        {
          prompt: "Run failover check.",
          model: "codex/gpt-6.2-sol",
          endpoint: "responses",
          serviceTier: "priority",
        },
        env,
      );
      const latencyMs = Date.now() - started;
      const acc = createUsageAccumulator();
      acc.recordCall(res);
      const usage = acc.getSummary();

      const qualityChecks = [
        { name: "failover_output_valid", passed: res.content.includes("FAILOVER_PRIORITY_OK") },
        { name: "priority_tier_applied", passed: res.appliedServiceTier === "priority" },
        { name: "failover_attempts_recorded", passed: usage.failedAttemptUsage.attempts === 1 },
        { name: "failover_tokens_recorded", passed: usage.failedAttemptUsage.promptTokens === 500 },
        {
          name: "priority_multiplier_applied",
          passed:
            typeof res.estimatedCostUsd === "number" &&
            res.estimatedCostUsd > 0 &&
            typeof usage.failedAttemptUsage.estimatedCostUsd === "number" &&
            usage.failedAttemptUsage.estimatedCostUsd > 0 &&
            usage.estimatedCostUsd > res.estimatedCostUsd,
        },
      ];

      tasks.push({
        id: "responses-priority-failover",
        name: "Responses priority service_tier multiplier & failover spend",
        protocol: "responses",
        passed: qualityChecks.every((c) => c.passed),
        qualityChecks,
        latencyMs,
        usage,
        cacheHitRate: computeCacheHitRate(usage),
        estimatedCostUsd: usage.estimatedCostUsd,
      });
    }

    // Fixture 4: Multi-worker DAG Swarm with missing-usage accounting
    {
      const ws = path.join(tempRoot, "ws-swarm");
      await fsp.mkdir(ws, { recursive: true });
      const started = Date.now();
      const { swarmId, snapshot } = await startMagpieSwarm(
        {
          title: "Eval Swarm",
          workspaceRoot: ws,
          allowWrite: true,
          allowShell: false,
          inheritWorkspaceRules: false,
          background: false,
          workers: [
            {
              name: "author",
              role: "author",
              model: "openai/gpt-chat-proxy",
              endpoint: "chat",
              allowWrite: true,
              task: "Write hello.txt with EVAL_SWARM_OK.",
            },
            {
              name: "verifier",
              role: "verifier",
              model: "openai/gpt-chat-proxy",
              endpoint: "chat",
              dependsOn: ["author"],
              allowWrite: false,
              task: "Verify hello.txt exists.",
            },
          ],
        },
        env,
      );
      const latencyMs = Date.now() - started;
      const written = await fsp.readFile(path.join(ws, "hello.txt"), "utf8").catch(() => "");
      const persistedSwarm = JSON.parse(await fsp.readFile(path.join(dataDir, "swarms", `${swarmId}.json`), "utf8"));

      const authorWorker = snapshot.workers.find((w) => w.name === "author");
      const verifierWorker = snapshot.workers.find((w) => w.name === "verifier");

      const qualityChecks = [
        { name: "all_workers_done", passed: snapshot.workers.every((w) => w.status === "done") },
        { name: "artifact_written", passed: written.trim() === "EVAL_SWARM_OK" },
        {
          name: "author_cache_and_cost_recorded",
          passed:
            authorWorker?.tokens?.cached === 550 &&
            typeof authorWorker?.tokens?.estimatedCostUsd === "number" &&
            authorWorker.tokens.estimatedCostUsd > 0,
        },
        {
          name: "verifier_missing_usage_flagged",
          passed: verifierWorker?.tokens?.missingUsageCalls === 1 && verifierWorker?.tokens?.reportedUsageCalls === 0,
        },
        {
          name: "persisted_swarm_usage_complete",
          passed:
            persistedSwarm.usage?.missingUsageCalls === 1 &&
            persistedSwarm.usage?.cachedTokens === 550 &&
            typeof persistedSwarm.estimatedCostUsd === "number" &&
            persistedSwarm.estimatedCostUsd > 0,
        },
      ];

      tasks.push({
        id: "swarm-dag-missing-usage",
        name: "DAG Swarm multi-worker usage & missing-usage tracking",
        protocol: "chat",
        passed: qualityChecks.every((c) => c.passed),
        qualityChecks,
        latencyMs,
        usage: snapshot.usage,
        cacheHitRate: computeCacheHitRate(snapshot.usage),
        estimatedCostUsd: snapshot.estimatedCostUsd,
      });
    }
  } finally {
    await server.close();
    await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }

  return tasks;
}

async function runLiveFixtures(options = {}) {
  const cfg = resolveRuntimeConfig({}, process.env);
  const model = options.model || cfg.defaultModel;
  const started = Date.now();
  const res = await askMagpieModel(
    {
      prompt: 'Respond with valid JSON only: {"status":"ok","value":2}',
      model,
      responseFormat: "json",
    },
    process.env,
  );
  const latencyMs = Date.now() - started;
  const acc = createUsageAccumulator();
  acc.recordCall(res);
  const usage = acc.getSummary();

  let parsed = null;
  try {
    parsed = JSON.parse(String(res.content || "").trim());
  } catch {
    parsed = null;
  }

  const qualityChecks = [
    { name: "valid_json_response", passed: parsed?.status === "ok" && parsed?.value === 2 },
    { name: "usage_reported_or_flagged", passed: usage.reportedUsageCalls + usage.missingUsageCalls >= 1 },
  ];

  return [
    {
      id: "live-json-check",
      name: "Live gateway structured JSON check",
      protocol: res.protocolUsed || "auto",
      passed: qualityChecks.every((c) => c.passed),
      qualityChecks,
      latencyMs,
      usage,
      cacheHitRate: computeCacheHitRate(usage),
      estimatedCostUsd: usage.estimatedCostUsd,
    },
  ];
}

export async function runCostQualityEvaluation(options = {}) {
  const mode = options.live ? "live" : "offline";
  const tasks = options.live ? await runLiveFixtures(options) : await runOfflineFixtures();

  const totalTasks = tasks.length;
  const passedTasks = tasks.filter((t) => t.passed).length;
  const totalUsage = aggregateUsageSummaries(tasks.map((t) => t.usage));
  const totalEstimatedCostUsd = totalUsage.estimatedCostUsd;
  const costPerCompletedTaskUsd =
    passedTasks > 0 && typeof totalEstimatedCostUsd === "number"
      ? Number((totalEstimatedCostUsd / passedTasks).toFixed(6))
      : null;

  return {
    mode,
    timestamp: new Date().toISOString(),
    totalTasks,
    passedTasks,
    passRate: totalTasks > 0 ? Number((passedTasks / totalTasks).toFixed(4)) : 0,
    overallCacheHitRate: computeCacheHitRate(totalUsage),
    totalUsage,
    totalEstimatedCostUsd,
    costPerCompletedTaskUsd,
    tasks,
  };
}

function formatReportText(report) {
  const lines = [
    `Magpie Cost-Quality Evaluation (${report.mode})`,
    `Tasks: ${report.passedTasks}/${report.totalTasks} passed (${(report.passRate * 100).toFixed(1)}%)`,
    `Tokens: ${report.totalUsage.promptTokens}in / ${report.totalUsage.completionTokens}out (cached=${report.totalUsage.cachedTokens}, cacheWrite=${report.totalUsage.cacheWriteTokens}, reasoning=${report.totalUsage.reasoningTokens}, missingUsageCalls=${report.totalUsage.missingUsageCalls}, failedAttempts=${report.totalUsage.failedAttemptUsage.attempts})`,
    `Cache Hit Rate: ${(report.overallCacheHitRate * 100).toFixed(1)}%`,
    `Total Estimated Cost: ${report.totalEstimatedCostUsd !== null ? `$${report.totalEstimatedCostUsd}` : "N/A"}`,
    `Cost per Completed Task: ${report.costPerCompletedTaskUsd !== null ? `$${report.costPerCompletedTaskUsd}` : "N/A"}`,
    "",
  ];
  for (const t of report.tasks) {
    const status = t.passed ? "PASS" : "FAIL";
    const costStr = t.estimatedCostUsd !== null ? `$${t.estimatedCostUsd}` : "N/A";
    lines.push(
      `- [${status}] ${t.id} (${t.protocol}) | ${t.usage.promptTokens}in/${t.usage.completionTokens}out | cache=${(t.cacheHitRate * 100).toFixed(1)}% | est=${costStr} | ${t.latencyMs}ms`,
    );
    for (const c of t.qualityChecks) {
      if (!c.passed) {
        lines.push(`    - FAILED check: ${c.name}`);
      }
    }
  }
  return lines.join("\n");
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  const live = args.includes("--live");
  const json = args.includes("--json");
  const modelIdx = args.indexOf("--model");
  const model = modelIdx >= 0 ? args[modelIdx + 1] : undefined;

  runCostQualityEvaluation({ live, model })
    .then((report) => {
      if (json) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(formatReportText(report));
      }
      if (report.passedTasks < report.totalTasks) {
        process.exitCode = 1;
      }
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    });
}

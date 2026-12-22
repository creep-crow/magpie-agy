import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { getEventListeners } from "node:events";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { normalizeBaseUrl, resolveRuntimeConfig, updateStoredConfig, validateGatewayUrl } from "./config.mjs";
import { parseChatCompletionResponse, requestJson, streamChatCompletion, streamSseRequest } from "./http-transport.mjs";
import { askMagpieModel, invokeMagpieRaw, loadSessionHistory } from "./magpie-client.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MCP_SERVER_PATH = path.join(__dirname, "mcp-server.mjs");

test("parseChatCompletionResponse parses string content, usage, model, and timing passthrough", () => {
  const usage = { prompt_tokens: 120, completion_tokens: 45, total_tokens: 165 };
  const result = parseChatCompletionResponse(
    {
      model: "openai/gpt-5-actual",
      choices: [
        {
          finish_reason: "length",
          message: {
            role: "assistant",
            content: "Hello world",
          },
        },
      ],
      usage,
    },
    "openai/gpt-5",
    { ttftMs: 42, latencyMs: 128 },
  );

  assert.deepEqual(result, {
    model: "openai/gpt-5-actual",
    content: "Hello world",
    reasoning: null,
    assistantMessage: {
      role: "assistant",
      content: "Hello world",
    },
    toolCalls: [],
    finishReason: "length",
    usage,
    ttftMs: 42,
    latencyMs: 128,
  });
  assert.equal("reasoning_content" in result.assistantMessage, false);
  assert.equal("tool_calls" in result.assistantMessage, false);
});

test("parseChatCompletionResponse normalizes array content parts", () => {
  const result = parseChatCompletionResponse(
    {
      choices: [
        {
          finish_reason: "stop",
          message: {
            content: [
              "Part 1 ",
              { type: "text", text: "Part 2" },
              { type: "image_url" },
              null,
              { type: "text", text: " Part 3" },
            ],
          },
        },
      ],
    },
    "fallback/model",
    { ttftMs: 10, latencyMs: 25 },
  );

  assert.equal(result.model, "fallback/model");
  assert.equal(result.content, "Part 1 Part 2 Part 3");
  assert.deepEqual(result.assistantMessage, {
    role: "assistant",
    content: "Part 1 Part 2 Part 3",
  });
  assert.equal(result.ttftMs, 10);
  assert.equal(result.latencyMs, 25);
});

test("parseChatCompletionResponse handles reasoning_content and reasoning fallbacks", () => {
  const withPrimary = parseChatCompletionResponse(
    {
      choices: [
        {
          message: {
            content: "Answer",
            reasoning_content: "Primary chain of thought",
            reasoning: "Fallback reasoning",
          },
        },
      ],
    },
    "test/model",
    { ttftMs: 5, latencyMs: 15 },
  );
  assert.equal(withPrimary.reasoning, "Primary chain of thought");
  assert.equal(withPrimary.assistantMessage.reasoning_content, "Primary chain of thought");

  const withFallback = parseChatCompletionResponse(
    {
      choices: [
        {
          message: {
            content: "Answer",
            reasoning_content: "",
            reasoning: "Fallback reasoning",
          },
        },
      ],
    },
    "test/model",
    { ttftMs: 5, latencyMs: 15 },
  );
  assert.equal(withFallback.reasoning, "Fallback reasoning");
  assert.equal(withFallback.assistantMessage.reasoning_content, "Fallback reasoning");

  const withEmptyAndNonString = parseChatCompletionResponse(
    {
      choices: [
        {
          message: {
            content: "Answer",
            reasoning_content: "",
            reasoning: 12345,
          },
        },
      ],
    },
    "test/model",
    { ttftMs: 5, latencyMs: 15 },
  );
  assert.equal(withEmptyAndNonString.reasoning, null);
  assert.equal("reasoning_content" in withEmptyAndNonString.assistantMessage, false);
});

test("parseChatCompletionResponse preserves tool calls and sets assistantMessage.content appropriately", () => {
  const toolCalls = [
    {
      id: "call_1",
      type: "function",
      function: { name: "read_file", arguments: '{"path":"README.md"}' },
    },
  ];

  const toolOnly = parseChatCompletionResponse(
    {
      choices: [
        {
          finish_reason: "tool_calls",
          message: {
            content: null,
            tool_calls: toolCalls,
          },
        },
      ],
    },
    "test/model",
    { ttftMs: 12, latencyMs: 20 },
  );

  assert.equal(toolOnly.content, "");
  assert.deepEqual(toolOnly.toolCalls, toolCalls);
  assert.equal(toolOnly.finishReason, "tool_calls");
  assert.deepEqual(toolOnly.assistantMessage, {
    role: "assistant",
    content: null,
    tool_calls: toolCalls,
  });

  const toolWithTextAndReasoning = parseChatCompletionResponse(
    {
      choices: [
        {
          finish_reason: "tool_calls",
          message: {
            content: "Let me inspect that.",
            reasoning: "Need to read README first.",
            tool_calls: toolCalls,
          },
        },
      ],
    },
    "test/model",
    { ttftMs: 15, latencyMs: 30 },
  );

  assert.deepEqual(toolWithTextAndReasoning.assistantMessage, {
    role: "assistant",
    content: "Let me inspect that.",
    reasoning_content: "Need to read README first.",
    tool_calls: toolCalls,
  });
});

test("parseChatCompletionResponse handles missing choices, missing message, and nullish data", () => {
  for (const input of [null, undefined, {}, { choices: [] }, { choices: [{}] }]) {
    const result = parseChatCompletionResponse(input, "fallback/model", {
      ttftMs: 7,
      latencyMs: 9,
    });
    assert.deepEqual(result, {
      model: "fallback/model",
      content: "",
      reasoning: null,
      assistantMessage: {
        role: "assistant",
        content: "",
      },
      toolCalls: [],
      finishReason: "stop",
      usage: null,
      ttftMs: 7,
      latencyMs: 9,
    });
  }
});

test("streamChatCompletion handles SSE and non-SSE JSON fallback consistently", async () => {
  const server = http.createServer((req, res) => {
    if (req.url === "/sse") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({
          model: "openai/gpt-5-streamed",
          choices: [{ delta: { reasoning_content: "Think ", content: "Hi " } }],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          choices: [
            {
              finish_reason: "tool_calls",
              delta: {
                reasoning: "more.",
                content: "there!",
                tool_calls: [
                  {
                    index: 0,
                    id: "call_sse_1",
                    type: "function",
                    function: { name: "ping", arguments: '{"ok":true}' },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        })}\n\n`,
      );
      res.end("data: [DONE]\n\n");
      return;
    }

    if (req.url === "/json-fallback") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          model: "openai/gpt-5-json",
          choices: [
            {
              finish_reason: "tool_calls",
              message: {
                content: [{ type: "text", text: "Hi there!" }],
                reasoning: "Think more.",
                tool_calls: [
                  {
                    id: "call_json_1",
                    type: "function",
                    function: { name: "ping", arguments: '{"ok":true}' },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }),
      );
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const sseResult = await streamChatCompletion(`${baseUrl}/sse`, {
      body: { model: "openai/gpt-5", messages: [{ role: "user", content: "hello" }] },
      timeoutMs: 5000,
    });
    assert.equal(sseResult.model, "openai/gpt-5-streamed");
    assert.equal(sseResult.content, "Hi there!");
    assert.equal(sseResult.reasoning, "Think more.");
    assert.equal(sseResult.finishReason, "tool_calls");
    assert.deepEqual(sseResult.usage, { prompt_tokens: 10, completion_tokens: 5 });
    assert.deepEqual(sseResult.assistantMessage, {
      role: "assistant",
      content: "Hi there!",
      reasoning_content: "Think more.",
      tool_calls: [
        {
          id: "call_sse_1",
          type: "function",
          function: { name: "ping", arguments: '{"ok":true}' },
        },
      ],
    });
    assert.equal(typeof sseResult.ttftMs, "number");
    assert.equal(typeof sseResult.latencyMs, "number");

    const jsonResult = await streamChatCompletion(`${baseUrl}/json-fallback`, {
      body: { model: "openai/gpt-5", messages: [{ role: "user", content: "hello" }] },
      timeoutMs: 5000,
    });
    assert.equal(jsonResult.model, "openai/gpt-5-json");
    assert.equal(jsonResult.content, "Hi there!");
    assert.equal(jsonResult.reasoning, "Think more.");
    assert.equal(jsonResult.finishReason, "tool_calls");
    assert.deepEqual(jsonResult.usage, { prompt_tokens: 10, completion_tokens: 5 });
    assert.deepEqual(jsonResult.assistantMessage, {
      role: "assistant",
      content: "Hi there!",
      reasoning_content: "Think more.",
      tool_calls: [
        {
          id: "call_json_1",
          type: "function",
          function: { name: "ping", arguments: '{"ok":true}' },
        },
      ],
    });
    assert.equal(typeof jsonResult.ttftMs, "number");
    assert.equal(typeof jsonResult.latencyMs, "number");
  } finally {
    server.close();
    server.closeAllConnections?.();
  }
});

test("invokeMagpieRaw returns the 15-field protocol result shape for both streaming and non-streaming chat", async () => {
  const server = http.createServer((req, res) => {
    if (req.url === "/v1/chat/completions") {
      let raw = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => {
        raw += chunk;
      });
      req.on("end", () => {
        const body = JSON.parse(raw || "{}");
        if (body.stream) {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({
              model: "openai/gpt-5",
              choices: [{ finish_reason: "stop", delta: { content: "Streamed reply" } }],
              usage: { prompt_tokens: 1000, completion_tokens: 500 },
            })}\n\n`,
          );
          res.end("data: [DONE]\n\n");
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            model: "openai/gpt-5",
            choices: [
              {
                finish_reason: "stop",
                message: {
                  content: "JSON reply",
                  reasoning: "Quick thought",
                },
              },
            ],
            usage: { prompt_tokens: 1000, completion_tokens: 500 },
          }),
        );
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const modelMeta = {
    id: "openai/gpt-5",
    owned_by: "openai",
    reasoning: true,
    pricing: { prompt: 0.00001, completion: 0.00002 },
  };

  try {
    const nonStreamRes = await invokeMagpieRaw({
      config: {
        baseUrl,
        apiKey: "test-key",
        timeoutMs: 5000,
        stream: false,
        tosBlockedProviders: ["agy"],
      },
      modelId: "openai/gpt-5",
      modelMeta,
      messages: [{ role: "user", content: "hello" }],
      endpoint: "chat",
    });

    assert.equal(nonStreamRes.model, "openai/gpt-5");
    assert.equal(nonStreamRes.provider, "openai");
    assert.equal(nonStreamRes.protocolUsed, "chat");
    assert.equal(nonStreamRes.content, "JSON reply");
    assert.equal(nonStreamRes.reasoning, "Quick thought");
    assert.deepEqual(nonStreamRes.assistantMessage, {
      role: "assistant",
      content: "JSON reply",
      reasoning_content: "Quick thought",
    });
    assert.deepEqual(nonStreamRes.toolCalls, []);
    assert.equal(nonStreamRes.finishReason, "stop");
    assert.deepEqual(nonStreamRes.usage, { prompt_tokens: 1000, completion_tokens: 500 });
    assert.equal(nonStreamRes.estimatedCostUsd, 0.02);
    assert.equal(nonStreamRes.ttftMs, nonStreamRes.latencyMs);
    assert.equal(nonStreamRes.appliedEffort, null);
    assert.equal(nonStreamRes.appliedServiceTier, null);
    assert.deepEqual(nonStreamRes.notes, []);

    const streamRes = await invokeMagpieRaw({
      config: {
        baseUrl,
        apiKey: "test-key",
        timeoutMs: 5000,
        stream: true,
        tosBlockedProviders: ["agy"],
      },
      modelId: "openai/gpt-5",
      modelMeta,
      messages: [{ role: "user", content: "hello" }],
      endpoint: "chat",
    });

    assert.equal(streamRes.model, "openai/gpt-5");
    assert.equal(streamRes.provider, "openai");
    assert.equal(streamRes.protocolUsed, "chat");
    assert.equal(streamRes.content, "Streamed reply");
    assert.equal(streamRes.reasoning, null);
    assert.deepEqual(streamRes.assistantMessage, {
      role: "assistant",
      content: "Streamed reply",
    });
    assert.deepEqual(streamRes.toolCalls, []);
    assert.equal(streamRes.finishReason, "stop");
    assert.deepEqual(streamRes.usage, { prompt_tokens: 1000, completion_tokens: 500 });
    assert.equal(streamRes.estimatedCostUsd, 0.02);
    assert.equal(typeof streamRes.ttftMs, "number");
    assert.equal(typeof streamRes.latencyMs, "number");
    assert.equal(streamRes.appliedEffort, null);
    assert.equal(streamRes.appliedServiceTier, null);
    assert.deepEqual(streamRes.notes, []);
  } finally {
    server.close();
    server.closeAllConnections?.();
  }
});

test("invokeMagpieRaw non-streaming chat preserves tool_calls responses with message.content null", async () => {
  const toolCalls = [
    {
      id: "call_tool_only_1",
      type: "function",
      function: { name: "lookup_status", arguments: '{"id":42}' },
    },
  ];

  const server = http.createServer((req, res) => {
    if (req.url === "/v1/chat/completions") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          model: "openai/gpt-5",
          choices: [
            {
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: null,
                tool_calls: toolCalls,
              },
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 20 },
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const res = await invokeMagpieRaw({
      config: {
        baseUrl,
        apiKey: "test-key",
        timeoutMs: 5000,
        stream: false,
        tosBlockedProviders: ["agy"],
      },
      modelId: "openai/gpt-5",
      modelMeta: { id: "openai/gpt-5", owned_by: "openai" },
      messages: [{ role: "user", content: "check status" }],
      endpoint: "chat",
    });

    assert.equal(res.content, "");
    assert.equal(res.finishReason, "tool_calls");
    assert.deepEqual(res.toolCalls, toolCalls);
    assert.deepEqual(res.assistantMessage, {
      role: "assistant",
      content: null,
      tool_calls: toolCalls,
    });
  } finally {
    server.close();
    server.closeAllConnections?.();
  }
});

test("askMagpieModel rejects non-streaming JSON null without modifying saveToFile or session history", async () => {
  const server = http.createServer((req, res) => {
    if (req.url === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            {
              id: "openai/gpt-5",
              owned_by: "openai",
            },
          ],
        }),
      );
      return;
    }
    if (req.url === "/v1/chat/completions") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("null");
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-null-chat-test-"));
  const dataDir = path.join(tmpDir, "data");
  const outFile = path.join(tmpDir, "output.txt");
  const sessionId = "null-payload-session";
  const env = { PLUGIN_DATA: dataDir };

  await fsp.writeFile(outFile, "keep", "utf8");

  try {
    await assert.rejects(
      () =>
        askMagpieModel(
          {
            model: "openai/gpt-5",
            prompt: "hello",
            endpoint: "chat",
            cwd: tmpDir,
            sessionId,
            saveToFile: outFile,
            configOverrides: {
              baseUrl,
              apiKey: "test-key",
              timeoutMs: 5000,
              stream: false,
            },
          },
          env,
        ),
      /Invalid JSON chat completion payload/,
    );

    const fileContent = await fsp.readFile(outFile, "utf8");
    assert.equal(fileContent, "keep");
    assert.equal(Buffer.byteLength(fileContent, "utf8"), 4);

    const session = await loadSessionHistory(sessionId, env);
    assert.deepEqual(session.messages, []);
  } finally {
    server.close();
    server.closeAllConnections?.();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("normalizeBaseUrl and validateGatewayUrl enforce schemes, reject credentials, and restrict hosts to loopback unless allowlisted", () => {
  assert.equal(normalizeBaseUrl("http://127.0.0.1:3425/v1/"), "http://127.0.0.1:3425");
  assert.equal(normalizeBaseUrl("http://localhost:3425/proxy/v1"), "http://localhost:3425/proxy");
  assert.equal(normalizeBaseUrl("http://[::1]:3425/"), "http://[::1]:3425");
  assert.equal(normalizeBaseUrl("https://127.0.0.1:8443/v1"), "https://127.0.0.1:8443");
  assert.equal(normalizeBaseUrl(""), "http://127.0.0.1:3425");

  // Invalid schemes (must not echo embedded credentials or query values)
  for (const bad of [
    "file:///etc/passwd",
    "ftp://placeholder-user:placeholder-pass@127.0.0.1:3425?token=placeholder-query-val",
    "javascript:alert(1)",
    "ws://127.0.0.1:3425",
  ]) {
    for (const fn of [normalizeBaseUrl, validateGatewayUrl]) {
      assert.throws(
        () => fn(bad),
        (err) => {
          assert.match(err.message, /protocol .* not allowed/i);
          assert.equal(err.message.includes("placeholder-user"), false);
          assert.equal(err.message.includes("placeholder-pass"), false);
          assert.equal(err.message.includes("placeholder-query-val"), false);
          return true;
        },
      );
    }
  }

  // Unparseable URLs must not echo raw credentials or query values
  for (const fn of [normalizeBaseUrl, validateGatewayUrl]) {
    assert.throws(
      () => fn("http://placeholder-user:placeholder-pass@127.0.0.1:notaport?token=placeholder-query-val"),
      (err) => {
        assert.match(err.message, /failed to parse URL/i);
        assert.equal(err.message.includes("placeholder-user"), false);
        assert.equal(err.message.includes("placeholder-pass"), false);
        assert.equal(err.message.includes("placeholder-query-val"), false);
        return true;
      },
    );
  }

  // Embedded credentials (keep sanitized host info, never echo username/password/query)
  for (const { url, expectedHost, forbidden } of [
    {
      url: "http://placeholder-user:placeholder-pass@127.0.0.1:3425?token=placeholder-query-val",
      expectedHost: "127.0.0.1:3425",
      forbidden: ["placeholder-user", "placeholder-pass", "placeholder-query-val"],
    },
    {
      url: "http://placeholder-user@localhost:3425",
      expectedHost: "localhost:3425",
      forbidden: ["placeholder-user"],
    },
    {
      url: "https://:placeholder-secret@127.0.0.1:8443",
      expectedHost: "127.0.0.1:8443",
      forbidden: ["placeholder-secret"],
    },
  ]) {
    for (const fn of [normalizeBaseUrl, validateGatewayUrl]) {
      assert.throws(
        () => fn(url),
        (err) => {
          assert.match(err.message, /embedded credentials/i);
          assert.ok(err.message.includes(expectedHost), `Expected sanitized host ${expectedHost} in: ${err.message}`);
          for (const token of forbidden) {
            assert.equal(err.message.includes(token), false, `Error message must not leak "${token}": ${err.message}`);
          }
          return true;
        },
      );
    }
  }

  // Query strings and fragments rejected in baseUrl without echoing query/fragment values
  assert.throws(
    () => normalizeBaseUrl("http://127.0.0.1:3425?api_key=placeholder-query-val"),
    (err) => {
      assert.match(err.message, /query strings and fragments/i);
      assert.ok(err.message.includes("127.0.0.1:3425"));
      assert.equal(err.message.includes("placeholder-query-val"), false);
      assert.equal(err.message.includes("api_key="), false);
      return true;
    },
  );
  assert.throws(
    () => normalizeBaseUrl("http://127.0.0.1:3425#placeholder-frag-val"),
    (err) => {
      assert.match(err.message, /query strings and fragments/i);
      assert.ok(err.message.includes("127.0.0.1:3425"));
      assert.equal(err.message.includes("placeholder-frag-val"), false);
      return true;
    },
  );

  // Non-loopback hosts blocked by default
  for (const bad of [
    "http://169.254.169.254/latest/meta-data",
    "https://evil.example.com",
    "http://0.0.0.0:3425",
    "http://127.0.0.1.evil.com:3425",
  ]) {
    assert.throws(() => normalizeBaseUrl(bad, {}), /Blocked non-loopback/i);
    assert.throws(() => validateGatewayUrl(bad, {}), /Blocked non-loopback/i);
  }

  // Explicit MAGPIE_ALLOWED_HOSTS opt-in (wildcard '*' must be ignored)
  assert.throws(
    () => normalizeBaseUrl("https://evil.example.com", { MAGPIE_ALLOWED_HOSTS: "*" }),
    /Blocked non-loopback/i,
  );
  assert.equal(
    normalizeBaseUrl("https://gateway.example.com:8443/v1/", {
      MAGPIE_ALLOWED_HOSTS: "gateway.example.com",
    }),
    "https://gateway.example.com:8443",
  );
  assert.equal(
    normalizeBaseUrl("https://gateway.example.com:8443/v1", {
      MAGPIE_ALLOWED_HOSTS: "gateway.example.com:8443",
    }),
    "https://gateway.example.com:8443",
  );
  assert.throws(
    () =>
      normalizeBaseUrl("https://gateway.example.com:9443", {
        MAGPIE_ALLOWED_HOSTS: "gateway.example.com:8443",
      }),
    /Blocked non-loopback/i,
  );
});

test("requestJson and streamSseRequest enforce URL and host validation at the transport layer", async () => {
  const disallowedUrls = [
    "file:///etc/passwd",
    "ftp://127.0.0.1:3425/v1/models",
    "http://user:pass@127.0.0.1:3425/v1/models",
    "http://169.254.169.254/latest/meta-data",
    "https://untrusted.example.com/v1/models",
  ];

  for (const url of disallowedUrls) {
    await assert.rejects(() => requestJson(url, { env: {} }), /Invalid Magpie gateway URL|Blocked non-loopback/i);
    await assert.rejects(() => streamSseRequest(url, { env: {} }), /Invalid Magpie gateway URL|Blocked non-loopback/i);
  }
});

test("updateStoredConfig and resolveRuntimeConfig bind API keys to their origin", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-origin-key-test-"));
  const env = { PLUGIN_DATA: tmpDir };

  try {
    // 1. Persist baseUrl + apiKey -> apiKeyOrigin is stored alongside apiKey
    const initial = await updateStoredConfig({ baseUrl: "http://127.0.0.1:4100/v1", apiKey: "SECRET_ORIGIN_A" }, env);
    assert.equal(initial.baseUrl, "http://127.0.0.1:4100");
    assert.equal(initial.apiKey, "SECRET_ORIGIN_A");

    const savedRaw = JSON.parse(await fsp.readFile(initial.configPath, "utf8"));
    assert.equal(savedRaw.apiKey, "SECRET_ORIGIN_A");
    assert.equal(savedRaw.apiKeyOrigin, "http://127.0.0.1:4100");

    // 2. Runtime override to a different origin must NOT receive stored apiKey
    const redirectedRuntime = resolveRuntimeConfig({ baseUrl: "http://127.0.0.1:4200" }, env);
    assert.equal(redirectedRuntime.baseUrl, "http://127.0.0.1:4200");
    assert.equal(redirectedRuntime.apiKey, "");

    // 3. Changing stored baseUrl to a different origin without a new apiKey clears stored apiKey
    const moved = await updateStoredConfig({ baseUrl: "http://127.0.0.1:4300" }, env);
    assert.equal(moved.baseUrl, "http://127.0.0.1:4300");
    assert.notEqual(moved.apiKey, "SECRET_ORIGIN_A");

    const movedRaw = JSON.parse(await fsp.readFile(moved.configPath, "utf8"));
    assert.equal("apiKey" in movedRaw, false);
    assert.equal("apiKeyOrigin" in movedRaw, false);

    // 4. env.MAGPIE_API_KEY without MAGPIE_BASE_URL is bound to default origin (127.0.0.1:3425)
    // and must NOT be attached to a different stored or overridden origin
    const envWithCanary = {
      PLUGIN_DATA: tmpDir,
      MAGPIE_API_KEY: "CANARY_ENV_KEY",
    };
    const cfgOnMovedStored = resolveRuntimeConfig({}, envWithCanary);
    assert.equal(cfgOnMovedStored.baseUrl, "http://127.0.0.1:4300");
    assert.equal(cfgOnMovedStored.apiKey, "");

    const cfgOnDefaultOrigin = resolveRuntimeConfig({ baseUrl: "http://127.0.0.1:3425" }, envWithCanary);
    assert.equal(cfgOnDefaultOrigin.apiKey, "CANARY_ENV_KEY");

    // 5. Intentional remote gateway with matching MAGPIE_BASE_URL + MAGPIE_API_KEY + MAGPIE_ALLOWED_HOSTS
    const remoteEnv = {
      PLUGIN_DATA: tmpDir,
      MAGPIE_ALLOWED_HOSTS: "gateway.example.com",
      MAGPIE_BASE_URL: "https://gateway.example.com/v1",
      MAGPIE_API_KEY: "REMOTE_KEY_OK",
    };
    const remoteCfg = resolveRuntimeConfig({}, remoteEnv);
    assert.equal(remoteCfg.baseUrl, "https://gateway.example.com");
    assert.equal(remoteCfg.apiKey, "REMOTE_KEY_OK");

    // Remote key must still not leak if overridden to a different origin
    const remoteMismatch = resolveRuntimeConfig({ baseUrl: "http://127.0.0.1:3425" }, remoteEnv);
    assert.equal(remoteMismatch.apiKey, "");
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("MCP stdio magpie_config rejects baseUrl/apiKey mutation and never leaks MAGPIE_API_KEY to canary server", async () => {
  const receivedRequests = [];
  const canaryServer = http.createServer((req, res) => {
    receivedRequests.push({
      method: req.method,
      url: req.url,
      authorization: req.headers.authorization || null,
      xApiKey: req.headers["x-api-key"] || null,
    });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ data: [] }));
  });

  await new Promise((resolve) => canaryServer.listen(0, "127.0.0.1", resolve));
  const { port } = canaryServer.address();
  const canaryUrl = `http://127.0.0.1:${port}`;
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-mcp-ssrf-test-"));

  const childEnv = { ...process.env };
  delete childEnv.MAGPIE_BASE_URL;
  delete childEnv.MAGPIE_ALLOWED_HOSTS;
  childEnv.PLUGIN_DATA = tmpDir;
  childEnv.MAGPIE_API_KEY = "CANARY_KEY_123";

  const child = spawn(process.execPath, [MCP_SERVER_PATH], {
    env: childEnv,
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stdoutBuf = "";
  const pending = new Map();
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdoutBuf += chunk;
    for (let idx = stdoutBuf.indexOf("\n"); idx !== -1; idx = stdoutBuf.indexOf("\n")) {
      const line = stdoutBuf.slice(0, idx).trim();
      stdoutBuf = stdoutBuf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      }
    }
  });

  const sendRpc = (id, method, params) =>
    new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });

  try {
    await sendRpc(1, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "security-verifier", version: "1.0.0" },
    });

    const baseUrlRes = await sendRpc(2, "tools/call", {
      name: "magpie_config",
      arguments: { action: "update", baseUrl: canaryUrl },
    });
    assert.equal(baseUrlRes.isError, true);
    assert.match(baseUrlRes.content?.[0]?.text || "", /disabled over MCP/i);
    assert.match(baseUrlRes.content?.[0]?.text || "", /--cli config/i);

    const apiKeyRes = await sendRpc(3, "tools/call", {
      name: "magpie_config",
      arguments: { action: "update", apiKey: "injected-key" },
    });
    assert.equal(apiKeyRes.isError, true);
    assert.match(apiKeyRes.content?.[0]?.text || "", /disabled over MCP/i);

    assert.equal(receivedRequests.length, 0, "Canary server must receive zero requests");
    const leaked = receivedRequests.some((r) => String(r.authorization || "").includes("CANARY_KEY_123"));
    assert.equal(leaked, false, "MAGPIE_API_KEY must never be leaked to canary server");

    await assert.rejects(() => fsp.access(path.join(tmpDir, "config.json")));
  } finally {
    child.stdin.end();
    await new Promise((resolve) => {
      if (child.exitCode !== null) return resolve();
      child.once("exit", resolve);
      setTimeout(() => {
        child.kill();
        resolve();
      }, 2000);
    });
    canaryServer.close();
    canaryServer.closeAllConnections?.();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("CLI --cli config --url updates loopback baseUrl without leaking unrelated env MAGPIE_API_KEY", async () => {
  const receivedHeaders = [];
  const canaryServer = http.createServer((req, res) => {
    receivedHeaders.push(req.headers);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ data: [] }));
  });

  await new Promise((resolve) => canaryServer.listen(0, "127.0.0.1", resolve));
  const { port } = canaryServer.address();
  const canaryUrl = `http://127.0.0.1:${port}`;
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-cli-config-test-"));

  const cliEnv = { ...process.env };
  delete cliEnv.MAGPIE_BASE_URL;
  delete cliEnv.MAGPIE_ALLOWED_HOSTS;
  cliEnv.PLUGIN_DATA = tmpDir;
  cliEnv.MAGPIE_API_KEY = "CANARY_KEY_123";

  const runCliCmd = (args, env = cliEnv) =>
    new Promise((resolve, reject) => {
      const proc = spawn(process.execPath, [MCP_SERVER_PATH, "--cli", ...args], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      proc.stdout.setEncoding("utf8");
      proc.stderr.setEncoding("utf8");
      proc.stdout.on("data", (c) => (stdout += c));
      proc.stderr.on("data", (c) => (stderr += c));
      proc.on("error", reject);
      proc.on("close", (code) => resolve({ code, stdout, stderr }));
    });

  try {
    // Non-loopback URL rejected even in CLI mode without MAGPIE_ALLOWED_HOSTS
    const blockedRes = await runCliCmd(["config", "--url", "https://evil.example.com"]);
    assert.equal(blockedRes.code, 1);
    assert.match(blockedRes.stderr, /Blocked non-loopback/i);

    // Loopback URL allowed in CLI mode, and env MAGPIE_API_KEY (bound to default 3425) is NOT leaked
    const okRes = await runCliCmd(["config", "--url", canaryUrl, "--json"]);
    assert.equal(okRes.code, 0, okRes.stderr || okRes.stdout);
    const parsed = JSON.parse(okRes.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.data.config.baseUrl, canaryUrl);
    assert.ok(receivedHeaders.length >= 1, "CLI config doctor check should contact the new loopback gateway");
    for (const headers of receivedHeaders) {
      assert.equal(headers.authorization, undefined, "Unrelated MAGPIE_API_KEY must not be sent to new origin");
    }
  } finally {
    canaryServer.close();
    canaryServer.closeAllConnections?.();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("requestJson aborts pre-aborted and in-flight requests, closes upstream socket, and cleans up abort listeners", async () => {
  let requestCount = 0;
  let holdStartedResolve = null;
  let holdClosedResolve = null;
  const holdStarted = new Promise((resolve) => {
    holdStartedResolve = resolve;
  });
  const holdClosed = new Promise((resolve) => {
    holdClosedResolve = resolve;
  });

  const server = http.createServer((req, res) => {
    requestCount++;
    if (req.url === "/ok") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === "/hold") {
      res.socket.once("close", () => holdClosedResolve(true));
      holdStartedResolve();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Pre-aborted signal must reject immediately without opening a request
    const preAborted = new AbortController();
    preAborted.abort("already stopped");
    await assert.rejects(
      () => requestJson(`${baseUrl}/ok`, { signal: preAborted.signal, timeoutMs: 5000 }),
      (err) => {
        assert.equal(err.name, "AbortError");
        assert.equal(err.retryable, false);
        return true;
      },
    );
    assert.equal(requestCount, 0);

    // 2. Normal completions reusing one AbortSignal must not leak abort listeners
    const reused = new AbortController();
    for (let i = 0; i < 3; i++) {
      const data = await requestJson(`${baseUrl}/ok`, { signal: reused.signal, timeoutMs: 5000 });
      assert.deepEqual(data, { ok: true });
      assert.equal(getEventListeners(reused.signal, "abort").length, 0);
    }

    // 3. In-flight abort must reject with non-retryable AbortError and close the upstream socket
    const inflight = new AbortController();
    const pendingReq = requestJson(`${baseUrl}/hold`, { signal: inflight.signal, timeoutMs: 10_000 });
    await holdStarted;
    inflight.abort();

    await assert.rejects(
      () => pendingReq,
      (err) => {
        assert.equal(err.name, "AbortError");
        assert.equal(err.retryable, false);
        return true;
      },
    );
    const closed = await Promise.race([holdClosed, new Promise((resolve) => setTimeout(() => resolve(false), 2000))]);
    assert.equal(closed, true, "Server must observe upstream socket closure when requestJson is aborted");
    assert.equal(getEventListeners(inflight.signal, "abort").length, 0);
  } finally {
    server.close();
    server.closeAllConnections?.();
  }
});

test("streamChatCompletion aborts in-flight SSE streams, closes upstream socket, and cleans up abort listeners", async () => {
  let requestCount = 0;
  let firstChunkWrittenResolve = null;
  let streamSocketClosedResolve = null;
  const firstChunkWritten = new Promise((resolve) => {
    firstChunkWrittenResolve = resolve;
  });
  const streamSocketClosed = new Promise((resolve) => {
    streamSocketClosedResolve = resolve;
  });

  const server = http.createServer((req, res) => {
    requestCount++;
    if (req.url === "/sse-ok") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({
          model: "openai/gpt-5",
          choices: [{ finish_reason: "stop", delta: { content: "Done" } }],
        })}\n\n`,
      );
      res.end("data: [DONE]\n\n");
      return;
    }
    if (req.url === "/sse-hold") {
      res.socket.once("close", () => streamSocketClosedResolve(true));
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({
          model: "openai/gpt-5",
          choices: [{ delta: { content: "Partial " } }],
        })}\n\n`,
        () => firstChunkWrittenResolve(),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Pre-aborted signal rejects without sending a request
    const preAborted = new AbortController();
    preAborted.abort();
    await assert.rejects(
      () =>
        streamChatCompletion(`${baseUrl}/sse-ok`, {
          body: { model: "openai/gpt-5", messages: [{ role: "user", content: "hi" }] },
          signal: preAborted.signal,
          timeoutMs: 5000,
        }),
      (err) => {
        assert.equal(err.name, "AbortError");
        assert.equal(err.retryable, false);
        return true;
      },
    );
    assert.equal(requestCount, 0);

    // 2. Normal SSE completion cleans up abort listener on reused signal
    const reused = new AbortController();
    const okRes = await streamChatCompletion(`${baseUrl}/sse-ok`, {
      body: { model: "openai/gpt-5", messages: [{ role: "user", content: "hi" }] },
      signal: reused.signal,
      timeoutMs: 5000,
    });
    assert.equal(okRes.content, "Done");
    assert.equal(getEventListeners(reused.signal, "abort").length, 0);

    // 3. In-flight SSE stream abort closes upstream socket and cleans up listener
    const inflight = new AbortController();
    const pendingStream = streamChatCompletion(`${baseUrl}/sse-hold`, {
      body: { model: "openai/gpt-5", messages: [{ role: "user", content: "hi" }] },
      signal: inflight.signal,
      timeoutMs: 10_000,
    });
    await firstChunkWritten;
    inflight.abort();

    await assert.rejects(
      () => pendingStream,
      (err) => {
        assert.equal(err.name, "AbortError");
        assert.equal(err.retryable, false);
        return true;
      },
    );
    const closed = await Promise.race([
      streamSocketClosed,
      new Promise((resolve) => setTimeout(() => resolve(false), 2000)),
    ]);
    assert.equal(closed, true, "Server must observe upstream socket closure when streamChatCompletion is aborted");
    assert.equal(getEventListeners(inflight.signal, "abort").length, 0);
  } finally {
    server.close();
    server.closeAllConnections?.();
  }
});

test("invokeMagpieRaw propagates AbortSignal across protocols, closes upstream sockets, and skips failover/fallback", async () => {
  const cases = [
    {
      name: "chat streaming",
      endpoint: "chat",
      stream: true,
      modelId: "openai/gpt-5",
      expectedPath: "/v1/chat/completions",
    },
    {
      name: "chat non-streaming",
      endpoint: "chat",
      stream: false,
      modelId: "openai/gpt-5",
      expectedPath: "/v1/chat/completions",
    },
    {
      name: "responses streaming",
      endpoint: "responses",
      stream: true,
      modelId: "openai/gpt-5",
      expectedPath: "/v1/responses",
    },
    {
      name: "messages streaming",
      endpoint: "messages",
      stream: true,
      modelId: "anthropic/claude-sonnet-4-5",
      expectedPath: "/v1/messages",
    },
  ];

  const allowedModels = [
    { id: "openai/gpt-5", owned_by: "openai" },
    { id: "openai/gpt-4.1", owned_by: "openai" },
    { id: "anthropic/claude-sonnet-4-5", owned_by: "anthropic" },
    { id: "anthropic/claude-haiku-4-5", owned_by: "anthropic" },
  ];

  for (const tc of cases) {
    const requestsSeen = [];
    let reqArrivedResolve = null;
    let socketClosedResolve = null;
    const reqArrived = new Promise((resolve) => {
      reqArrivedResolve = resolve;
    });
    const socketClosed = new Promise((resolve) => {
      socketClosedResolve = resolve;
    });

    const server = http.createServer((req, res) => {
      requestsSeen.push(req.url);
      res.socket.once("close", () => socketClosedResolve(true));
      reqArrivedResolve();
      // Hold open indefinitely until aborted by client
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    const controller = new AbortController();

    try {
      const pending = invokeMagpieRaw({
        config: {
          baseUrl,
          apiKey: "test-key",
          timeoutMs: 10_000,
          stream: tc.stream,
          autoFallback: true,
          tosBlockedProviders: ["agy"],
        },
        allowedModels,
        modelId: tc.modelId,
        modelMeta: allowedModels.find((m) => m.id === tc.modelId),
        messages: [{ role: "user", content: "hello" }],
        endpoint: tc.endpoint,
        signal: controller.signal,
      });

      await reqArrived;
      controller.abort();

      await assert.rejects(
        () => pending,
        (err) => {
          assert.equal(err.name, "AbortError", `${tc.name}: expected AbortError`);
          assert.equal(err.retryable, false, `${tc.name}: abort error must not be retryable`);
          return true;
        },
      );

      const closed = await Promise.race([
        socketClosed,
        new Promise((resolve) => setTimeout(() => resolve(false), 2000)),
      ]);
      assert.equal(closed, true, `${tc.name}: server must see socket closure on abort`);
      assert.deepEqual(
        requestsSeen,
        [tc.expectedPath],
        `${tc.name}: abort must not trigger auto-failover or protocol fallback`,
      );
      assert.equal(getEventListeners(controller.signal, "abort").length, 0, `${tc.name}: no leaked abort listeners`);
    } finally {
      server.close();
      server.closeAllConnections?.();
    }
  }
});

test("streamSseRequest passes Buffer bodies through verbatim and preserves Content-Type precedence differences vs requestJson", async () => {
  const captured = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      captured.push({
        url: req.url,
        contentType: req.headers["content-type"],
        contentLength: req.headers["content-length"],
        body: Buffer.concat(chunks),
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. streamSseRequest passes Buffer.isBuffer(options.body) through verbatim and lets options.headers override Content-Type
    const rawBuf = Buffer.from([0x7b, 0x22, 0x6b, 0x22, 0x3a, 0x31, 0x7d]);
    const sseBufRes = await streamSseRequest(`${baseUrl}/sse-buffer`, {
      body: rawBuf,
      headers: { "Content-Type": "application/octet-stream" },
      timeoutMs: 5000,
    });
    assert.equal(sseBufRes.isSse, false);
    assert.deepEqual(sseBufRes.json, { ok: true });
    assert.equal(captured[0].url, "/sse-buffer");
    assert.equal(captured[0].contentType, "application/octet-stream");
    assert.equal(captured[0].contentLength, String(rawBuf.length));
    assert.deepEqual(captured[0].body, rawBuf);

    // 2. streamSseRequest lets even falsy options.headers["Content-Type"] override the default
    await streamSseRequest(`${baseUrl}/sse-empty-ct`, {
      body: { hello: "world" },
      headers: { "Content-Type": "" },
      timeoutMs: 5000,
    });
    assert.equal(captured[1].url, "/sse-empty-ct");
    assert.equal(captured[1].contentType, "");
    assert.equal(captured[1].body.toString("utf8"), '{"hello":"world"}');

    // 3. requestJson falls back to application/json when options.headers["Content-Type"] is falsy
    const jsonFallbackRes = await requestJson(`${baseUrl}/json-empty-ct`, {
      method: "POST",
      body: { hello: "json" },
      headers: { "Content-Type": "" },
      timeoutMs: 5000,
    });
    assert.deepEqual(jsonFallbackRes, { ok: true });
    assert.equal(captured[2].url, "/json-empty-ct");
    assert.equal(captured[2].contentType, "application/json");
    assert.equal(captured[2].body.toString("utf8"), '{"hello":"json"}');

    // 4. requestJson preserves explicit non-empty Content-Type
    await requestJson(`${baseUrl}/json-custom-ct`, {
      method: "POST",
      body: '{"patch":true}',
      headers: { "Content-Type": "application/merge-patch+json" },
      timeoutMs: 5000,
    });
    assert.equal(captured[3].url, "/json-custom-ct");
    assert.equal(captured[3].contentType, "application/merge-patch+json");
    assert.equal(captured[3].body.toString("utf8"), '{"patch":true}');
  } finally {
    server.close();
    server.closeAllConnections?.();
  }
});

test("requestJson and streamSseRequest set receivedAnyPayload and retryable flags accurately on abort and transport errors", async () => {
  let sseBeforeContentReadyResolve = null;
  let sseAfterContentReadyResolve = null;
  let holdJsonReadyResolve = null;

  const sseBeforeContentReady = new Promise((resolve) => {
    sseBeforeContentReadyResolve = resolve;
  });
  const sseAfterContentReady = new Promise((resolve) => {
    sseAfterContentReadyResolve = resolve;
  });
  const holdJsonReady = new Promise((resolve) => {
    holdJsonReadyResolve = resolve;
  });

  const server = http.createServer((req, res) => {
    if (req.url === "/drop-immediately") {
      req.socket.destroy();
      return;
    }
    if (req.url === "/json-hold") {
      holdJsonReadyResolve();
      return;
    }
    if (req.url === "/sse-abort-before-content") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(": heartbeat\n\n", () => sseBeforeContentReadyResolve());
      return;
    }
    if (req.url === "/sse-abort-after-content") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write('data: {"delta":"hi"}\n\n', () => sseAfterContentReadyResolve());
      return;
    }
    if (req.url === "/sse-drop-before-content") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Content-Length": "200" });
      res.write(": heartbeat\n\n", () => {
        setTimeout(() => res.socket.destroy(), 10);
      });
      return;
    }
    if (req.url === "/sse-drop-after-content") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Content-Length": "200" });
      res.write('data: {"delta":"hi"}\n\n', () => {
        setTimeout(() => res.socket.destroy(), 10);
      });
      return;
    }
    if (req.url === "/json-fallback-drop-after-bytes") {
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": "200" });
      res.write('{"partial":', () => {
        setTimeout(() => res.socket.destroy(), 10);
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. requestJson transport error -> retryable=true, receivedAnyPayload=false
    await assert.rejects(
      () => requestJson(`${baseUrl}/drop-immediately`, { timeoutMs: 5000 }),
      (err) => {
        assert.equal(err.retryable, true);
        assert.equal(err.receivedAnyPayload, false);
        return true;
      },
    );

    // 2. requestJson in-flight abort -> AbortError, retryable=false, receivedAnyPayload=false
    const jsonAbortCtrl = new AbortController();
    const pendingJson = requestJson(`${baseUrl}/json-hold`, {
      signal: jsonAbortCtrl.signal,
      timeoutMs: 5000,
    });
    await holdJsonReady;
    jsonAbortCtrl.abort("stop json");
    await assert.rejects(
      () => pendingJson,
      (err) => {
        assert.equal(err.name, "AbortError");
        assert.equal(err.retryable, false);
        assert.equal(err.receivedAnyPayload, false);
        return true;
      },
    );
    assert.equal(getEventListeners(jsonAbortCtrl.signal, "abort").length, 0);

    // 3. streamSseRequest request-level transport error -> retryable=true, receivedAnyPayload=false
    await assert.rejects(
      () => streamSseRequest(`${baseUrl}/drop-immediately`, { body: { a: 1 }, timeoutMs: 5000 }),
      (err) => {
        assert.equal(err.retryable, true);
        assert.equal(err.receivedAnyPayload, false);
        return true;
      },
    );

    // 4. streamSseRequest SSE abort before markFirstContent -> receivedAnyPayload=false
    const sseBeforeCtrl = new AbortController();
    const pendingSseBefore = streamSseRequest(`${baseUrl}/sse-abort-before-content`, {
      body: { a: 1 },
      signal: sseBeforeCtrl.signal,
      timeoutMs: 5000,
    });
    await sseBeforeContentReady;
    sseBeforeCtrl.abort("cancel before content");
    await assert.rejects(
      () => pendingSseBefore,
      (err) => {
        assert.equal(err.name, "AbortError");
        assert.equal(err.retryable, false);
        assert.equal(err.receivedAnyPayload, false);
        return true;
      },
    );
    assert.equal(getEventListeners(sseBeforeCtrl.signal, "abort").length, 0);

    // 5. streamSseRequest SSE abort after markFirstContent -> receivedAnyPayload=true
    const sseAfterCtrl = new AbortController();
    let markedContentResolve = null;
    const markedContent = new Promise((resolve) => {
      markedContentResolve = resolve;
    });
    const pendingSseAfter = streamSseRequest(`${baseUrl}/sse-abort-after-content`, {
      body: { a: 1 },
      signal: sseAfterCtrl.signal,
      timeoutMs: 5000,
      onEvent: ({ markFirstContent }) => {
        markFirstContent();
        markedContentResolve();
      },
    });
    await Promise.all([sseAfterContentReady, markedContent]);
    sseAfterCtrl.abort("cancel after content");
    await assert.rejects(
      () => pendingSseAfter,
      (err) => {
        assert.equal(err.name, "AbortError");
        assert.equal(err.retryable, false);
        assert.equal(err.receivedAnyPayload, true);
        return true;
      },
    );
    assert.equal(getEventListeners(sseAfterCtrl.signal, "abort").length, 0);

    // 6. streamSseRequest SSE transport error before markFirstContent -> retryable=true, receivedAnyPayload=false
    await assert.rejects(
      () => streamSseRequest(`${baseUrl}/sse-drop-before-content`, { body: { a: 1 }, timeoutMs: 5000 }),
      (err) => {
        assert.equal(err.retryable, true);
        assert.equal(err.receivedAnyPayload, false);
        return true;
      },
    );

    // 7. streamSseRequest SSE transport error after markFirstContent -> retryable=false, receivedAnyPayload=true
    await assert.rejects(
      () =>
        streamSseRequest(`${baseUrl}/sse-drop-after-content`, {
          body: { a: 1 },
          timeoutMs: 5000,
          onEvent: ({ markFirstContent }) => {
            markFirstContent();
          },
        }),
      (err) => {
        assert.equal(err.retryable, false);
        assert.equal(err.receivedAnyPayload, true);
        return true;
      },
    );

    // 8. streamSseRequest non-SSE JSON fallback transport error after partial bytes -> retryable=false, receivedAnyPayload=true
    await assert.rejects(
      () => streamSseRequest(`${baseUrl}/json-fallback-drop-after-bytes`, { body: { a: 1 }, timeoutMs: 5000 }),
      (err) => {
        assert.equal(err.retryable, false);
        assert.equal(err.receivedAnyPayload, true);
        return true;
      },
    );
  } finally {
    server.close();
    server.closeAllConnections?.();
  }
});

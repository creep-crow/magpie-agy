import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseChatCompletionResponse, streamChatCompletion } from "./http-transport.mjs";
import { askMagpieModel, invokeMagpieRaw, loadSessionHistory } from "./magpie-client.mjs";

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
            content: "Hello world"
          }
        }
      ],
      usage
    },
    "openai/gpt-5",
    { ttftMs: 42, latencyMs: 128 }
  );

  assert.deepEqual(result, {
    model: "openai/gpt-5-actual",
    content: "Hello world",
    reasoning: null,
    assistantMessage: {
      role: "assistant",
      content: "Hello world"
    },
    toolCalls: [],
    finishReason: "length",
    usage,
    ttftMs: 42,
    latencyMs: 128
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
              { type: "text", text: " Part 3" }
            ]
          }
        }
      ]
    },
    "fallback/model",
    { ttftMs: 10, latencyMs: 25 }
  );

  assert.equal(result.model, "fallback/model");
  assert.equal(result.content, "Part 1 Part 2 Part 3");
  assert.deepEqual(result.assistantMessage, {
    role: "assistant",
    content: "Part 1 Part 2 Part 3"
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
            reasoning: "Fallback reasoning"
          }
        }
      ]
    },
    "test/model",
    { ttftMs: 5, latencyMs: 15 }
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
            reasoning: "Fallback reasoning"
          }
        }
      ]
    },
    "test/model",
    { ttftMs: 5, latencyMs: 15 }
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
            reasoning: 12345
          }
        }
      ]
    },
    "test/model",
    { ttftMs: 5, latencyMs: 15 }
  );
  assert.equal(withEmptyAndNonString.reasoning, null);
  assert.equal("reasoning_content" in withEmptyAndNonString.assistantMessage, false);
});

test("parseChatCompletionResponse preserves tool calls and sets assistantMessage.content appropriately", () => {
  const toolCalls = [
    {
      id: "call_1",
      type: "function",
      function: { name: "read_file", arguments: '{"path":"README.md"}' }
    }
  ];

  const toolOnly = parseChatCompletionResponse(
    {
      choices: [
        {
          finish_reason: "tool_calls",
          message: {
            content: null,
            tool_calls: toolCalls
          }
        }
      ]
    },
    "test/model",
    { ttftMs: 12, latencyMs: 20 }
  );

  assert.equal(toolOnly.content, "");
  assert.deepEqual(toolOnly.toolCalls, toolCalls);
  assert.equal(toolOnly.finishReason, "tool_calls");
  assert.deepEqual(toolOnly.assistantMessage, {
    role: "assistant",
    content: null,
    tool_calls: toolCalls
  });

  const toolWithTextAndReasoning = parseChatCompletionResponse(
    {
      choices: [
        {
          finish_reason: "tool_calls",
          message: {
            content: "Let me inspect that.",
            reasoning: "Need to read README first.",
            tool_calls: toolCalls
          }
        }
      ]
    },
    "test/model",
    { ttftMs: 15, latencyMs: 30 }
  );

  assert.deepEqual(toolWithTextAndReasoning.assistantMessage, {
    role: "assistant",
    content: "Let me inspect that.",
    reasoning_content: "Need to read README first.",
    tool_calls: toolCalls
  });
});

test("parseChatCompletionResponse handles missing choices, missing message, and nullish data", () => {
  for (const input of [null, undefined, {}, { choices: [] }, { choices: [{}] }]) {
    const result = parseChatCompletionResponse(input, "fallback/model", {
      ttftMs: 7,
      latencyMs: 9
    });
    assert.deepEqual(result, {
      model: "fallback/model",
      content: "",
      reasoning: null,
      assistantMessage: {
        role: "assistant",
        content: ""
      },
      toolCalls: [],
      finishReason: "stop",
      usage: null,
      ttftMs: 7,
      latencyMs: 9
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
          choices: [{ delta: { reasoning_content: "Think ", content: "Hi " } }]
        })}\n\n`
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
                    function: { name: "ping", arguments: '{"ok":true}' }
                  }
                ]
              }
            }
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5 }
        })}\n\n`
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
                    function: { name: "ping", arguments: '{"ok":true}' }
                  }
                ]
              }
            }
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5 }
        })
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
      timeoutMs: 5000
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
          function: { name: "ping", arguments: '{"ok":true}' }
        }
      ]
    });
    assert.equal(typeof sseResult.ttftMs, "number");
    assert.equal(typeof sseResult.latencyMs, "number");

    const jsonResult = await streamChatCompletion(`${baseUrl}/json-fallback`, {
      body: { model: "openai/gpt-5", messages: [{ role: "user", content: "hello" }] },
      timeoutMs: 5000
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
          function: { name: "ping", arguments: '{"ok":true}' }
        }
      ]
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
              usage: { prompt_tokens: 1000, completion_tokens: 500 }
            })}\n\n`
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
                  reasoning: "Quick thought"
                }
              }
            ],
            usage: { prompt_tokens: 1000, completion_tokens: 500 }
          })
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
    pricing: { prompt: 0.00001, completion: 0.00002 }
  };

  try {
    const nonStreamRes = await invokeMagpieRaw({
      config: {
        baseUrl,
        apiKey: "test-key",
        timeoutMs: 5000,
        stream: false,
        tosBlockedProviders: ["agy"]
      },
      modelId: "openai/gpt-5",
      modelMeta,
      messages: [{ role: "user", content: "hello" }],
      endpoint: "chat"
    });

    assert.equal(nonStreamRes.model, "openai/gpt-5");
    assert.equal(nonStreamRes.provider, "openai");
    assert.equal(nonStreamRes.protocolUsed, "chat");
    assert.equal(nonStreamRes.content, "JSON reply");
    assert.equal(nonStreamRes.reasoning, "Quick thought");
    assert.deepEqual(nonStreamRes.assistantMessage, {
      role: "assistant",
      content: "JSON reply",
      reasoning_content: "Quick thought"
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
        tosBlockedProviders: ["agy"]
      },
      modelId: "openai/gpt-5",
      modelMeta,
      messages: [{ role: "user", content: "hello" }],
      endpoint: "chat"
    });

    assert.equal(streamRes.model, "openai/gpt-5");
    assert.equal(streamRes.provider, "openai");
    assert.equal(streamRes.protocolUsed, "chat");
    assert.equal(streamRes.content, "Streamed reply");
    assert.equal(streamRes.reasoning, null);
    assert.deepEqual(streamRes.assistantMessage, {
      role: "assistant",
      content: "Streamed reply"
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
      function: { name: "lookup_status", arguments: '{"id":42}' }
    }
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
                tool_calls: toolCalls
              }
            }
          ],
          usage: { prompt_tokens: 100, completion_tokens: 20 }
        })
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
        tosBlockedProviders: ["agy"]
      },
      modelId: "openai/gpt-5",
      modelMeta: { id: "openai/gpt-5", owned_by: "openai" },
      messages: [{ role: "user", content: "check status" }],
      endpoint: "chat"
    });

    assert.equal(res.content, "");
    assert.equal(res.finishReason, "tool_calls");
    assert.deepEqual(res.toolCalls, toolCalls);
    assert.deepEqual(res.assistantMessage, {
      role: "assistant",
      content: null,
      tool_calls: toolCalls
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
              owned_by: "openai"
            }
          ]
        })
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
              stream: false
            }
          },
          env
        ),
      /Invalid JSON chat completion payload/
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

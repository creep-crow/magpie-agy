import { requestJson, streamSseRequest } from "./http-transport.mjs";

const ANTHROPIC_API_VERSION = "2023-06-01";
const DEFAULT_ANTHROPIC_MAX_TOKENS = 16_384;
const ANTHROPIC_EFFORT_BUDGET_MAP = {
  low: 2_048,
  medium: 8_192,
  high: 16_384,
  xhigh: 24_576,
  max: 31_999,
  ultra: 31_999
};

function extractPlainText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content == null ? "" : String(content);
  const parts = [];
  for (const p of content) {
    if (typeof p === "string") {
      parts.push(p);
    } else if (p && typeof p === "object") {
      if ((p.type === "text" || p.type === "input_text" || p.type === "output_text") && typeof p.text === "string") {
        parts.push(p.text);
      }
    }
  }
  return parts.join("\n");
}

function getImageUrlString(part) {
  if (!part || typeof part !== "object") return null;
  if (typeof part.image_url === "string") return part.image_url;
  if (part.image_url && typeof part.image_url.url === "string") return part.image_url.url;
  if (typeof part.url === "string") return part.url;
  return null;
}

function parseDataUrl(rawUrl) {
  const match = /^data:([^;,]+);base64,([\s\S]+)$/i.exec(String(rawUrl || "").trim());
  if (!match) return null;
  return {
    mediaType: match[1].trim().toLowerCase(),
    data: match[2].replace(/\s+/g, "")
  };
}

function sanitizeAnthropicToolId(rawId, fallbackIdx = 0) {
  const cleaned = String(rawId || `tool_${fallbackIdx}`)
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, "_")
    .slice(0, 64);
  return cleaned || `tool_${fallbackIdx}`;
}

/**
 * Sanitizes internal native protocol metadata and converts multimodal `role: "tool"` image attachments
 * into string tool outputs + a trailing synthetic `role: "user"` image attachment so standard
 * OpenAI `/v1/chat/completions` providers never reject array `role: "tool"` content or unknown keys.
 */
export function prepareChatMessages(messages = []) {
  const out = [];
  let i = 0;
  while (i < messages.length) {
    const m = messages[i];
    if (!m || typeof m !== "object") {
      i++;
      continue;
    }

    if (m.role === "tool") {
      const pendingMedia = [];
      while (i < messages.length && messages[i]?.role === "tool") {
        const tm = messages[i];
        let textContent = "";
        if (typeof tm.content === "string") {
          textContent = tm.content;
        } else if (Array.isArray(tm.content)) {
          const textChunks = [];
          for (const part of tm.content) {
            if (!part || typeof part !== "object") continue;
            if (part.type === "text" && typeof part.text === "string") {
              textChunks.push(part.text);
            } else if (part.type === "image_url" || part.type === "input_audio") {
              pendingMedia.push(part);
            }
          }
          textContent = textChunks.join("\n") || "[Attached multimodal tool output]";
        } else {
          textContent = String(tm.content ?? "");
        }
        out.push({
          role: "tool",
          tool_call_id: tm.tool_call_id || tm.id || "call_0",
          content: textContent
        });
        i++;
      }

      if (pendingMedia.length > 0) {
        out.push({
          role: "user",
          content: [
            { type: "text", text: "[Tool output media attachment]" },
            ...pendingMedia
          ]
        });
      }
      continue;
    }

    if (m.role === "assistant") {
      const hasTools = Array.isArray(m.tool_calls) && m.tool_calls.length > 0;
      const cleanAssistant = {
        role: "assistant",
        content: m.content ?? (hasTools ? null : "")
      };
      if (typeof m.reasoning_content === "string" && m.reasoning_content) {
        cleanAssistant.reasoning_content = m.reasoning_content;
      }
      if (hasTools) {
        cleanAssistant.tool_calls = m.tool_calls;
      }
      out.push(cleanAssistant);
      i++;
      continue;
    }

    out.push({
      role: m.role,
      content: m.content
    });
    i++;
  }
  return out;
}

/**
 * Normalizes OpenAI Responses `/v1/responses` usage into a superset carrying both native fields
 * (`input_tokens`, `output_tokens`) and OpenAI Chat fields (`prompt_tokens`, `completion_tokens`).
 */
export function normalizeResponsesUsage(rawUsage) {
  if (!rawUsage || typeof rawUsage !== "object") return null;
  const inputTokens = Number(rawUsage.input_tokens ?? rawUsage.prompt_tokens ?? 0);
  const outputTokens = Number(rawUsage.output_tokens ?? rawUsage.completion_tokens ?? 0);
  const cachedTokens = Number(
    rawUsage.input_tokens_details?.cached_tokens ??
      rawUsage.prompt_tokens_details?.cached_tokens ??
      0
  );
  const cacheWriteTokens = Number(
    rawUsage.input_tokens_details?.cache_write_tokens ??
      rawUsage.prompt_tokens_details?.cache_write_tokens ??
      0
  );
  const reasoningTokens = Number(
    rawUsage.output_tokens_details?.reasoning_tokens ??
      rawUsage.completion_tokens_details?.reasoning_tokens ??
      0
  );
  return {
    ...rawUsage,
    prompt_tokens: inputTokens,
    completion_tokens: outputTokens,
    total_tokens: Number(rawUsage.total_tokens ?? inputTokens + outputTokens),
    prompt_tokens_details: {
      cached_tokens: cachedTokens,
      cache_write_tokens: cacheWriteTokens,
      ...(rawUsage.prompt_tokens_details || {})
    },
    completion_tokens_details: {
      reasoning_tokens: reasoningTokens,
      ...(rawUsage.completion_tokens_details || {})
    }
  };
}

/**
 * Normalizes Anthropic `/v1/messages` usage where `input_tokens` represents ONLY uncached/non-written
 * tail tokens while `cache_creation_input_tokens` and `cache_read_input_tokens` are reported separately.
 */
export function normalizeAnthropicUsage(rawUsage) {
  if (!rawUsage || typeof rawUsage !== "object") return null;
  const uncachedInput = Number(rawUsage.input_tokens || 0);
  const cacheWrite = Number(rawUsage.cache_creation_input_tokens || 0);
  const cacheRead = Number(rawUsage.cache_read_input_tokens || 0);
  const totalPrompt = uncachedInput + cacheWrite + cacheRead;
  const outputTokens = Number(rawUsage.output_tokens || 0);
  const thinkingTokens = Number(rawUsage.output_tokens_details?.thinking_tokens || 0);

  return {
    ...rawUsage,
    prompt_tokens: totalPrompt,
    completion_tokens: outputTokens,
    total_tokens: totalPrompt + outputTokens,
    prompt_tokens_details: {
      cached_tokens: cacheRead,
      cache_write_tokens: cacheWrite
    },
    completion_tokens_details: {
      reasoning_tokens: thinkingTokens
    }
  };
}

function convertUserContentToResponsesParts(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return String(content ?? "");
  const parts = [];
  for (const item of content) {
    if (typeof item === "string") {
      parts.push({ type: "input_text", text: item });
      continue;
    }
    if (!item || typeof item !== "object") continue;
    if (item.type === "text" || item.type === "input_text") {
      parts.push({ type: "input_text", text: String(item.text ?? "") });
    } else if (item.type === "image_url" || item.type === "input_image") {
      const url = getImageUrlString(item);
      if (url) {
        parts.push({ type: "input_image", image_url: url });
      }
    } else if (item.type === "input_audio") {
      parts.push({ type: "input_text", text: "[Audio attachment omitted: unsupported on /v1/responses]" });
    }
  }
  return parts.length > 0 ? parts : "";
}

function convertToolsForResponses(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return null;
  const converted = [];
  for (const t of tools) {
    if (!t || typeof t !== "object") continue;
    if (t.type === "function" && t.function && typeof t.function === "object") {
      const fn = t.function;
      const flat = {
        type: "function",
        name: fn.name,
        description: fn.description || "",
        parameters:
          fn.parameters && typeof fn.parameters === "object"
            ? fn.parameters
            : { type: "object", properties: {} }
      };
      if (typeof fn.strict === "boolean") flat.strict = fn.strict;
      converted.push(flat);
    } else if (t.type === "function" && typeof t.name === "string") {
      converted.push(t);
    }
  }
  return converted.length > 0 ? converted : null;
}

function convertToolChoiceForResponses(toolChoice) {
  if (!toolChoice) return undefined;
  if (typeof toolChoice === "string") return toolChoice;
  if (toolChoice.type === "function") {
    const name = toolChoice.name || toolChoice.function?.name;
    if (name) return { type: "function", name };
  }
  return toolChoice;
}

/**
 * Builds an OpenAI `/v1/responses` request payload from OpenAI-style `messages` + `tools`,
 * preserving `_nativeResponsesItems` (`reasoning` + `encrypted_content` + `function_call` + `message`)
 * across stateless multi-step tool loops and resumable sessions.
 */
export function buildResponsesRequestBody({
  modelId,
  messages = [],
  tools,
  toolChoice,
  effort,
  serviceTier,
  maxTokens,
  temperature,
  responseFormat,
  stream = true
}) {
  const instructionChunks = [];
  const input = [];

  let i = 0;
  while (i < messages.length) {
    const m = messages[i];
    if (!m || typeof m !== "object") {
      i++;
      continue;
    }

    if (m.role === "system" || m.role === "developer") {
      const sysText = extractPlainText(m.content).trim();
      if (sysText) instructionChunks.push(sysText);
      i++;
      continue;
    }

    if (m.role === "user") {
      input.push({
        role: "user",
        content: convertUserContentToResponsesParts(m.content)
      });
      i++;
      continue;
    }

    if (m.role === "assistant") {
      if (Array.isArray(m._nativeResponsesItems) && m._nativeResponsesItems.length > 0) {
        for (const item of m._nativeResponsesItems) {
          if (item && typeof item === "object") {
            input.push(item);
          }
        }
      } else {
        const txt = extractPlainText(m.content);
        if (txt) {
          input.push({
            role: "assistant",
            content: [{ type: "output_text", text: txt }]
          });
        }
        if (Array.isArray(m.tool_calls)) {
          for (const tc of m.tool_calls) {
            if (!tc) continue;
            input.push({
              type: "function_call",
              call_id: tc.id || "call_0",
              name: tc.function?.name || tc.name || "unknown",
              arguments:
                typeof tc.function?.arguments === "string"
                  ? tc.function.arguments
                  : JSON.stringify(tc.function?.arguments || {})
            });
          }
        }
      }
      i++;
      continue;
    }

    if (m.role === "tool") {
      const pendingImages = [];
      while (i < messages.length && messages[i]?.role === "tool") {
        const tm = messages[i];
        const callId = tm.tool_call_id || tm.id || "call_0";
        let outputText = "";
        if (typeof tm.content === "string") {
          outputText = tm.content;
        } else if (Array.isArray(tm.content)) {
          const textParts = [];
          for (const part of tm.content) {
            if (!part || typeof part !== "object") continue;
            if (part.type === "text" || part.type === "input_text") {
              if (part.text) textParts.push(String(part.text));
            } else if (part.type === "image_url" || part.type === "input_image") {
              const url = getImageUrlString(part);
              if (url) pendingImages.push({ type: "input_image", image_url: url });
            }
          }
          outputText = textParts.join("\n") || "[Attached image output]";
        } else {
          outputText = String(tm.content ?? "");
        }

        input.push({
          type: "function_call_output",
          call_id: callId,
          output: outputText
        });
        i++;
      }

      if (pendingImages.length > 0) {
        input.push({
          role: "user",
          content: [
            { type: "input_text", text: "[Tool output image attachment]" },
            ...pendingImages
          ]
        });
      }
      continue;
    }

    i++;
  }

  const body = {
    model: modelId,
    include: ["reasoning.encrypted_content"],
    input
  };

  if (instructionChunks.length > 0) {
    body.instructions = instructionChunks.join("\n\n");
  }

  const flatTools = convertToolsForResponses(tools);
  if (flatTools) {
    body.tools = flatTools;
    const mappedChoice = convertToolChoiceForResponses(toolChoice);
    if (mappedChoice !== undefined) body.tool_choice = mappedChoice;
  }

  // Strictly leave native default reasoning effort untouched unless explicitly requested
  if (effort) {
    body.reasoning = { effort, summary: "auto" };
  }
  // Strictly leave standard 1x service tier untouched unless explicitly requested
  if (serviceTier) {
    body.service_tier = serviceTier;
  }
  if (Number.isFinite(maxTokens) && maxTokens > 0) {
    body.max_output_tokens = Math.round(maxTokens);
  }
  if (Number.isFinite(temperature)) {
    body.temperature = temperature;
  }
  if (responseFormat === "json") {
    body.text = { format: { type: "json_object" } };
  }
  if (stream) {
    body.stream = true;
  }

  return body;
}

function finalizeResponsesTurn(responseObj, fallbackState, modelId) {
  const outputItems =
    Array.isArray(responseObj?.output) && responseObj.output.length > 0
      ? responseObj.output
      : fallbackState.itemsByIndex.filter(Boolean);

  const textChunks = [];
  const reasoningChunks = [];
  const toolCalls = [];
  const serializableItems = [];

  for (const item of outputItems) {
    if (!item || typeof item !== "object") continue;

    if (item.type === "message") {
      serializableItems.push(item);
      if (Array.isArray(item.content)) {
        for (const c of item.content) {
          if ((c?.type === "output_text" || c?.type === "text") && typeof c.text === "string") {
            textChunks.push(c.text);
          }
        }
      }
    } else if (item.type === "reasoning") {
      serializableItems.push(item);
      if (Array.isArray(item.summary)) {
        for (const s of item.summary) {
          if (typeof s?.text === "string" && s.text) reasoningChunks.push(s.text);
        }
      }
      if (Array.isArray(item.content)) {
        for (const c of item.content) {
          if (typeof c?.text === "string" && c.text) reasoningChunks.push(c.text);
        }
      }
    } else if (item.type === "function_call") {
      const argsStr =
        typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments || {});
      const callId = item.call_id || item.id || `call_${toolCalls.length}`;
      serializableItems.push({
        ...item,
        call_id: callId,
        arguments: argsStr
      });
      toolCalls.push({
        id: callId,
        type: "function",
        function: {
          name: item.name || "unknown",
          arguments: argsStr
        }
      });
    } else {
      serializableItems.push(item);
    }
  }

  const content =
    textChunks.length > 0
      ? textChunks.join("")
      : typeof responseObj?.output_text === "string" && responseObj.output_text
        ? responseObj.output_text
        : fallbackState.streamedTextParts.join("");

  const reasoningJoined =
    reasoningChunks.length > 0
      ? reasoningChunks.join("\n")
      : fallbackState.streamedReasoningParts.join("");
  const reasoning = reasoningJoined ? reasoningJoined : null;

  const status = responseObj?.status || fallbackState.status || "completed";
  const finishReason =
    toolCalls.length > 0
      ? "tool_calls"
      : status === "incomplete"
        ? "length"
        : "stop";

  const assistantMessage = {
    role: "assistant",
    content: content || (toolCalls.length > 0 ? null : ""),
    ...(reasoning ? { reasoning_content: reasoning } : {}),
    ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
    ...(serializableItems.length > 0 ? { _nativeResponsesItems: serializableItems } : {})
  };

  return {
    model: responseObj?.model || fallbackState.model || modelId,
    content,
    reasoning,
    assistantMessage,
    toolCalls,
    finishReason,
    usage: normalizeResponsesUsage(responseObj?.usage || fallbackState.usage)
  };
}

/**
 * Executes a native `/v1/responses` turn over SSE (or JSON when `cfg.stream === false`).
 */
export async function invokeResponsesEndpoint({
  cfg,
  modelId,
  messages,
  tools,
  toolChoice,
  effort,
  serviceTier,
  maxTokens,
  temperature,
  responseFormat,
  signal,
  startedAt = Date.now()
}) {
  const url = `${cfg.baseUrl}/v1/responses`;
  const headers = cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {};
  const stream = cfg.stream !== false;

  const body = buildResponsesRequestBody({
    modelId,
    messages,
    tools,
    toolChoice,
    effort,
    serviceTier,
    maxTokens,
    temperature,
    responseFormat,
    stream
  });

  if (!stream) {
    const data = await requestJson(url, {
      method: "POST",
      headers,
      body,
      timeoutMs: cfg.timeoutMs,
      signal
    });
    const latencyMs = Date.now() - startedAt;
    const parsed = finalizeResponsesTurn(
      data,
      { itemsByIndex: [], streamedTextParts: [], streamedReasoningParts: [], model: modelId, usage: null, status: null },
      modelId
    );
    return { ...parsed, ttftMs: latencyMs, latencyMs };
  }

  const state = {
    model: modelId,
    status: "completed",
    usage: null,
    completedResponse: null,
    itemsByIndex: [],
    argDeltasByIndex: new Map(),
    streamedTextParts: [],
    streamedReasoningParts: []
  };

  const sseRes = await streamSseRequest(url, {
    method: "POST",
    headers,
    body,
    startedAt,
    timeoutMs: cfg.timeoutMs,
    firstByteTimeoutMs: Math.min(cfg.timeoutMs, 120_000),
    signal,
    onEvent: ({ event, data: evt, done, markFirstContent }) => {
      if (done || !evt || typeof evt !== "object") return;
      const type = evt.type || event;

      if (type === "error" || evt.error) {
        const eObj = evt.error || evt;
        const err = new Error(`Responses stream error: ${eObj.message || JSON.stringify(eObj)}`);
        err.retryable = false;
        throw err;
      }

      if (type === "response.failed") {
        const failErr = evt.response?.error || evt;
        const err = new Error(`Responses failed: ${failErr.message || JSON.stringify(failErr)}`);
        err.retryable = false;
        throw err;
      }

      if (type === "response.created" || type === "response.in_progress") {
        if (evt.response?.model) state.model = evt.response.model;
        return;
      }

      if (type === "response.output_item.added") {
        const idx = evt.output_index ?? state.itemsByIndex.length;
        if (evt.item) {
          state.itemsByIndex[idx] = structuredClone(evt.item);
          if (evt.item.type === "function_call") markFirstContent();
        }
        return;
      }

      if (type === "response.output_text.delta") {
        if (typeof evt.delta === "string" && evt.delta) {
          markFirstContent();
          state.streamedTextParts.push(evt.delta);
        }
        return;
      }

      if (type === "response.reasoning_summary_text.delta" || type === "response.reasoning_text.delta") {
        if (typeof evt.delta === "string" && evt.delta) {
          markFirstContent();
          state.streamedReasoningParts.push(evt.delta);
        }
        return;
      }

      if (type === "response.function_call_arguments.delta") {
        if (typeof evt.delta === "string" && evt.delta) {
          markFirstContent();
          const idx = evt.output_index ?? 0;
          state.argDeltasByIndex.set(idx, (state.argDeltasByIndex.get(idx) || "") + evt.delta);
        }
        return;
      }

      if (type === "response.output_item.done") {
        const idx = evt.output_index ?? state.itemsByIndex.length;
        if (evt.item) {
          const itemCopy = structuredClone(evt.item);
          if (itemCopy.type === "function_call" && !itemCopy.arguments && state.argDeltasByIndex.has(idx)) {
            itemCopy.arguments = state.argDeltasByIndex.get(idx);
          }
          state.itemsByIndex[idx] = itemCopy;
        }
        return;
      }

      if (type === "response.completed" || type === "response.incomplete" || type === "response.done") {
        if (evt.response) {
          state.completedResponse = evt.response;
          if (evt.response.model) state.model = evt.response.model;
          if (evt.response.status) state.status = evt.response.status;
          if (evt.response.usage) state.usage = evt.response.usage;
        }
      }
    }
  });

  if (!sseRes.isSse) {
    const parsed = finalizeResponsesTurn(sseRes.json, state, modelId);
    return { ...parsed, ttftMs: sseRes.ttftMs, latencyMs: sseRes.latencyMs };
  }

  // Fill any partial function_call arguments if output_item.done was omitted by a proxy
  for (const [idx, partialArgs] of state.argDeltasByIndex.entries()) {
    const it = state.itemsByIndex[idx];
    if (it && it.type === "function_call" && !it.arguments) {
      it.arguments = partialArgs;
    }
  }

  const parsed = finalizeResponsesTurn(state.completedResponse, state, modelId);
  return {
    ...parsed,
    ttftMs: sseRes.ttftMs,
    latencyMs: sseRes.latencyMs
  };
}

function convertPartsToAnthropicBlocks(content) {
  if (typeof content === "string") {
    return content ? [{ type: "text", text: content }] : [{ type: "text", text: "(empty)" }];
  }
  if (!Array.isArray(content)) {
    const str = String(content ?? "");
    return [{ type: "text", text: str || "(empty)" }];
  }

  const blocks = [];
  for (const part of content) {
    if (typeof part === "string") {
      if (part) blocks.push({ type: "text", text: part });
      continue;
    }
    if (!part || typeof part !== "object") continue;

    if (part.type === "text" || part.type === "input_text") {
      if (part.text) blocks.push({ type: "text", text: String(part.text) });
    } else if (part.type === "image_url" || part.type === "input_image") {
      const rawUrl = getImageUrlString(part);
      if (!rawUrl) continue;
      const parsedData = parseDataUrl(rawUrl);
      if (parsedData) {
        blocks.push({
          type: "image",
          source: {
            type: "base64",
            media_type: parsedData.mediaType,
            data: parsedData.data
          }
        });
      } else if (/^https?:\/\//i.test(rawUrl)) {
        blocks.push({
          type: "image",
          source: {
            type: "url",
            url: rawUrl
          }
        });
      }
    } else if (part.type === "input_audio") {
      blocks.push({ type: "text", text: "[Audio attachment omitted: unsupported on /v1/messages]" });
    }
  }

  return blocks.length > 0 ? blocks : [{ type: "text", text: "(empty)" }];
}

function convertToolContentToAnthropicResultContent(content) {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return String(content ?? "");
  }
  const blocks = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    if (part.type === "text" || part.type === "input_text") {
      if (part.text) blocks.push({ type: "text", text: String(part.text) });
    } else if (part.type === "image_url" || part.type === "input_image") {
      const rawUrl = getImageUrlString(part);
      const parsedData = rawUrl ? parseDataUrl(rawUrl) : null;
      if (parsedData) {
        blocks.push({
          type: "image",
          source: {
            type: "base64",
            media_type: parsedData.mediaType,
            data: parsedData.data
          }
        });
      } else if (rawUrl && /^https?:\/\//i.test(rawUrl)) {
        blocks.push({
          type: "image",
          source: {
            type: "url",
            url: rawUrl
          }
        });
      }
    }
  }
  return blocks.length > 0 ? blocks : "";
}

function sanitizeStoredAnthropicBlock(b, fallbackIdx = 0) {
  if (!b || typeof b !== "object") return null;
  if (b.type === "thinking") {
    if (!b.signature) return null;
    return {
      type: "thinking",
      thinking: typeof b.thinking === "string" ? b.thinking : "",
      signature: String(b.signature)
    };
  }
  if (b.type === "redacted_thinking") {
    if (!b.data) return null;
    return {
      type: "redacted_thinking",
      data: String(b.data)
    };
  }
  if (b.type === "text") {
    if (!b.text) return null;
    return {
      type: "text",
      text: String(b.text)
    };
  }
  if (b.type === "tool_use") {
    return {
      type: "tool_use",
      id: sanitizeAnthropicToolId(b.id, fallbackIdx),
      name: String(b.name || "unknown"),
      input: b.input && typeof b.input === "object" && !Array.isArray(b.input) ? b.input : {}
    };
  }
  return null;
}

function pushMergedAnthropicMessage(outList, role, blocks) {
  if (!Array.isArray(blocks) || blocks.length === 0) return;
  const prev = outList[outList.length - 1];
  if (prev && prev.role === role) {
    prev.content.push(...blocks);
  } else {
    outList.push({ role, content: [...blocks] });
  }
}

/**
 * Builds an Anthropic `/v1/messages` request payload with ephemeral prompt-cache breakpoints on:
 * 1) `system` block, 2) last tool in `tools`, and 3) rolling latest `tool_result` block.
 * Preserves `_nativeAnthropicBlocks` (`thinking` + `signature`, `redacted_thinking`, `tool_use`)
 * and NEVER attaches explicit `thinking` config unless `effort` was explicitly requested.
 */
export function buildAnthropicMessagesBody({
  modelId,
  modelMeta,
  messages = [],
  tools,
  toolChoice,
  effort,
  maxTokens,
  temperature,
  responseFormat,
  stream = true
}) {
  const systemTexts = [];
  const anthropicMessages = [];
  let latestToolResultRef = null;

  let i = 0;
  while (i < messages.length) {
    const m = messages[i];
    if (!m || typeof m !== "object") {
      i++;
      continue;
    }

    if (m.role === "system" || m.role === "developer") {
      const txt = extractPlainText(m.content).trim();
      if (txt) systemTexts.push(txt);
      i++;
      continue;
    }

    if (m.role === "user") {
      const userBlocks = convertPartsToAnthropicBlocks(m.content);
      pushMergedAnthropicMessage(anthropicMessages, "user", userBlocks);
      i++;
      continue;
    }

    if (m.role === "assistant") {
      const assistantBlocks = [];
      if (Array.isArray(m._nativeAnthropicBlocks) && m._nativeAnthropicBlocks.length > 0) {
        m._nativeAnthropicBlocks.forEach((blk, idx) => {
          const clean = sanitizeStoredAnthropicBlock(blk, idx);
          if (clean) assistantBlocks.push(clean);
        });
      } else {
        const txt = extractPlainText(m.content);
        if (txt) {
          assistantBlocks.push({ type: "text", text: txt });
        }
        if (Array.isArray(m.tool_calls)) {
          m.tool_calls.forEach((tc, idx) => {
            if (!tc) return;
            let parsedInput = {};
            if (tc.function?.arguments && typeof tc.function.arguments === "string") {
              try {
                const candidate = JSON.parse(tc.function.arguments);
                if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
                  parsedInput = candidate;
                }
              } catch {
                parsedInput = {};
              }
            } else if (tc.function?.arguments && typeof tc.function.arguments === "object") {
              parsedInput = tc.function.arguments;
            }
            assistantBlocks.push({
              type: "tool_use",
              id: sanitizeAnthropicToolId(tc.id, idx),
              name: tc.function?.name || tc.name || "unknown",
              input: parsedInput
            });
          });
        }
      }

      if (assistantBlocks.length > 0) {
        pushMergedAnthropicMessage(anthropicMessages, "assistant", assistantBlocks);
      }
      i++;
      continue;
    }

    if (m.role === "tool") {
      const toolResultBlocks = [];
      while (i < messages.length && messages[i]?.role === "tool") {
        const tm = messages[i];
        const trBlock = {
          type: "tool_result",
          tool_use_id: sanitizeAnthropicToolId(tm.tool_call_id || tm.id, toolResultBlocks.length),
          content: convertToolContentToAnthropicResultContent(tm.content)
        };
        toolResultBlocks.push(trBlock);
        latestToolResultRef = trBlock;
        i++;
      }
      pushMergedAnthropicMessage(anthropicMessages, "user", toolResultBlocks);
      continue;
    }

    i++;
  }

  if (responseFormat === "json") {
    systemTexts.push("Respond strictly with a valid JSON object.");
  }

  // Rolling prompt-cache breakpoint on ONLY the latest tool_result block
  if (latestToolResultRef) {
    latestToolResultRef.cache_control = { type: "ephemeral" };
  }

  const maxModelOutput = Number(modelMeta?.max_output_tokens) || 64_000;
  let resolvedMaxTokens =
    Number.isFinite(maxTokens) && maxTokens > 0
      ? Math.min(maxModelOutput, Math.round(maxTokens))
      : Math.min(maxModelOutput, DEFAULT_ANTHROPIC_MAX_TOKENS);

  let thinkingConfig = null;
  if (effort) {
    const budget = ANTHROPIC_EFFORT_BUDGET_MAP[effort] || 8_192;
    if (resolvedMaxTokens <= budget) {
      resolvedMaxTokens = Math.min(maxModelOutput, budget + 4_096);
    }
    if (resolvedMaxTokens > budget && budget >= 1_024) {
      thinkingConfig = { type: "enabled", budget_tokens: budget };
    }
  }

  const body = {
    model: modelId,
    max_tokens: resolvedMaxTokens,
    messages: anthropicMessages
  };

  if (systemTexts.length > 0) {
    body.system = [
      {
        type: "text",
        text: systemTexts.join("\n\n"),
        cache_control: { type: "ephemeral" }
      }
    ];
  }

  if (Array.isArray(tools) && tools.length > 0) {
    const convertedTools = [];
    for (const t of tools) {
      if (!t || typeof t !== "object") continue;
      const fn = t.type === "function" && t.function ? t.function : t;
      if (!fn?.name) continue;
      convertedTools.push({
        name: fn.name,
        description: fn.description || "",
        input_schema:
          fn.parameters && typeof fn.parameters === "object"
            ? fn.parameters
            : fn.input_schema && typeof fn.input_schema === "object"
              ? fn.input_schema
              : { type: "object", properties: {} }
      });
    }
    if (convertedTools.length > 0) {
      convertedTools[convertedTools.length - 1].cache_control = { type: "ephemeral" };
      body.tools = convertedTools;

      if (toolChoice && !thinkingConfig) {
        if (toolChoice === "auto") body.tool_choice = { type: "auto" };
        else if (toolChoice === "required") body.tool_choice = { type: "any" };
        else if (toolChoice === "none") body.tool_choice = { type: "none" };
        else if (toolChoice.type === "function") {
          const name = toolChoice.function?.name || toolChoice.name;
          if (name) body.tool_choice = { type: "tool", name };
        }
      }
    }
  }

  if (thinkingConfig) {
    body.thinking = thinkingConfig;
  } else if (Number.isFinite(temperature)) {
    body.temperature = temperature;
  }

  if (stream) {
    body.stream = true;
  }

  return body;
}

function finalizeAnthropicTurn({ blocks, model, stopReason, rawUsage }, fallbackModelId) {
  const cleanBlocks = [];
  const textParts = [];
  const thinkingParts = [];
  const toolCalls = [];

  for (let idx = 0; idx < blocks.length; idx++) {
    const b = blocks[idx];
    if (!b || typeof b !== "object") continue;

    if (b.type === "thinking") {
      const thinkText = typeof b.thinking === "string" ? b.thinking : "";
      if (thinkText) thinkingParts.push(thinkText);
      if (b.signature) {
        cleanBlocks.push({
          type: "thinking",
          thinking: thinkText,
          signature: String(b.signature)
        });
      }
    } else if (b.type === "redacted_thinking") {
      if (b.data) {
        cleanBlocks.push({
          type: "redacted_thinking",
          data: String(b.data)
        });
      }
    } else if (b.type === "text") {
      const txt = typeof b.text === "string" ? b.text : "";
      if (txt) {
        textParts.push(txt);
        cleanBlocks.push({ type: "text", text: txt });
      }
    } else if (b.type === "tool_use") {
      let inputObj = b.input && typeof b.input === "object" && !Array.isArray(b.input) ? b.input : {};
      if (typeof b._partialJson === "string" && b._partialJson.trim() !== "") {
        try {
          const parsed = JSON.parse(b._partialJson);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            inputObj = parsed;
          }
        } catch {
          // keep fallback object if malformed
        }
      }
      const id = sanitizeAnthropicToolId(b.id, toolCalls.length);
      const name = String(b.name || "unknown");
      cleanBlocks.push({
        type: "tool_use",
        id,
        name,
        input: inputObj
      });
      toolCalls.push({
        id,
        type: "function",
        function: {
          name,
          arguments: JSON.stringify(inputObj)
        }
      });
    }
  }

  const content = textParts.join("");
  const reasoning = thinkingParts.length > 0 ? thinkingParts.join("\n") : null;
  const finishReason =
    stopReason === "tool_use" || toolCalls.length > 0
      ? "tool_calls"
      : stopReason === "max_tokens"
        ? "length"
        : "stop";

  const assistantMessage = {
    role: "assistant",
    content: content || (toolCalls.length > 0 ? null : ""),
    ...(reasoning ? { reasoning_content: reasoning } : {}),
    ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
    ...(cleanBlocks.length > 0 ? { _nativeAnthropicBlocks: cleanBlocks } : {})
  };

  return {
    model: model || fallbackModelId,
    content,
    reasoning,
    assistantMessage,
    toolCalls,
    finishReason,
    usage: normalizeAnthropicUsage(rawUsage)
  };
}

/**
 * Executes a native Anthropic `/v1/messages` turn over SSE (or JSON when `cfg.stream === false`).
 */
export async function invokeAnthropicMessagesEndpoint({
  cfg,
  modelId,
  modelMeta,
  messages,
  tools,
  toolChoice,
  effort,
  maxTokens,
  temperature,
  responseFormat,
  signal,
  startedAt = Date.now()
}) {
  const url = `${cfg.baseUrl}/v1/messages`;
  const headers = {
    ...(cfg.apiKey ? { "x-api-key": cfg.apiKey, Authorization: `Bearer ${cfg.apiKey}` } : {}),
    "anthropic-version": ANTHROPIC_API_VERSION
  };
  const stream = cfg.stream !== false;

  const body = buildAnthropicMessagesBody({
    modelId,
    modelMeta,
    messages,
    tools,
    toolChoice,
    effort,
    maxTokens,
    temperature,
    responseFormat,
    stream
  });

  if (!stream) {
    const data = await requestJson(url, {
      method: "POST",
      headers,
      body,
      timeoutMs: cfg.timeoutMs,
      signal
    });
    const latencyMs = Date.now() - startedAt;
    const parsed = finalizeAnthropicTurn(
      {
        blocks: Array.isArray(data?.content) ? data.content : [],
        model: data?.model || modelId,
        stopReason: data?.stop_reason || "end_turn",
        rawUsage: data?.usage || null
      },
      modelId
    );
    return { ...parsed, ttftMs: latencyMs, latencyMs };
  }

  let resolvedModel = modelId;
  let stopReason = "end_turn";
  let mergedUsage = null;
  const blocks = [];

  const sseRes = await streamSseRequest(url, {
    method: "POST",
    headers,
    body,
    startedAt,
    timeoutMs: cfg.timeoutMs,
    firstByteTimeoutMs: Math.min(cfg.timeoutMs, 120_000),
    signal,
    onEvent: ({ event, data: evt, done, markFirstContent }) => {
      if (done || !evt || typeof evt !== "object") return;
      const type = evt.type || event;

      if (type === "error" || evt.error) {
        const errPayload = evt.error || evt;
        const err = new Error(`Anthropic stream error: ${errPayload.message || JSON.stringify(errPayload)}`);
        err.retryable = errPayload.type === "overloaded_error" || errPayload.type === "rate_limit_error";
        throw err;
      }

      if (type === "message_start") {
        const msg = evt.message || {};
        if (msg.model) resolvedModel = msg.model;
        if (msg.stop_reason) stopReason = msg.stop_reason;
        if (msg.usage) mergedUsage = { ...(mergedUsage || {}), ...msg.usage };
        return;
      }

      if (type === "content_block_start") {
        const idx = evt.index ?? blocks.length;
        const cb = evt.content_block || {};
        blocks[idx] = {
          ...structuredClone(cb),
          _partialJson: ""
        };
        if (cb.type === "tool_use" || cb.type === "text" || cb.type === "thinking") {
          markFirstContent();
        }
        return;
      }

      if (type === "content_block_delta") {
        const idx = evt.index ?? 0;
        if (!blocks[idx]) {
          blocks[idx] = { type: "text", text: "", _partialJson: "" };
        }
        const blk = blocks[idx];
        const delta = evt.delta || {};
        if (delta.type === "text_delta" && typeof delta.text === "string") {
          markFirstContent();
          blk.text = (blk.text || "") + delta.text;
        } else if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
          markFirstContent();
          blk.type = "thinking";
          blk.thinking = (blk.thinking || "") + delta.thinking;
        } else if (delta.type === "signature_delta" && typeof delta.signature === "string") {
          blk.signature = (blk.signature || "") + delta.signature;
        } else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
          markFirstContent();
          blk._partialJson = (blk._partialJson || "") + delta.partial_json;
        }
        return;
      }

      if (type === "message_delta") {
        if (evt.delta?.stop_reason) stopReason = evt.delta.stop_reason;
        if (evt.usage) mergedUsage = { ...(mergedUsage || {}), ...evt.usage };
      }
    }
  });

  if (!sseRes.isSse) {
    const data = sseRes.json || {};
    const parsed = finalizeAnthropicTurn(
      {
        blocks: Array.isArray(data.content) ? data.content : [],
        model: data.model || modelId,
        stopReason: data.stop_reason || "end_turn",
        rawUsage: data.usage || null
      },
      modelId
    );
    return { ...parsed, ttftMs: sseRes.ttftMs, latencyMs: sseRes.latencyMs };
  }

  const parsed = finalizeAnthropicTurn(
    {
      blocks,
      model: resolvedModel,
      stopReason,
      rawUsage: mergedUsage
    },
    modelId
  );

  return {
    ...parsed,
    ttftMs: sseRes.ttftMs,
    latencyMs: sseRes.latencyMs
  };
}

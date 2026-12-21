import http from "node:http";
import https from "node:https";
import { StringDecoder } from "node:string_decoder";
import { validateGatewayUrl } from "./config.mjs";
import { mergeStreamUsage, normalizeChatUsage } from "./usage-accounting.mjs";

const httpAgent = new http.Agent({
  keepAlive: true,
  keepAliveMsecs: 60_000,
  maxSockets: 32,
  maxFreeSockets: 16,
  scheduling: "lifo",
});

const httpsAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 60_000,
  maxSockets: 32,
  maxFreeSockets: 16,
  scheduling: "lifo",
});

function pickTransport(parsedUrl) {
  return parsedUrl.protocol === "https:" ? { mod: https, agent: httpsAgent } : { mod: http, agent: httpAgent };
}

function tuneSocket(socket) {
  // Disable Nagle's algorithm so small JSON/SSE packets on 127.0.0.1 have ~0ms ACK delay
  socket.setNoDelay(true);
  socket.setKeepAlive(true, 30_000);
}

export function makeHttpError(status, message, url) {
  const err = new Error(`HTTP ${status} (${url}): ${String(message || "").slice(0, 600)}`);
  err.status = status;
  err.retryable = status === 408 || status === 429 || status >= 500;
  err.receivedAnyPayload = false;
  return err;
}

function makeAbortError(signal) {
  const reason = signal?.reason;
  const message =
    reason instanceof Error
      ? reason.message
      : typeof reason === "string" && reason
        ? reason
        : "The operation was aborted";
  const err = new Error(message);
  err.name = "AbortError";
  err.code = "ABORT_ERR";
  err.retryable = false;
  err.receivedAnyPayload = false;
  if (reason !== undefined) {
    err.cause = reason;
  }
  return err;
}

/**
 * Fast pooled HTTP/HTTPS JSON request with TCP_NODELAY and keep-alive reuse.
 */
export function requestJson(rawUrl, options = {}) {
  let parsedUrl;
  try {
    parsedUrl = validateGatewayUrl(rawUrl, options.env || process.env);
  } catch (err) {
    return Promise.reject(err);
  }
  const signal = options.signal || null;
  if (signal?.aborted) {
    return Promise.reject(makeAbortError(signal));
  }
  const { mod, agent } = pickTransport(parsedUrl);
  const method = options.method || "GET";
  const payloadBuf =
    options.body !== undefined
      ? Buffer.from(typeof options.body === "string" ? options.body : JSON.stringify(options.body), "utf8")
      : null;
  const timeoutMs = options.timeoutMs || 30_000;

  const headers = {
    Accept: "application/json",
    Connection: "keep-alive",
    ...(options.headers || {}),
  };
  if (payloadBuf) {
    headers["Content-Type"] = headers["Content-Type"] || "application/json";
    headers["Content-Length"] = payloadBuf.length;
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let activeRes = null;
    let onAbort = null;
    let timer = null;

    const cleanup = () => {
      clearTimeout(timer);
      if (signal && onAbort) {
        signal.removeEventListener("abort", onAbort);
        onAbort = null;
      }
    };

    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const req = mod.request(parsedUrl, { method, headers, agent }, (res) => {
      activeRes = res;
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        if (settled) return;
        settled = true;
        cleanup();
        const text = Buffer.concat(chunks).toString("utf8");
        if (res.statusCode < 200 || res.statusCode >= 300) {
          reject(makeHttpError(res.statusCode, text, rawUrl));
          return;
        }
        try {
          resolve(text ? JSON.parse(text) : {});
        } catch (parseErr) {
          reject(new Error(`Invalid JSON from ${rawUrl}: ${parseErr.message}`));
        }
      });
      res.on("error", finishErr);
    });

    req.on("socket", tuneSocket);
    req.on("error", (err) => {
      if (err?.name === "AbortError" || signal?.aborted) {
        const abortErr = err?.name === "AbortError" ? err : makeAbortError(signal);
        abortErr.retryable = false;
        abortErr.receivedAnyPayload = false;
        finishErr(abortErr);
        return;
      }
      err.retryable = true;
      err.receivedAnyPayload = false;
      finishErr(err);
    });

    timer = setTimeout(() => {
      const err = new Error(`Request timed out after ${timeoutMs}ms (${rawUrl})`);
      err.retryable = true;
      err.receivedAnyPayload = false;
      req.destroy(err);
      finishErr(err);
    }, timeoutMs);
    timer.unref?.();

    if (signal) {
      onAbort = () => {
        const err = makeAbortError(signal);
        finishErr(err);
        if (activeRes && !activeRes.destroyed) {
          activeRes.destroy();
        }
        if (!req.destroyed) {
          req.destroy();
        }
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    if (payloadBuf) req.write(payloadBuf);
    req.end();
  });
}

/**
 * Generic pooled HTTP/HTTPS Server-Sent Events (SSE) request helper.
 * Parses standard `event:` + `data:` blocks incrementally and supports automatic non-SSE JSON fallback
 * if an upstream ignores `stream: true` and responds with `application/json`.
 */
export function streamSseRequest(rawUrl, options = {}) {
  let parsedUrl;
  try {
    parsedUrl = validateGatewayUrl(rawUrl, options.env || process.env);
  } catch (err) {
    return Promise.reject(err);
  }
  const signal = options.signal || null;
  if (signal?.aborted) {
    return Promise.reject(makeAbortError(signal));
  }
  const { mod, agent } = pickTransport(parsedUrl);
  const method = options.method || "POST";
  const startedAt = options.startedAt || Date.now();
  const timeoutMs = options.timeoutMs || 180_000;
  const firstByteTimeoutMs = Math.min(timeoutMs, options.firstByteTimeoutMs || 60_000);
  const onEvent = typeof options.onEvent === "function" ? options.onEvent : null;

  const payloadBuf =
    options.body !== undefined
      ? Buffer.isBuffer(options.body)
        ? options.body
        : Buffer.from(typeof options.body === "string" ? options.body : JSON.stringify(options.body), "utf8")
      : null;

  const headers = {
    Accept: "text/event-stream, application/json",
    Connection: "keep-alive",
    ...(payloadBuf ? { "Content-Type": "application/json" } : {}),
    ...(options.headers || {}),
    ...(payloadBuf ? { "Content-Length": payloadBuf.length } : {}),
  };

  return new Promise((resolve, reject) => {
    let settled = false;
    let receivedAnyBytes = false;
    let streamedContent = false;
    let firstByteAt = null;
    let firstContentAt = null;
    let activeRes = null;
    let onAbort = null;
    let firstByteTimer = null;
    let overallTimer = null;

    const cleanup = () => {
      clearTimeout(overallTimer);
      clearTimeout(firstByteTimer);
      if (signal && onAbort) {
        signal.removeEventListener("abort", onAbort);
        onAbort = null;
      }
    };

    const markFirstContent = () => {
      streamedContent = true;
      if (!firstContentAt) firstContentAt = Date.now();
    };

    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err && typeof err === "object" && err.receivedAnyPayload === undefined) {
        err.receivedAnyPayload = streamedContent;
      }
      reject(err);
    };

    const req = mod.request(parsedUrl, { method, headers, agent }, (res) => {
      activeRes = res;
      if (res.statusCode < 200 || res.statusCode >= 300) {
        const errChunks = [];
        res.on("data", (c) => errChunks.push(c));
        res.on("end", () => {
          const errBody = Buffer.concat(errChunks).toString("utf8");
          finishErr(makeHttpError(res.statusCode, errBody, rawUrl));
        });
        res.on("error", finishErr);
        return;
      }

      const contentType = String(res.headers["content-type"] || "").toLowerCase();

      // Non-SSE JSON fallback if upstream returned application/json despite stream=true
      if (!contentType.includes("text/event-stream")) {
        const rawChunks = [];
        res.on("data", (c) => {
          if (!receivedAnyBytes) {
            receivedAnyBytes = true;
            firstByteAt = Date.now();
            clearTimeout(firstByteTimer);
          }
          rawChunks.push(c);
        });
        res.on("end", () => {
          if (settled) return;
          settled = true;
          cleanup();
          const now = Date.now();
          const rawText = Buffer.concat(rawChunks).toString("utf8");
          try {
            const json = rawText ? JSON.parse(rawText) : {};
            resolve({
              isSse: false,
              json,
              eventCount: 0,
              statusCode: res.statusCode,
              headers: res.headers,
              ttftMs: (firstByteAt || now) - startedAt,
              latencyMs: now - startedAt,
            });
          } catch (parseErr) {
            reject(new Error(`Invalid JSON completion from ${rawUrl}: ${parseErr.message}`));
          }
        });
        res.on("error", (err) => {
          if (err?.name === "AbortError" || signal?.aborted) {
            const abortErr = err?.name === "AbortError" ? err : makeAbortError(signal);
            abortErr.retryable = false;
            abortErr.receivedAnyPayload = receivedAnyBytes;
            finishErr(abortErr);
            return;
          }
          err.retryable = !receivedAnyBytes;
          err.receivedAnyPayload = receivedAnyBytes;
          finishErr(err);
        });
        return;
      }

      // Incremental WHATWG SSE block parser (`event:` + multi-line `data:` + blank line dispatch)
      const decoder = new StringDecoder("utf8");
      let lineBuf = "";
      let currentEvent = null;
      let currentDataLines = [];
      let eventCount = 0;

      const dispatchCurrentBlock = () => {
        if (currentDataLines.length === 0 && !currentEvent) return;
        const eventName = currentEvent;
        const rawData = currentDataLines.join("\n").trim();
        currentEvent = null;
        currentDataLines = [];

        if (!rawData) return;
        eventCount++;

        if (rawData === "[DONE]") {
          if (onEvent) {
            try {
              onEvent({
                event: eventName || "done",
                rawData,
                data: "[DONE]",
                done: true,
                markFirstContent,
              });
            } catch (cbErr) {
              req.destroy();
              finishErr(cbErr);
            }
          }
          return;
        }

        let parsed = rawData;
        try {
          parsed = JSON.parse(rawData);
        } catch {
          // Keep raw string when non-JSON SSE data is emitted
        }

        if (onEvent) {
          try {
            onEvent({
              event: eventName || (parsed && typeof parsed === "object" ? parsed.type || null : null),
              rawData,
              data: parsed,
              done: false,
              markFirstContent,
            });
          } catch (cbErr) {
            req.destroy();
            finishErr(cbErr);
          }
        }
      };

      const processLine = (rawLine) => {
        if (settled) return;
        const cleaned = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
        if (cleaned === "") {
          dispatchCurrentBlock();
          return;
        }
        if (cleaned.startsWith(":")) {
          return;
        }
        if (cleaned.startsWith("event:")) {
          currentEvent = cleaned.slice(6).trim();
          return;
        }
        if (cleaned.startsWith("data:")) {
          const val = cleaned.slice(5);
          currentDataLines.push(val.startsWith(" ") ? val.slice(1) : val);
        }
      };

      res.on("data", (chunk) => {
        if (!receivedAnyBytes) {
          receivedAnyBytes = true;
          firstByteAt = Date.now();
          clearTimeout(firstByteTimer);
        }
        lineBuf += decoder.write(chunk);
        for (let nlIdx = lineBuf.indexOf("\n"); nlIdx !== -1; nlIdx = lineBuf.indexOf("\n")) {
          const single = lineBuf.slice(0, nlIdx);
          lineBuf = lineBuf.slice(nlIdx + 1);
          processLine(single);
          if (settled) return;
        }
      });

      res.on("end", () => {
        if (settled) return;
        lineBuf += decoder.end();
        if (lineBuf.length > 0) {
          for (const rem of lineBuf.split("\n")) {
            processLine(rem);
            if (settled) return;
          }
        }
        dispatchCurrentBlock();
        if (settled) return;

        settled = true;
        cleanup();
        const now = Date.now();
        const effectiveFirst = firstContentAt || firstByteAt || now;
        resolve({
          isSse: true,
          json: null,
          eventCount,
          statusCode: res.statusCode,
          headers: res.headers,
          ttftMs: effectiveFirst - startedAt,
          latencyMs: now - startedAt,
        });
      });

      res.on("error", (err) => {
        if (err?.name === "AbortError" || signal?.aborted) {
          const abortErr = err?.name === "AbortError" ? err : makeAbortError(signal);
          abortErr.retryable = false;
          abortErr.receivedAnyPayload = streamedContent;
          finishErr(abortErr);
          return;
        }
        err.retryable = !streamedContent;
        err.receivedAnyPayload = streamedContent;
        finishErr(err);
      });
    });

    req.on("socket", tuneSocket);
    req.on("error", (err) => {
      if (err?.name === "AbortError" || signal?.aborted) {
        const abortErr = err?.name === "AbortError" ? err : makeAbortError(signal);
        abortErr.retryable = false;
        abortErr.receivedAnyPayload = streamedContent;
        finishErr(abortErr);
        return;
      }
      err.retryable = !streamedContent;
      err.receivedAnyPayload = streamedContent;
      finishErr(err);
    });

    firstByteTimer = setTimeout(() => {
      if (!receivedAnyBytes) {
        const err = new Error(`No response bytes within ${firstByteTimeoutMs}ms (${rawUrl})`);
        err.retryable = true;
        err.receivedAnyPayload = false;
        req.destroy(err);
        finishErr(err);
      }
    }, firstByteTimeoutMs);
    firstByteTimer.unref?.();

    overallTimer = setTimeout(() => {
      const err = new Error(`Stream timed out after ${timeoutMs}ms (${rawUrl})`);
      err.retryable = !streamedContent;
      err.receivedAnyPayload = streamedContent;
      req.destroy(err);
      finishErr(err);
    }, timeoutMs);
    overallTimer.unref?.();

    if (signal) {
      onAbort = () => {
        const err = makeAbortError(signal);
        err.receivedAnyPayload = streamedContent;
        finishErr(err);
        if (activeRes && !activeRes.destroyed) {
          activeRes.destroy();
        }
        if (!req.destroyed) {
          req.destroy();
        }
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    if (payloadBuf) req.write(payloadBuf);
    req.end();
  });
}

function buildChatAssistantMessage(content, reasoning, toolCalls) {
  return {
    role: "assistant",
    content: content || (toolCalls.length > 0 ? null : ""),
    ...(reasoning ? { reasoning_content: reasoning } : {}),
    ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
  };
}

/**
 * Parses a non-SSE OpenAI-compatible /v1/chat/completions JSON response payload
 * into the normalized 9-field chat result object.
 */
export function parseChatCompletionResponse(data, fallbackModel, timing = {}) {
  const payload = data && typeof data === "object" ? data : {};
  const choice = Array.isArray(payload.choices) ? payload.choices[0] : null;
  const msg = choice?.message || {};
  const content =
    typeof msg.content === "string"
      ? msg.content
      : Array.isArray(msg.content)
        ? msg.content.map((p) => (typeof p === "string" ? p : p?.text || "")).join("")
        : "";
  const reasoningRaw = msg.reasoning_content || msg.reasoning || null;
  const reasoning = typeof reasoningRaw === "string" && reasoningRaw ? reasoningRaw : null;
  const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
  return {
    model: payload.model || fallbackModel,
    content,
    reasoning,
    assistantMessage: buildChatAssistantMessage(content, reasoning, toolCalls),
    toolCalls,
    finishReason: choice?.finish_reason || "stop",
    usage: normalizeChatUsage(payload.usage),
    ttftMs: timing?.ttftMs,
    latencyMs: timing?.latencyMs,
  };
}

/**
 * Streams an OpenAI-compatible /v1/chat/completions response over SSE using a pooled keep-alive socket.
 * Automatically retries once without `stream_options` if a proxy rejects it with HTTP 400,
 * handles non-SSE JSON fallback if an upstream ignores stream=true, and normalizes proxy usage fields.
 */
export async function streamChatCompletion(rawUrl, options = {}) {
  const startedAt = options.startedAt || Date.now();
  const timeoutMs = options.timeoutMs || 180_000;
  const firstByteTimeoutMs = Math.min(timeoutMs, options.firstByteTimeoutMs || 60_000);

  const runAttempt = async (includeStreamOptions) => {
    const bodyObj = {
      ...options.body,
      stream: true,
    };
    if (includeStreamOptions) {
      bodyObj.stream_options = { include_usage: true };
    } else {
      delete bodyObj.stream_options;
    }

    let resolvedModel = bodyObj.model;
    let finishReason = "stop";
    let usage = null;
    const contentParts = [];
    const reasoningParts = [];
    const toolCallMap = new Map();

    let sseRes;
    try {
      sseRes = await streamSseRequest(rawUrl, {
        method: "POST",
        headers: options.headers,
        body: bodyObj,
        startedAt,
        timeoutMs,
        firstByteTimeoutMs,
        signal: options.signal,
        onEvent: ({ data: evt, done, markFirstContent }) => {
          if (done || !evt || typeof evt !== "object") return;

          if (evt.error) {
            const err = new Error(`Magpie stream error: ${evt.error.message || JSON.stringify(evt.error)}`);
            err.retryable =
              evt.error.type === "overloaded_error" ||
              evt.error.type === "rate_limit_error" ||
              evt.error.code === "rate_limit_exceeded";
            throw err;
          }

          if (evt.model) resolvedModel = evt.model;
          if (evt.usage) usage = mergeStreamUsage(usage, evt.usage);

          const choice = Array.isArray(evt.choices) ? evt.choices[0] : null;
          if (!choice) return;
          if (choice.finish_reason) finishReason = choice.finish_reason;

          const delta = choice.delta || choice.message || {};
          if (delta.content) {
            markFirstContent();
            contentParts.push(typeof delta.content === "string" ? delta.content : String(delta.content));
          }
          const rChunk = delta.reasoning_content ?? delta.reasoning;
          if (typeof rChunk === "string" && rChunk) {
            markFirstContent();
            reasoningParts.push(rChunk);
          }
          if (Array.isArray(delta.tool_calls)) {
            markFirstContent();
            for (const tc of delta.tool_calls) {
              const idx = tc.index ?? 0;
              let acc = toolCallMap.get(idx);
              if (!acc) {
                acc = {
                  id: tc.id || `call_${idx}`,
                  type: tc.type || "function",
                  function: { name: "", arguments: "" },
                };
                toolCallMap.set(idx, acc);
              }
              if (tc.id) acc.id = tc.id;
              if (tc.type) acc.type = tc.type;
              if (tc.function?.name) acc.function.name += tc.function.name;
              if (tc.function?.arguments) acc.function.arguments += tc.function.arguments;
            }
          }
        },
      });
    } catch (err) {
      if (err && typeof err === "object" && usage && !err.partialUsage) {
        err.partialUsage = normalizeChatUsage(usage);
      }
      throw err;
    }

    if (!sseRes.isSse) {
      return parseChatCompletionResponse(sseRes.json, bodyObj.model, {
        ttftMs: sseRes.ttftMs,
        latencyMs: sseRes.latencyMs,
      });
    }

    const content = contentParts.join("");
    const reasoning = reasoningParts.length > 0 ? reasoningParts.join("") : null;
    const toolCalls = Array.from(toolCallMap.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([, v]) => v);

    return {
      model: resolvedModel,
      content,
      reasoning,
      assistantMessage: buildChatAssistantMessage(content, reasoning, toolCalls),
      toolCalls,
      finishReason,
      usage: normalizeChatUsage(usage),
      ttftMs: sseRes.ttftMs,
      latencyMs: sseRes.latencyMs,
    };
  };

  try {
    return await runAttempt(true);
  } catch (err) {
    if (
      !options.signal?.aborted &&
      err?.name !== "AbortError" &&
      Number(err?.status) === 400 &&
      !err?.receivedAnyPayload
    ) {
      return await runAttempt(false);
    }
    throw err;
  }
}

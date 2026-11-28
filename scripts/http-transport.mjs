import http from "node:http";
import https from "node:https";
import { StringDecoder } from "node:string_decoder";

const httpAgent = new http.Agent({
  keepAlive: true,
  keepAliveMsecs: 60_000,
  maxSockets: 32,
  maxFreeSockets: 16,
  scheduling: "lifo"
});

const httpsAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 60_000,
  maxSockets: 32,
  maxFreeSockets: 16,
  scheduling: "lifo"
});

function pickTransport(parsedUrl) {
  return parsedUrl.protocol === "https:"
    ? { mod: https, agent: httpsAgent }
    : { mod: http, agent: httpAgent };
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
  return err;
}

/**
 * Fast pooled HTTP/HTTPS JSON request with TCP_NODELAY and keep-alive reuse.
 */
export function requestJson(rawUrl, options = {}) {
  const parsedUrl = new URL(rawUrl);
  const { mod, agent } = pickTransport(parsedUrl);
  const method = options.method || "GET";
  const payloadBuf = options.body !== undefined
    ? Buffer.from(typeof options.body === "string" ? options.body : JSON.stringify(options.body), "utf8")
    : null;
  const timeoutMs = options.timeoutMs || 30_000;

  const headers = {
    Accept: "application/json",
    Connection: "keep-alive",
    ...(options.headers || {})
  };
  if (payloadBuf) {
    headers["Content-Type"] = headers["Content-Type"] || "application/json";
    headers["Content-Length"] = payloadBuf.length;
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    };

    const req = mod.request(
      parsedUrl,
      { method, headers, agent },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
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
      }
    );

    req.on("socket", tuneSocket);
    req.on("error", (err) => {
      err.retryable = true;
      finishErr(err);
    });

    const timer = setTimeout(() => {
      const err = new Error(`Request timed out after ${timeoutMs}ms (${rawUrl})`);
      err.retryable = true;
      req.destroy(err);
      finishErr(err);
    }, timeoutMs);
    timer.unref?.();

    if (payloadBuf) req.write(payloadBuf);
    req.end();
  });
}

/**
 * Streams an OpenAI-compatible /v1/chat/completions response over SSE using a pooled keep-alive socket.
 * Automatically handles non-SSE JSON fallback if an upstream ignores stream=true.
 */
export function streamChatCompletion(rawUrl, options = {}) {
  const parsedUrl = new URL(rawUrl);
  const { mod, agent } = pickTransport(parsedUrl);
  const startedAt = options.startedAt || Date.now();
  const timeoutMs = options.timeoutMs || 180_000;
  const firstByteTimeoutMs = Math.min(timeoutMs, options.firstByteTimeoutMs || 60_000);

  const bodyObj = {
    ...options.body,
    stream: true,
    stream_options: { include_usage: true }
  };
  const payloadBuf = Buffer.from(JSON.stringify(bodyObj), "utf8");

  const headers = {
    Accept: "text/event-stream, application/json",
    "Content-Type": "application/json",
    "Content-Length": payloadBuf.length,
    Connection: "keep-alive",
    ...(options.headers || {})
  };

  return new Promise((resolve, reject) => {
    let settled = false;
    let firstContentAt = null;
    let receivedAnyPayload = false;

    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(overallTimer);
      clearTimeout(firstByteTimer);
      reject(err);
    };

    const req = mod.request(
      parsedUrl,
      { method: "POST", headers, agent },
      (res) => {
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

        // Fallback if upstream returned standard non-streaming JSON despite stream:true
        if (!contentType.includes("text/event-stream")) {
          const rawChunks = [];
          res.on("data", (c) => {
            if (!receivedAnyPayload) {
              receivedAnyPayload = true;
              clearTimeout(firstByteTimer);
              firstContentAt = Date.now();
            }
            rawChunks.push(c);
          });
          res.on("end", () => {
            if (settled) return;
            settled = true;
            clearTimeout(overallTimer);
            clearTimeout(firstByteTimer);
            try {
              const data = JSON.parse(Buffer.concat(rawChunks).toString("utf8"));
              const choice = Array.isArray(data?.choices) ? data.choices[0] : null;
              const msg = choice?.message || {};
              const content =
                typeof msg.content === "string"
                  ? msg.content
                  : Array.isArray(msg.content)
                    ? msg.content.map((p) => (typeof p === "string" ? p : p?.text || "")).join("")
                    : "";
              const reasoning = msg.reasoning_content || msg.reasoning || null;
              const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
              resolve({
                model: data.model || bodyObj.model,
                content,
                reasoning: typeof reasoning === "string" ? reasoning : null,
                assistantMessage: {
                  role: "assistant",
                  content: content || (toolCalls.length > 0 ? null : ""),
                  ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {})
                },
                toolCalls,
                finishReason: choice?.finish_reason || "stop",
                usage: data.usage || null,
                ttftMs: firstContentAt ? firstContentAt - startedAt : Date.now() - startedAt,
                latencyMs: Date.now() - startedAt
              });
            } catch (err) {
              reject(new Error(`Invalid JSON completion from ${rawUrl}: ${err.message}`));
            }
          });
          res.on("error", finishErr);
          return;
        }

        // Incremental SSE stream parser
        const decoder = new StringDecoder("utf8");
        let lineBuf = "";
        let resolvedModel = bodyObj.model;
        let finishReason = "stop";
        let usage = null;
        const contentParts = [];
        const reasoningParts = [];
        const toolCallMap = new Map();

        const processSseLine = (rawLine) => {
          const line = rawLine.trim();
          if (!line || line.startsWith(":")) return;
          if (!line.startsWith("data:")) return;
          const dataStr = line.slice(5).trim();
          if (!dataStr || dataStr === "[DONE]") return;

          let evt;
          try {
            evt = JSON.parse(dataStr);
          } catch {
            return;
          }

          if (evt.error) {
            const err = new Error(`Magpie stream error: ${evt.error.message || JSON.stringify(evt.error)}`);
            err.retryable = false;
            req.destroy();
            finishErr(err);
            return;
          }

          if (evt.model) resolvedModel = evt.model;
          if (evt.usage) usage = evt.usage;

          const choice = Array.isArray(evt.choices) ? evt.choices[0] : null;
          if (!choice) return;
          if (choice.finish_reason) finishReason = choice.finish_reason;

          const delta = choice.delta || choice.message || {};
          if (delta.content) {
            if (!firstContentAt) firstContentAt = Date.now();
            contentParts.push(typeof delta.content === "string" ? delta.content : String(delta.content));
          }
          const rChunk = delta.reasoning_content ?? delta.reasoning;
          if (typeof rChunk === "string" && rChunk) {
            if (!firstContentAt) firstContentAt = Date.now();
            reasoningParts.push(rChunk);
          }
          if (Array.isArray(delta.tool_calls)) {
            if (!firstContentAt) firstContentAt = Date.now();
            for (const tc of delta.tool_calls) {
              const idx = tc.index ?? 0;
              let acc = toolCallMap.get(idx);
              if (!acc) {
                acc = {
                  id: tc.id || `call_${idx}`,
                  type: tc.type || "function",
                  function: { name: "", arguments: "" }
                };
                toolCallMap.set(idx, acc);
              }
              if (tc.id) acc.id = tc.id;
              if (tc.type) acc.type = tc.type;
              if (tc.function?.name) acc.function.name += tc.function.name;
              if (tc.function?.arguments) acc.function.arguments += tc.function.arguments;
            }
          }
        };

        res.on("data", (chunk) => {
          if (!receivedAnyPayload) {
            receivedAnyPayload = true;
            clearTimeout(firstByteTimer);
          }
          lineBuf += decoder.write(chunk);
          let nlIdx;
          while ((nlIdx = lineBuf.indexOf("\n")) !== -1) {
            const single = lineBuf.slice(0, nlIdx);
            lineBuf = lineBuf.slice(nlIdx + 1);
            processSseLine(single);
          }
        });

        res.on("end", () => {
          if (settled) return;
          lineBuf += decoder.end();
          if (lineBuf.trim()) {
            for (const rem of lineBuf.split("\n")) {
              processSseLine(rem);
            }
          }
          settled = true;
          clearTimeout(overallTimer);
          clearTimeout(firstByteTimer);

          const content = contentParts.join("");
          const reasoning = reasoningParts.length > 0 ? reasoningParts.join("") : null;
          const toolCalls = Array.from(toolCallMap.entries())
            .sort((a, b) => a[0] - b[0])
            .map(([, v]) => v);

          const now = Date.now();
          resolve({
            model: resolvedModel,
            content,
            reasoning,
            assistantMessage: {
              role: "assistant",
              content: content || (toolCalls.length > 0 ? null : ""),
              ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {})
            },
            toolCalls,
            finishReason,
            usage,
            ttftMs: firstContentAt ? firstContentAt - startedAt : now - startedAt,
            latencyMs: now - startedAt
          });
        });

        res.on("error", (err) => {
          err.retryable = !receivedAnyPayload;
          finishErr(err);
        });
      }
    );

    req.on("socket", tuneSocket);
    req.on("error", (err) => {
      err.retryable = !receivedAnyPayload;
      finishErr(err);
    });

    const firstByteTimer = setTimeout(() => {
      if (!receivedAnyPayload) {
        const err = new Error(`No response bytes within ${firstByteTimeoutMs}ms (${rawUrl})`);
        err.retryable = true;
        req.destroy(err);
        finishErr(err);
      }
    }, firstByteTimeoutMs);
    firstByteTimer.unref?.();

    const overallTimer = setTimeout(() => {
      const err = new Error(`Stream timed out after ${timeoutMs}ms (${rawUrl})`);
      err.retryable = !receivedAnyPayload;
      req.destroy(err);
      finishErr(err);
    }, timeoutMs);
    overallTimer.unref?.();

    req.write(payloadBuf);
    req.end();
  });
}

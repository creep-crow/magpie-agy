/**
 * Shared deterministic UTF-8 byte budget and atomic tool-call/tool-result
 * message grouping helpers for history persistence and checkpoint compaction.
 */

export function serializedUtf8Bytes(value) {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

export function serializedPrettyJsonBytes(value) {
  return Buffer.byteLength(`${JSON.stringify(value, null, 2)}\n`, "utf8");
}

/**
 * Truncates a string so its UTF-8 byte length is at most `maxBytes`,
 * avoiding broken multi-byte UTF-8 sequences and lone surrogate halves.
 */
export function truncateUtf8Text(text, maxBytes, suffix = "") {
  const str = String(text ?? "");
  const budget = Math.max(0, Math.floor(Number(maxBytes) || 0));
  if (Buffer.byteLength(str, "utf8") <= budget) {
    return str;
  }
  const suffixStr = String(suffix || "");
  const suffixBytes = Buffer.byteLength(suffixStr, "utf8");
  if (budget <= suffixBytes) {
    return sliceUtf8ByCodePoints(suffixStr, budget);
  }
  const bodyBudget = budget - suffixBytes;
  return sliceUtf8ByCodePoints(str, bodyBudget) + suffixStr;
}

function sliceUtf8ByCodePoints(str, maxBytes) {
  if (maxBytes <= 0 || !str) return "";
  if (Buffer.byteLength(str, "utf8") <= maxBytes) return str;
  // Binary search on UTF-16 index, then adjust if we landed on a low surrogate
  let lo = 0;
  let hi = str.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    let end = mid;
    if (end > 0 && end < str.length) {
      const code = str.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) {
        end -= 1;
      }
    }
    if (Buffer.byteLength(str.slice(0, end), "utf8") <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  let end = lo;
  if (end > 0 && end < str.length) {
    const code = str.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
  }
  return str.slice(0, end);
}

/**
 * Separates leading system/developer messages and groups remaining messages into
 * atomic units so an assistant message (with tool_calls) and all immediately
 * following `role: "tool"` result messages stay together and are never split.
 */
export function partitionAndGroupMessages(messages = [], options = {}) {
  const dropOrphanToolGroups = Boolean(options.dropOrphanToolGroups);
  if (!Array.isArray(messages) || messages.length === 0) {
    return { systemMessages: [], groups: [] };
  }

  const systemMessages = [];
  let idx = 0;
  while (idx < messages.length) {
    const m = messages[idx];
    if (m && (m.role === "system" || m.role === "developer")) {
      systemMessages.push(m);
      idx++;
    } else {
      break;
    }
  }

  const groups = [];
  while (idx < messages.length) {
    const m = messages[idx];
    if (!m || typeof m !== "object") {
      idx++;
      continue;
    }
    if (m.role === "assistant") {
      const group = [m];
      idx++;
      while (idx < messages.length && messages[idx]?.role === "tool") {
        group.push(messages[idx]);
        idx++;
      }
      groups.push(group);
      continue;
    }
    if (m.role === "tool") {
      // Orphaned tool message(s) without a preceding assistant tool-call message
      const orphanGroup = [];
      while (idx < messages.length && messages[idx]?.role === "tool") {
        orphanGroup.push(messages[idx]);
        idx++;
      }
      if (!dropOrphanToolGroups) {
        groups.push(orphanGroup);
      }
      continue;
    }
    groups.push([m]);
    idx++;
  }

  return { systemMessages, groups };
}

/**
 * Slices atomic groups from the tail so total message count does not exceed
 * `maxMessages`, without ever splitting an assistant+tool atomic group.
 */
export function trimGroupsByMessageCount(groups, maxMessages) {
  if (!Array.isArray(groups) || groups.length === 0) return [];
  if (!Number.isFinite(maxMessages) || maxMessages <= 0) return [];

  let count = 0;
  let startIdx = groups.length;
  for (let i = groups.length - 1; i >= 0; i--) {
    const gLen = groups[i].length;
    if (count + gLen > maxMessages && startIdx < groups.length) {
      break;
    }
    count += gLen;
    startIdx = i;
    if (count >= maxMessages) break;
  }
  return groups.slice(startIdx);
}

function cloneMessageShallow(msg) {
  if (!msg || typeof msg !== "object") return msg;
  const cloned = { ...msg };
  if (Array.isArray(msg.content)) {
    cloned.content = msg.content.map((p) => (p && typeof p === "object" ? { ...p } : p));
  }
  return cloned;
}

function shrinkMessageContentToFit(payload, msgIndex, maxBytes, suffix) {
  const msg = payload.messages[msgIndex];
  if (!msg) return false;

  // Strip heavy native protocol caches first if present on assistant messages
  if (Array.isArray(msg._nativeResponsesItems) && msg._nativeResponsesItems.length > 0) {
    delete msg._nativeResponsesItems;
    if (serializedPrettyJsonBytes(payload) <= maxBytes) return true;
  }
  if (Array.isArray(msg._nativeAnthropicBlocks) && msg._nativeAnthropicBlocks.length > 0) {
    delete msg._nativeAnthropicBlocks;
    if (serializedPrettyJsonBytes(payload) <= maxBytes) return true;
  }
  if (typeof msg.reasoning_content === "string" && msg.reasoning_content.length > 0) {
    msg.reasoning_content = "";
    delete msg.reasoning_content;
    if (serializedPrettyJsonBytes(payload) <= maxBytes) return true;
  }

  if (Array.isArray(msg.content)) {
    // Collapse array content into text parts so we can shrink deterministically
    const joined = msg.content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part?.type === "text" && typeof part.text === "string") return part.text;
        if (part?.type === "image_url") return "[image omitted to fit history byte budget]";
        if (part?.type === "input_audio") return "[audio omitted to fit history byte budget]";
        return "";
      })
      .filter(Boolean)
      .join("\n");
    msg.content = joined;
    if (serializedPrettyJsonBytes(payload) <= maxBytes) return true;
  }

  if (typeof msg.content !== "string" || msg.content.length === 0) {
    return serializedPrettyJsonBytes(payload) <= maxBytes;
  }

  const original = msg.content;
  const origBytes = Buffer.byteLength(original, "utf8");
  let lo = 0;
  let hi = origBytes;
  let best = null;

  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    msg.content = truncateUtf8Text(original, mid, suffix);
    if (serializedPrettyJsonBytes(payload) <= maxBytes) {
      best = msg.content;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  if (best !== null) {
    msg.content = best;
    return true;
  }

  msg.content = "";
  return serializedPrettyJsonBytes(payload) <= maxBytes;
}

const DEFAULT_OPTIONAL_SUMMARY_FIELDS = ["lastSummary"];
const DEFAULT_OPTIONAL_METADATA_FIELDS = [
  "filesRead",
  "filesModified",
  "activatedGlobRules",
  "protocolsUsed",
  "injectedSeedFiles"
];

const USAGE_ZERO_DEFAULT_FIELDS = [
  "cachedTokens",
  "cacheWriteTokens",
  "reasoningTokens",
  "missingUsageCalls",
  "reportedUsageCalls",
  "promptTokens",
  "completionTokens",
  "totalTokens"
];

const FAILED_ATTEMPT_ZERO_DEFAULT_FIELDS = [
  "attempts",
  "promptTokens",
  "completionTokens",
  "totalTokens",
  "cachedTokens",
  "cacheWriteTokens",
  "reasoningTokens",
  "missingUsageCalls"
];

/**
 * Losslessly compacts `payload.usage` when needed to satisfy `maxBytes` by omitting
 * only default zero/null fields that `createUsageAccumulator` reconstructs identically.
 * Never drops non-zero counters or non-null `estimatedCostUsd`.
 */
function compactUsageLosslessly(payload, maxBytes) {
  if (!payload || !payload.usage || typeof payload.usage !== "object" || Array.isArray(payload.usage)) {
    return false;
  }
  const origBytes = serializedUtf8Bytes(payload.usage);
  const compacted = { ...payload.usage };

  // Pass 1: Compact failedAttemptUsage by stripping only zero/null defaults (or omitting if all zero/null).
  if (
    compacted.failedAttemptUsage &&
    typeof compacted.failedAttemptUsage === "object" &&
    !Array.isArray(compacted.failedAttemptUsage)
  ) {
    const f = { ...compacted.failedAttemptUsage };
    for (const key of FAILED_ATTEMPT_ZERO_DEFAULT_FIELDS) {
      if (f[key] === 0) {
        delete f[key];
      }
    }
    if (f.estimatedCostUsd === null || f.estimatedCostUsd === undefined) {
      delete f.estimatedCostUsd;
    }
    if (Object.keys(f).length === 0) {
      delete compacted.failedAttemptUsage;
    } else {
      compacted.failedAttemptUsage = f;
    }
    payload.usage = compacted;
    if (serializedPrettyJsonBytes(payload) <= maxBytes) {
      return serializedUtf8Bytes(payload.usage) < origBytes;
    }
  }

  // Pass 2: Omit zero/null default top-level usage fields (never non-zero values).
  for (const key of USAGE_ZERO_DEFAULT_FIELDS) {
    if (compacted[key] === 0) {
      delete compacted[key];
    }
  }
  if (compacted.estimatedCostUsd === null || compacted.estimatedCostUsd === undefined) {
    delete compacted.estimatedCostUsd;
  }
  payload.usage = compacted;
  if (serializedPrettyJsonBytes(payload) <= maxBytes) {
    return serializedUtf8Bytes(payload.usage) < origBytes;
  }

  // Pass 3: Omit derivable totalTokens only when it equals promptTokens + completionTokens.
  const prompt = Number(compacted.promptTokens || 0);
  const completion = Number(compacted.completionTokens || 0);
  if (typeof compacted.totalTokens === "number" && compacted.totalTokens === prompt + completion) {
    delete compacted.totalTokens;
  }
  if (compacted.failedAttemptUsage && typeof compacted.failedAttemptUsage === "object") {
    const f = compacted.failedAttemptUsage;
    const fPrompt = Number(f.promptTokens || 0);
    const fCompletion = Number(f.completionTokens || 0);
    if (typeof f.totalTokens === "number" && f.totalTokens === fPrompt + fCompletion) {
      delete f.totalTokens;
    }
  }
  payload.usage = compacted;
  return serializedUtf8Bytes(payload.usage) < origBytes;
}

function shrinkStringFieldToFit(payload, fieldName, maxBytes, suffix = "...") {
  if (!payload || typeof payload[fieldName] !== "string" || payload[fieldName].length === 0) {
    return serializedPrettyJsonBytes(payload) <= maxBytes;
  }

  const original = payload[fieldName];
  payload[fieldName] = "";
  if (serializedPrettyJsonBytes(payload) > maxBytes) {
    return false;
  }

  const origBytes = Buffer.byteLength(original, "utf8");
  const suffixStr = String(suffix || "");
  const suffixBytes = Buffer.byteLength(suffixStr, "utf8");
  let lo = 0;
  let hi = origBytes;
  let best = "";

  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (mid === 0) {
      payload[fieldName] = "";
    } else if (mid <= suffixBytes) {
      payload[fieldName] = sliceUtf8ByCodePoints(original, mid);
    } else {
      payload[fieldName] = truncateUtf8Text(original, mid, suffixStr);
    }
    if (serializedPrettyJsonBytes(payload) <= maxBytes) {
      best = payload[fieldName];
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  payload[fieldName] = best;
  return serializedPrettyJsonBytes(payload) <= maxBytes;
}

function shrinkOptionalMetadataFieldToFit(payload, fieldName, maxBytes) {
  if (!payload || !(fieldName in payload)) {
    return serializedPrettyJsonBytes(payload) <= maxBytes;
  }
  const value = payload[fieldName];
  if (typeof value === "string") {
    return shrinkStringFieldToFit(payload, fieldName, maxBytes, "...");
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return serializedPrettyJsonBytes(payload) <= maxBytes;
    const original = value.slice();
    payload[fieldName] = [];
    if (serializedPrettyJsonBytes(payload) > maxBytes) {
      return false;
    }
    let lo = 0;
    let hi = original.length;
    let best = [];
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const candidate = mid === 0 ? [] : original.slice(original.length - mid);
      payload[fieldName] = candidate;
      if (serializedPrettyJsonBytes(payload) <= maxBytes) {
        best = candidate;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    payload[fieldName] = best;
    return serializedPrettyJsonBytes(payload) <= maxBytes;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value);
    if (entries.length === 0) return serializedPrettyJsonBytes(payload) <= maxBytes;
    payload[fieldName] = {};
    if (serializedPrettyJsonBytes(payload) > maxBytes) {
      return false;
    }
    let lo = 0;
    let hi = entries.length;
    let best = {};
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const candidate = mid === 0 ? {} : Object.fromEntries(entries.slice(entries.length - mid));
      payload[fieldName] = candidate;
      if (serializedPrettyJsonBytes(payload) <= maxBytes) {
        best = candidate;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    payload[fieldName] = best;
    return serializedPrettyJsonBytes(payload) <= maxBytes;
  }
  return serializedPrettyJsonBytes(payload) <= maxBytes;
}

/**
 * Enforces a strict UTF-8 byte budget on a persisted JSON history payload
 * (`sessions/*.json` or `agents/*.json`), prioritizing UTF-8 trimming of
 * optional summary fields (e.g. `lastSummary`), then trimming oldest atomic
 * message groups so `assistant` tool-call messages and their `tool` result
 * messages are never orphaned, then trimming optional metadata fields.
 * Throws a `RangeError` (`ERR_HISTORY_BUDGET_EXCEEDED`) if required fields
 * alone cannot fit within `maxBytes`.
 * Mutates `payload.messages` to a new array of cloned messages (never mutating
 * caller's original message objects).
 */
export function enforcePersistedHistoryBudget(payload, maxBytes, options = {}) {
  const numericBudget = Number(maxBytes);
  if (!Number.isFinite(numericBudget) || numericBudget <= 0) {
    throw new RangeError(`Persisted history budget maxBytes must be a positive number (got ${maxBytes}).`);
  }
  const budget = Math.floor(numericBudget);
  const maxMessageCount = options.maxMessageCount;
  const suffix = options.truncationSuffix || "\n... [truncated to fit history byte budget]";
  const summarySuffix = options.summaryTruncationSuffix ?? "...";
  const optionalSummaryFields = Array.isArray(options.optionalSummaryFields)
    ? options.optionalSummaryFields
    : DEFAULT_OPTIONAL_SUMMARY_FIELDS;
  const optionalMetadataFields = Array.isArray(options.optionalMetadataFields)
    ? options.optionalMetadataFields
    : DEFAULT_OPTIONAL_METADATA_FIELDS;

  const rawMessages = Array.isArray(payload?.messages) ? payload.messages : [];
  const { systemMessages, groups: rawGroups } = partitionAndGroupMessages(rawMessages, {
    dropOrphanToolGroups: true
  });

  const groups = Number.isFinite(maxMessageCount) && maxMessageCount > 0
    ? trimGroupsByMessageCount(rawGroups, maxMessageCount)
    : rawGroups;

  const clonedSystem = systemMessages.map(cloneMessageShallow);
  const clonedGroups = groups.map((g) => g.map(cloneMessageShallow));

  const rebuildMessages = () => [
    ...clonedSystem,
    ...clonedGroups.flat()
  ];

  let droppedGroups = rawGroups.length - clonedGroups.length;
  let truncated = false;
  const trimmedFieldsSet = new Set();

  payload.messages = rebuildMessages();
  if (serializedPrettyJsonBytes(payload) <= budget) {
    return {
      totalBytes: serializedPrettyJsonBytes(payload),
      droppedGroups,
      truncated,
      trimmedFields: []
    };
  }

  // Step 1: Prioritize trimming optional summary fields (e.g. lastSummary) by UTF-8 bytes.
  const activeSummaryFields = optionalSummaryFields.filter(
    (field) => typeof payload[field] === "string" && payload[field].length > 0
  );
  if (activeSummaryFields.length > 0) {
    const savedSummaries = new Map(activeSummaryFields.map((f) => [f, payload[f]]));
    for (const field of activeSummaryFields) {
      payload[field] = "";
    }
    const fitsWithoutSummaries = serializedPrettyJsonBytes(payload) <= budget;
    for (const [field, original] of savedSummaries) {
      payload[field] = original;
    }

    if (fitsWithoutSummaries) {
      for (const field of activeSummaryFields) {
        if (serializedPrettyJsonBytes(payload) <= budget) break;
        const before = payload[field];
        shrinkStringFieldToFit(payload, field, budget, summarySuffix);
        if (payload[field] !== before) {
          truncated = true;
          trimmedFieldsSet.add(field);
        }
      }
      if (serializedPrettyJsonBytes(payload) <= budget) {
        return {
          totalBytes: serializedPrettyJsonBytes(payload),
          droppedGroups,
          truncated,
          trimmedFields: Array.from(trimmedFieldsSet)
        };
      }
    } else {
      // Cap oversized optional summaries to a bounded UTF-8 share so they do not crowd out messages.
      const summaryShareBytes = Math.max(0, Math.floor(budget / 4));
      const summarySuffixBytes = Buffer.byteLength(String(summarySuffix || ""), "utf8");
      for (const field of activeSummaryFields) {
        const before = payload[field];
        if (Buffer.byteLength(before, "utf8") > summaryShareBytes) {
          const capped =
            summaryShareBytes === 0
              ? ""
              : summaryShareBytes <= summarySuffixBytes
                ? sliceUtf8ByCodePoints(before, summaryShareBytes)
                : truncateUtf8Text(before, summaryShareBytes, summarySuffix);
          if (capped !== before) {
            payload[field] = capped;
            truncated = true;
            trimmedFieldsSet.add(field);
          }
        }
      }
    }
  }

  // Step 2: Drop oldest atomic message groups while more than 1 group remains.
  while (clonedGroups.length > 1 && serializedPrettyJsonBytes(payload) > budget) {
    clonedGroups.shift();
    droppedGroups++;
    payload.messages = rebuildMessages();
  }

  if (serializedPrettyJsonBytes(payload) <= budget) {
    return {
      totalBytes: serializedPrettyJsonBytes(payload),
      droppedGroups,
      truncated,
      trimmedFields: Array.from(trimmedFieldsSet)
    };
  }

  // Step 3: Further shrink optional summary fields (down to "") before shrinking/dropping remaining messages.
  for (const field of optionalSummaryFields) {
    if (serializedPrettyJsonBytes(payload) <= budget) break;
    if (typeof payload[field] === "string" && payload[field].length > 0) {
      const before = payload[field];
      shrinkStringFieldToFit(payload, field, budget, summarySuffix);
      if (payload[field] !== before) {
        truncated = true;
        trimmedFieldsSet.add(field);
      }
    }
  }

  if (serializedPrettyJsonBytes(payload) <= budget) {
    return {
      totalBytes: serializedPrettyJsonBytes(payload),
      droppedGroups,
      truncated,
      trimmedFields: Array.from(trimmedFieldsSet)
    };
  }

  // Step 4: If 1 atomic group remains and still exceeds budget, shrink its text contents
  // (tool outputs first, then user/assistant content) while keeping pairing intact.
  if (clonedGroups.length === 1) {
    const startIdx = clonedSystem.length;
    const groupLen = clonedGroups[0].length;
    const order = [];
    for (let i = groupLen - 1; i >= 0; i--) {
      if (payload.messages[startIdx + i]?.role === "tool") order.push(startIdx + i);
    }
    for (let i = groupLen - 1; i >= 0; i--) {
      if (payload.messages[startIdx + i]?.role !== "tool") order.push(startIdx + i);
    }
    for (const msgIdx of order) {
      if (serializedPrettyJsonBytes(payload) <= budget) break;
      truncated = true;
      shrinkMessageContentToFit(payload, msgIdx, budget, suffix);
    }
  }

  // Step 5: If still over budget and system messages exist, shrink system message content.
  if (serializedPrettyJsonBytes(payload) > budget && clonedSystem.length > 0) {
    for (let i = clonedSystem.length - 1; i >= 0; i--) {
      if (serializedPrettyJsonBytes(payload) <= budget) break;
      truncated = true;
      shrinkMessageContentToFit(payload, i, budget, suffix);
    }
  }

  // Step 6: Trim optional non-message metadata fields before dropping the remaining messages.
  if (serializedPrettyJsonBytes(payload) > budget) {
    for (const field of optionalMetadataFields) {
      if (serializedPrettyJsonBytes(payload) <= budget) break;
      if (!(field in payload)) continue;
      const beforeBytes = serializedUtf8Bytes(payload[field]);
      shrinkOptionalMetadataFieldToFit(payload, field, budget);
      if (serializedUtf8Bytes(payload[field]) < beforeBytes) {
        truncated = true;
        trimmedFieldsSet.add(field);
      }
    }
  }

  // Step 6b: Losslessly compact `usage` (omitting only zero/null defaults) so cumulative
  // usage counters and cost are never dropped during tight-budget history trimming.
  if (serializedPrettyJsonBytes(payload) > budget && payload.usage && typeof payload.usage === "object") {
    if (compactUsageLosslessly(payload, budget)) {
      truncated = true;
      trimmedFieldsSet.add("usage");
    }
  }

  // Step 7: Last resort for messages — drop the single remaining atomic group, then system messages.
  if (serializedPrettyJsonBytes(payload) > budget && clonedGroups.length > 0) {
    clonedGroups.shift();
    droppedGroups++;
    payload.messages = rebuildMessages();
  }
  if (serializedPrettyJsonBytes(payload) > budget && clonedSystem.length > 0) {
    clonedSystem.length = 0;
    payload.messages = rebuildMessages();
    truncated = true;
  }

  // Step 8: Explicit fail-closed error when required fields alone cannot fit within budget.
  const finalBytes = serializedPrettyJsonBytes(payload);
  if (finalBytes > budget) {
    const err = new RangeError(
      `Persisted history required fields (${finalBytes} bytes) exceed budget (${budget} bytes) even after trimming optional fields and messages.`
    );
    err.code = "ERR_HISTORY_BUDGET_EXCEEDED";
    err.totalBytes = finalBytes;
    err.budget = budget;
    throw err;
  }

  return {
    totalBytes: finalBytes,
    droppedGroups,
    truncated,
    trimmedFields: Array.from(trimmedFieldsSet)
  };
}

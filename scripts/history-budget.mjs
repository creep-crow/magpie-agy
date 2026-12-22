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
  if (str.length <= budget && Buffer.byteLength(str, "utf8") <= budget) {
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
  if (str.length <= maxBytes && Buffer.byteLength(str, "utf8") <= maxBytes) return str;
  // Binary search on UTF-16 index, then adjust if we landed on a low surrogate.
  // Every UTF-16 code unit encodes to at least 1 UTF-8 byte, so hi <= maxBytes.
  let lo = 0;
  let hi = Math.min(str.length, maxBytes);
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

function countNewlines(str) {
  let count = 0;
  let pos = str.indexOf("\n");
  while (pos !== -1) {
    count++;
    pos = str.indexOf("\n", pos + 1);
  }
  return count;
}

function jsonStringUtf8Bytes(str) {
  return Buffer.byteLength(JSON.stringify(str), "utf8");
}

function prettyIndentedValueBytes(value, indentSpaces) {
  const json = JSON.stringify(value, null, 2) ?? "null";
  return Buffer.byteLength(json, "utf8") + indentSpaces * (1 + countNewlines(json));
}

function prettyArrayEntryBytes(value, indentSpaces) {
  // Each array entry contributes its indented JSON bytes plus 2 bytes for ",\n"
  // (combined with the +2 non-empty array delta over "[]", this matches "[\n" and "\n  ]").
  return prettyIndentedValueBytes(value, indentSpaces) + 2;
}

function prettyObjectEntryBytes(key, valJson, indentSpaces) {
  // Inside a pretty-printed object at indentSpaces:
  // "<indent><JSON.stringify(key)>: <valJson with subsequent lines indented by indentSpaces>,\n"
  const keyBytes = jsonStringUtf8Bytes(key);
  const valBytes = Buffer.byteLength(valJson, "utf8");
  return indentSpaces + keyBytes + 2 + valBytes + indentSpaces * countNewlines(valJson) + 2;
}

function messageExceedsBudgetLowerBound(msg, budgetLimit) {
  if (!msg || typeof msg !== "object") return false;
  if (typeof msg.content === "string" && msg.content.length > budgetLimit) return true;
  if (typeof msg.reasoning_content === "string" && msg.reasoning_content.length > budgetLimit) return true;
  return false;
}

function prettyGroupEntryBytes(group, budgetLimit = Number.POSITIVE_INFINITY) {
  let bytes = 0;
  for (let i = 0; i < group.length; i++) {
    if (messageExceedsBudgetLowerBound(group[i], budgetLimit)) {
      return Number.POSITIVE_INFINITY;
    }
    bytes += prettyArrayEntryBytes(group[i], 4);
    if (bytes > budgetLimit) {
      return Number.POSITIVE_INFINITY;
    }
  }
  return bytes;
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
  if (!msg) return { fits: false, totalBytes: serializedPrettyJsonBytes(payload) };

  // Compute fixed payload overhead outside this message once by substituting null ("    null" = 8 bytes).
  payload.messages[msgIndex] = null;
  const otherBytes = serializedPrettyJsonBytes(payload) - 8;
  payload.messages[msgIndex] = msg;

  // Strip heavy native protocol caches first if present on assistant messages
  if (Array.isArray(msg._nativeResponsesItems) && msg._nativeResponsesItems.length > 0) {
    delete msg._nativeResponsesItems;
    const totalBytes = otherBytes + prettyIndentedValueBytes(msg, 4);
    if (totalBytes <= maxBytes) return { fits: true, totalBytes };
  }
  if (Array.isArray(msg._nativeAnthropicBlocks) && msg._nativeAnthropicBlocks.length > 0) {
    delete msg._nativeAnthropicBlocks;
    const totalBytes = otherBytes + prettyIndentedValueBytes(msg, 4);
    if (totalBytes <= maxBytes) return { fits: true, totalBytes };
  }
  if (typeof msg.reasoning_content === "string" && msg.reasoning_content.length > 0) {
    msg.reasoning_content = "";
    delete msg.reasoning_content;
    const totalBytes = otherBytes + prettyIndentedValueBytes(msg, 4);
    if (totalBytes <= maxBytes) return { fits: true, totalBytes };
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
    const totalBytes = otherBytes + prettyIndentedValueBytes(msg, 4);
    if (totalBytes <= maxBytes) return { fits: true, totalBytes };
  }

  if (typeof msg.content !== "string" || msg.content.length === 0) {
    const totalBytes = otherBytes + prettyIndentedValueBytes(msg, 4);
    return { fits: totalBytes <= maxBytes, totalBytes };
  }

  const original = msg.content;
  msg.content = "";
  const emptyPayloadBytes = otherBytes + prettyIndentedValueBytes(msg, 4);
  if (emptyPayloadBytes > maxBytes) {
    return { fits: false, totalBytes: emptyPayloadBytes };
  }

  // Replacing "" (2 bytes) with JSON.stringify(candidate) adds (jsonBytes - 2) bytes.
  const contentByteBudget = maxBytes - emptyPayloadBytes + 2;
  const maxContentUtf8Bytes = Math.max(0, contentByteBudget - 2);
  const origBytes =
    original.length <= maxContentUtf8Bytes ? Buffer.byteLength(original, "utf8") : maxContentUtf8Bytes + 1;
  let lo = 0;
  let hi = Math.min(origBytes, maxContentUtf8Bytes);
  let best = null;
  let bestJsonBytes = 2;

  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const candidate = truncateUtf8Text(original, mid, suffix);
    const candidateJsonBytes = jsonStringUtf8Bytes(candidate);
    if (candidateJsonBytes <= contentByteBudget) {
      best = candidate;
      bestJsonBytes = candidateJsonBytes;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  if (best !== null) {
    msg.content = best;
    return { fits: true, totalBytes: emptyPayloadBytes - 2 + bestJsonBytes };
  }

  msg.content = "";
  return { fits: emptyPayloadBytes <= maxBytes, totalBytes: emptyPayloadBytes };
}

const DEFAULT_OPTIONAL_SUMMARY_FIELDS = ["lastSummary"];
const DEFAULT_OPTIONAL_METADATA_FIELDS = [
  "filesRead",
  "filesModified",
  "activatedGlobRules",
  "protocolsUsed",
  "injectedSeedFiles",
  "usage",
];

function shrinkStringFieldToFit(payload, fieldName, maxBytes, suffix = "...", knownTotalBytes = undefined) {
  if (!payload || typeof payload[fieldName] !== "string" || payload[fieldName].length === 0) {
    const totalBytes = knownTotalBytes ?? serializedPrettyJsonBytes(payload);
    return { fits: totalBytes <= maxBytes, totalBytes };
  }

  const original = payload[fieldName];
  payload[fieldName] = "";
  if (knownTotalBytes === Number.POSITIVE_INFINITY) {
    return { fits: false, totalBytes: Number.POSITIVE_INFINITY };
  }
  const emptyBytes =
    knownTotalBytes !== undefined && Number.isFinite(knownTotalBytes)
      ? knownTotalBytes - jsonStringUtf8Bytes(original) + 2
      : serializedPrettyJsonBytes(payload);
  if (emptyBytes > maxBytes) {
    return { fits: false, totalBytes: emptyBytes };
  }

  const fieldByteBudget = maxBytes - emptyBytes + 2;
  const maxFieldUtf8Bytes = Math.max(0, fieldByteBudget - 2);
  const origBytes = original.length <= maxFieldUtf8Bytes ? Buffer.byteLength(original, "utf8") : maxFieldUtf8Bytes + 1;
  const suffixStr = String(suffix || "");
  const suffixBytes = Buffer.byteLength(suffixStr, "utf8");
  let lo = 0;
  let hi = Math.min(origBytes, maxFieldUtf8Bytes);
  let best = "";
  let bestJsonBytes = 2;

  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    let candidate;
    if (mid === 0) {
      candidate = "";
    } else if (mid <= suffixBytes) {
      candidate = sliceUtf8ByCodePoints(original, mid);
    } else {
      candidate = truncateUtf8Text(original, mid, suffixStr);
    }
    const candidateJsonBytes = jsonStringUtf8Bytes(candidate);
    if (candidateJsonBytes <= fieldByteBudget) {
      best = candidate;
      bestJsonBytes = candidateJsonBytes;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  payload[fieldName] = best;
  const totalBytes = emptyBytes - 2 + bestJsonBytes;
  return { fits: totalBytes <= maxBytes, totalBytes };
}

function shrinkOptionalMetadataFieldToFit(payload, fieldName, maxBytes, knownTotalBytes = undefined) {
  if (!payload || !(fieldName in payload)) {
    const totalBytes = knownTotalBytes ?? serializedPrettyJsonBytes(payload);
    return { fits: totalBytes <= maxBytes, totalBytes };
  }
  const value = payload[fieldName];
  if (typeof value === "string") {
    return shrinkStringFieldToFit(payload, fieldName, maxBytes, "...", knownTotalBytes);
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      const totalBytes = knownTotalBytes ?? serializedPrettyJsonBytes(payload);
      return { fits: totalBytes <= maxBytes, totalBytes };
    }
    const original = value.slice();
    payload[fieldName] = [];
    const emptyBytes = serializedPrettyJsonBytes(payload);
    if (emptyBytes > maxBytes) {
      return { fits: false, totalBytes: emptyBytes };
    }
    const remainingBudget = maxBytes - emptyBytes;
    let usedBytes = 0;
    let keepStart = original.length;
    for (let i = original.length - 1; i >= 0; i--) {
      const entryBytes = prettyArrayEntryBytes(original[i], 4);
      const nextBytes = (keepStart === original.length ? 2 : 0) + usedBytes + entryBytes;
      if (nextBytes > remainingBudget) break;
      usedBytes = nextBytes;
      keepStart = i;
    }
    payload[fieldName] = keepStart === original.length ? [] : original.slice(keepStart);
    const totalBytes = emptyBytes + usedBytes;
    return { fits: totalBytes <= maxBytes, totalBytes };
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value);
    if (entries.length === 0) {
      const totalBytes = knownTotalBytes ?? serializedPrettyJsonBytes(payload);
      return { fits: totalBytes <= maxBytes, totalBytes };
    }
    payload[fieldName] = {};
    const emptyBytes = serializedPrettyJsonBytes(payload);
    if (emptyBytes > maxBytes) {
      return { fits: false, totalBytes: emptyBytes };
    }
    const remainingBudget = maxBytes - emptyBytes;
    let usedBytes = 0;
    let serializableCount = 0;
    let keepStart = entries.length;
    for (let i = entries.length - 1; i >= 0; i--) {
      const [key, val] = entries[i];
      const valJson = JSON.stringify(val, null, 2);
      if (valJson === undefined) {
        keepStart = i;
        continue;
      }
      const entryBytes = prettyObjectEntryBytes(key, valJson, 4);
      const nextBytes = (serializableCount === 0 ? 2 : 0) + usedBytes + entryBytes;
      if (nextBytes > remainingBudget) break;
      usedBytes = nextBytes;
      serializableCount++;
      keepStart = i;
    }
    payload[fieldName] = keepStart === entries.length ? {} : Object.fromEntries(entries.slice(keepStart));
    const totalBytes = emptyBytes + usedBytes;
    return { fits: totalBytes <= maxBytes, totalBytes };
  }
  const totalBytes = knownTotalBytes ?? serializedPrettyJsonBytes(payload);
  return { fits: totalBytes <= maxBytes, totalBytes };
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
    dropOrphanToolGroups: true,
  });

  const groups =
    Number.isFinite(maxMessageCount) && maxMessageCount > 0
      ? trimGroupsByMessageCount(rawGroups, maxMessageCount)
      : rawGroups;

  const clonedSystem = systemMessages.map(cloneMessageShallow);
  let clonedGroups = null;
  const rebuildMessages = () => [...clonedSystem, ...(clonedGroups ? clonedGroups.flat() : [])];

  let droppedGroups = rawGroups.length - groups.length;
  let truncated = false;
  const trimmedFieldsSet = new Set();

  const tryFinalize = () => {
    const exactBytes = serializedPrettyJsonBytes(payload);
    if (exactBytes <= budget) {
      return {
        totalBytes: exactBytes,
        droppedGroups,
        truncated,
        trimmedFields: Array.from(trimmedFieldsSet),
      };
    }
    return exactBytes;
  };

  // Compute base payload overhead once (with empty messages array) and system message bytes once.
  payload.messages = [];
  let baseBytes = serializedPrettyJsonBytes(payload);
  let systemBytes = 0;
  for (let i = 0; i < clonedSystem.length; i++) {
    if (messageExceedsBudgetLowerBound(clonedSystem[i], budget)) {
      systemBytes = Number.POSITIVE_INFINITY;
      break;
    }
    systemBytes += prettyArrayEntryBytes(clonedSystem[i], 4);
    if (systemBytes > budget) {
      systemBytes = Number.POSITIVE_INFINITY;
      break;
    }
  }

  const groupBytesCache = new Map();
  const getGroupBytes = (idx) => {
    let bytes = groupBytesCache.get(idx);
    if (bytes === undefined) {
      bytes = prettyGroupEntryBytes(groups[idx], budget);
      groupBytesCache.set(idx, bytes);
    }
    return bytes;
  };

  // Initial tail-first additive fit check: stop scanning older groups as soon as budget is exceeded.
  let allGroupsFit = true;
  if (groups.length === 0) {
    const totalWithoutGroups = clonedSystem.length === 0 ? baseBytes : baseBytes + 2 + systemBytes;
    allGroupsFit = totalWithoutGroups <= budget;
  } else {
    let running = baseBytes + 2 + systemBytes;
    for (let i = groups.length - 1; i >= 0; i--) {
      const gBytes = getGroupBytes(i);
      if (running + gBytes > budget) {
        allGroupsFit = false;
        break;
      }
      running += gBytes;
    }
  }

  if (allGroupsFit) {
    clonedGroups = groups.map((g) => g.map(cloneMessageShallow));
    payload.messages = rebuildMessages();
    const finalized = tryFinalize();
    if (typeof finalized === "object") return finalized;
  }

  // Step 1: Prioritize trimming optional summary fields (e.g. lastSummary) by UTF-8 bytes.
  const activeSummaryFields = optionalSummaryFields.filter(
    (field) => typeof payload[field] === "string" && payload[field].length > 0,
  );
  if (activeSummaryFields.length > 0) {
    let summarySavings = 0;
    for (const field of activeSummaryFields) {
      summarySavings += jsonStringUtf8Bytes(payload[field]) - 2;
    }
    const emptySummariesBaseBytes = baseBytes - summarySavings;

    let fitsWithoutSummaries = true;
    let totalWithEmptySummaries = 0;
    if (groups.length === 0) {
      totalWithEmptySummaries =
        clonedSystem.length === 0 ? emptySummariesBaseBytes : emptySummariesBaseBytes + 2 + systemBytes;
      fitsWithoutSummaries = totalWithEmptySummaries <= budget;
    } else {
      let running = emptySummariesBaseBytes + 2 + systemBytes;
      for (let i = groups.length - 1; i >= 0; i--) {
        const gBytes = getGroupBytes(i);
        if (running + gBytes > budget) {
          fitsWithoutSummaries = false;
          break;
        }
        running += gBytes;
      }
      totalWithEmptySummaries = running;
    }

    if (fitsWithoutSummaries) {
      if (!clonedGroups) {
        clonedGroups = groups.map((g) => g.map(cloneMessageShallow));
        payload.messages = rebuildMessages();
      }
      let currentBytes = totalWithEmptySummaries + summarySavings;
      for (const field of activeSummaryFields) {
        if (currentBytes <= budget) break;
        const before = payload[field];
        const res = shrinkStringFieldToFit(payload, field, budget, summarySuffix, currentBytes);
        currentBytes = res.totalBytes;
        if (payload[field] !== before) {
          truncated = true;
          trimmedFieldsSet.add(field);
        }
      }
      if (currentBytes <= budget) {
        const finalized = tryFinalize();
        if (typeof finalized === "object") return finalized;
      }
      // Refresh baseBytes if we unexpectedly fell through.
      const savedMsgs = payload.messages;
      payload.messages = [];
      baseBytes = serializedPrettyJsonBytes(payload);
      payload.messages = savedMsgs;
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
            baseBytes += jsonStringUtf8Bytes(capped) - jsonStringUtf8Bytes(before);
            payload[field] = capped;
            truncated = true;
            trimmedFieldsSet.add(field);
          }
        }
      }
    }
  }

  // Step 2: Drop oldest atomic message groups while more than 1 group remains (single tail-first pass).
  let currentBytes;
  if (groups.length > 1) {
    let running = baseBytes + 2 + systemBytes + getGroupBytes(groups.length - 1);
    let keepStart = groups.length - 1;
    if (running <= budget) {
      for (let i = groups.length - 2; i >= 0; i--) {
        const gBytes = getGroupBytes(i);
        if (running + gBytes > budget) break;
        running += gBytes;
        keepStart = i;
      }
    }
    if (keepStart > 0) {
      droppedGroups += keepStart;
    }
    clonedGroups = groups.slice(keepStart).map((g) => g.map(cloneMessageShallow));
    payload.messages = rebuildMessages();
    currentBytes = running;
  } else {
    if (!clonedGroups) {
      clonedGroups = groups.map((g) => g.map(cloneMessageShallow));
      payload.messages = rebuildMessages();
    }
    currentBytes =
      clonedGroups.length === 0 && clonedSystem.length === 0
        ? baseBytes
        : baseBytes + 2 + systemBytes + (clonedGroups.length === 1 ? getGroupBytes(0) : 0);
  }

  if (currentBytes <= budget) {
    const finalized = tryFinalize();
    if (typeof finalized === "object") return finalized;
    currentBytes = finalized;
    // Safe fallback if a formatting edge case caused a byte mismatch while >1 group remains.
    while (clonedGroups.length > 1 && currentBytes > budget) {
      clonedGroups.shift();
      droppedGroups++;
      payload.messages = rebuildMessages();
      currentBytes = serializedPrettyJsonBytes(payload);
    }
    if (currentBytes <= budget) {
      return {
        totalBytes: currentBytes,
        droppedGroups,
        truncated,
        trimmedFields: Array.from(trimmedFieldsSet),
      };
    }
  }

  // Step 3: Further shrink optional summary fields (down to "") before shrinking/dropping remaining messages.
  for (const field of optionalSummaryFields) {
    if (currentBytes <= budget) break;
    if (typeof payload[field] === "string" && payload[field].length > 0) {
      const before = payload[field];
      const res = shrinkStringFieldToFit(payload, field, budget, summarySuffix, currentBytes);
      currentBytes = res.totalBytes;
      if (payload[field] !== before) {
        truncated = true;
        trimmedFieldsSet.add(field);
      }
    }
  }

  if (currentBytes <= budget) {
    const finalized = tryFinalize();
    if (typeof finalized === "object") return finalized;
    currentBytes = finalized;
  }

  // Step 4: If 1 atomic group remains and still exceeds budget, shrink its text contents
  // (tool outputs first, then user/assistant content) while keeping pairing intact.
  if (clonedGroups.length === 1 && currentBytes > budget) {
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
      if (currentBytes <= budget) break;
      truncated = true;
      const res = shrinkMessageContentToFit(payload, msgIdx, budget, suffix);
      currentBytes = res.totalBytes;
    }
  }

  // Step 5: If still over budget and system messages exist, shrink system message content.
  if (currentBytes > budget && clonedSystem.length > 0) {
    for (let i = clonedSystem.length - 1; i >= 0; i--) {
      if (currentBytes <= budget) break;
      truncated = true;
      const res = shrinkMessageContentToFit(payload, i, budget, suffix);
      currentBytes = res.totalBytes;
    }
  }

  // Step 6: Trim optional non-message metadata fields before dropping the remaining messages.
  if (currentBytes > budget) {
    for (const field of optionalMetadataFields) {
      if (currentBytes <= budget) break;
      if (!(field in payload)) continue;
      const beforeBytes = serializedUtf8Bytes(payload[field]);
      const res = shrinkOptionalMetadataFieldToFit(payload, field, budget, currentBytes);
      currentBytes = res.totalBytes;
      if (serializedUtf8Bytes(payload[field]) < beforeBytes) {
        truncated = true;
        trimmedFieldsSet.add(field);
      }
    }
  }

  // Step 7: Last resort for messages — drop the single remaining atomic group, then system messages.
  if (currentBytes > budget && clonedGroups.length > 0) {
    clonedGroups.shift();
    droppedGroups++;
    payload.messages = rebuildMessages();
    currentBytes = serializedPrettyJsonBytes(payload);
  }
  if (currentBytes > budget && clonedSystem.length > 0) {
    clonedSystem.length = 0;
    payload.messages = rebuildMessages();
    truncated = true;
    currentBytes = serializedPrettyJsonBytes(payload);
  }

  // Step 8: Final exact verification with safe fallback trim, then fail-closed error if required fields exceed budget.
  let finalBytes = serializedPrettyJsonBytes(payload);
  if (finalBytes > budget && clonedGroups.length > 0) {
    while (clonedGroups.length > 0 && finalBytes > budget) {
      clonedGroups.shift();
      droppedGroups++;
      payload.messages = rebuildMessages();
      finalBytes = serializedPrettyJsonBytes(payload);
    }
  }
  if (finalBytes > budget && clonedSystem.length > 0) {
    clonedSystem.length = 0;
    payload.messages = rebuildMessages();
    truncated = true;
    finalBytes = serializedPrettyJsonBytes(payload);
  }
  if (finalBytes > budget) {
    const err = new RangeError(
      `Persisted history required fields (${finalBytes} bytes) exceed budget (${budget} bytes) even after trimming optional fields and messages.`,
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
    trimmedFields: Array.from(trimmedFieldsSet),
  };
}

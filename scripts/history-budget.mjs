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

/**
 * Enforces a strict UTF-8 byte budget on a persisted JSON history payload
 * (`sessions/*.json` or `agents/*.json`), trimming oldest atomic message groups
 * first so `assistant` tool-call messages and their `tool` result messages are
 * never orphaned. Mutates `payload.messages` to a new array of cloned messages
 * (never mutating caller's original message objects).
 */
export function enforcePersistedHistoryBudget(payload, maxBytes, options = {}) {
  const budget = Math.max(512, Math.floor(Number(maxBytes) || 0));
  const maxMessageCount = options.maxMessageCount;
  const suffix = options.truncationSuffix || "\n... [truncated to fit history byte budget]";

  const rawMessages = Array.isArray(payload?.messages) ? payload.messages : [];
  const { systemMessages, groups: rawGroups } = partitionAndGroupMessages(rawMessages, {
    dropOrphanToolGroups: true
  });

  let groups = Number.isFinite(maxMessageCount) && maxMessageCount > 0
    ? trimGroupsByMessageCount(rawGroups, maxMessageCount)
    : rawGroups;

  const clonedSystem = systemMessages.map(cloneMessageShallow);
  const clonedGroups = groups.map((g) => g.map(cloneMessageShallow));

  const rebuildMessages = () => [
    ...clonedSystem,
    ...clonedGroups.flat()
  ];

  payload.messages = rebuildMessages();
  if (serializedPrettyJsonBytes(payload) <= budget) {
    return {
      totalBytes: serializedPrettyJsonBytes(payload),
      droppedGroups: rawGroups.length - clonedGroups.length,
      truncated: false
    };
  }

  // Drop oldest atomic groups while more than 1 group remains
  let droppedGroups = rawGroups.length - clonedGroups.length;
  while (clonedGroups.length > 1 && serializedPrettyJsonBytes(payload) > budget) {
    clonedGroups.shift();
    droppedGroups++;
    payload.messages = rebuildMessages();
  }

  if (serializedPrettyJsonBytes(payload) <= budget) {
    return {
      totalBytes: serializedPrettyJsonBytes(payload),
      droppedGroups,
      truncated: false
    };
  }

  let truncated = false;

  // If 1 atomic group remains and still exceeds budget, shrink its text contents
  // (tool outputs first, then user/assistant content) while keeping pairing intact.
  if (clonedGroups.length === 1) {
    const startIdx = clonedSystem.length;
    const groupLen = clonedGroups[0].length;
    // Shrink tool outputs first, then non-tool messages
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

  // If still over budget and system messages exist, shrink system message content
  if (serializedPrettyJsonBytes(payload) > budget && clonedSystem.length > 0) {
    for (let i = clonedSystem.length - 1; i >= 0; i--) {
      if (serializedPrettyJsonBytes(payload) <= budget) break;
      truncated = true;
      shrinkMessageContentToFit(payload, i, budget, suffix);
    }
  }

  // Last resort: if the single remaining atomic group still cannot fit, drop the whole group
  if (serializedPrettyJsonBytes(payload) > budget && clonedGroups.length > 0) {
    clonedGroups.shift();
    droppedGroups++;
    payload.messages = rebuildMessages();
  }

  return {
    totalBytes: serializedPrettyJsonBytes(payload),
    droppedGroups,
    truncated
  };
}

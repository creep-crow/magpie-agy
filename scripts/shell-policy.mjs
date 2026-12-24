export const DEFAULT_DENIED_COMMANDS = Object.freeze(["rm", "sudo", "git push", "curl | sh", "Remove-Item"]);

function getDefaultPlatform() {
  return typeof process !== "undefined" && process && typeof process.platform === "string" ? process.platform : "linux";
}

const WINDOWS_EXEC_EXT_RE = /\.(exe|cmd|bat|ps1|com)$/i;
const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]*)$/;

function describeReceivedType(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

/**
 * Validates an optional array of command prefix strings.
 * Returns `undefined` when omitted, or a trimmed/deduplicated string array when valid.
 */
export function assertOptionalCommandList(value, fieldName, contextLabel = "") {
  if (value === undefined) return undefined;
  const prefix = contextLabel ? `${contextLabel}: ` : "";
  if (!Array.isArray(value)) {
    throw new Error(`${prefix}'${fieldName}' must be an array of strings (received ${describeReceivedType(value)}).`);
  }
  const seen = new Set();
  const normalized = [];
  for (let i = 0; i < value.length; i++) {
    const item = value[i];
    if (typeof item !== "string") {
      throw new Error(`${prefix}'${fieldName}[${i}]' must be a string (received ${describeReceivedType(item)}).`);
    }
    const trimmed = item.trim();
    if (!trimmed) continue;
    const dedupeKey = trimmed.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    normalized.push(trimmed);
  }
  return normalized;
}

/**
 * Normalizes a command string or prefix for token-boundary comparison.
 */
export function normalizeCommandForMatching(raw, { platform = getDefaultPlatform(), stripBinaryPath = false } = {}) {
  let text = String(raw || "")
    .trim()
    .replace(/\s+/g, " ");
  if (!text) return "";

  const isWin = platform === "win32";
  if (isWin && text.startsWith("& ")) {
    text = text.slice(2).trim();
  }

  // Extract first token (respecting simple quotes around executable path)
  let firstTokenEnd = -1;
  let firstToken = "";
  let rest = "";
  if (text.startsWith('"') || text.startsWith("'")) {
    const q = text[0];
    const closeIdx = text.indexOf(q, 1);
    if (closeIdx !== -1) {
      firstToken = text.slice(1, closeIdx);
      rest = text.slice(closeIdx + 1).trim();
      firstTokenEnd = closeIdx + 1;
    }
  }
  if (firstTokenEnd === -1) {
    const spaceIdx = text.indexOf(" ");
    if (spaceIdx === -1) {
      firstToken = text;
      rest = "";
    } else {
      firstToken = text.slice(0, spaceIdx);
      rest = text.slice(spaceIdx + 1).trim();
    }
  }

  let normalizedFirst = firstToken;
  if (stripBinaryPath && (normalizedFirst.includes("/") || normalizedFirst.includes("\\"))) {
    const parts = normalizedFirst.split(/[/\\]/).filter(Boolean);
    if (parts.length > 0) {
      normalizedFirst = parts[parts.length - 1];
    }
  }
  if (isWin) {
    normalizedFirst = normalizedFirst.replace(WINDOWS_EXEC_EXT_RE, "");
  } else if (stripBinaryPath) {
    normalizedFirst = normalizedFirst.replace(WINDOWS_EXEC_EXT_RE, "");
  }

  const rebuilt = rest ? `${normalizedFirst} ${rest}` : normalizedFirst;
  return rebuilt.toLowerCase();
}

function stripLeadingEnvAssignments(segment) {
  let remaining = String(segment || "").trim();
  while (remaining) {
    const spaceIdx = remaining.search(/\s/);
    const first = spaceIdx === -1 ? remaining : remaining.slice(0, spaceIdx);
    if (!ENV_ASSIGNMENT_RE.test(first)) break;
    remaining = spaceIdx === -1 ? "" : remaining.slice(spaceIdx + 1).trim();
  }
  return remaining;
}

function matchesPrefixNormalized(normalizedCmd, normalizedRule) {
  if (!normalizedCmd || !normalizedRule) return false;
  if (normalizedCmd === normalizedRule) return true;
  return normalizedCmd.startsWith(`${normalizedRule} `);
}

function matchSingleSegmentRule(segment, rule, { platform = getDefaultPlatform(), isDeny = false } = {}) {
  const normalizedRule = normalizeCommandForMatching(rule, { platform, stripBinaryPath: false });
  if (!normalizedRule) return 0;

  const candidateDirect = normalizeCommandForMatching(segment, { platform, stripBinaryPath: false });
  if (matchesPrefixNormalized(candidateDirect, normalizedRule)) {
    return normalizedRule.length;
  }

  if (isDeny) {
    const candidateBasename = normalizeCommandForMatching(segment, { platform, stripBinaryPath: true });
    if (matchesPrefixNormalized(candidateBasename, normalizedRule)) {
      return normalizedRule.length;
    }
    const strippedEnv = stripLeadingEnvAssignments(segment);
    if (strippedEnv && strippedEnv !== segment.trim()) {
      const envDirect = normalizeCommandForMatching(strippedEnv, { platform, stripBinaryPath: false });
      if (matchesPrefixNormalized(envDirect, normalizedRule)) {
        return normalizedRule.length;
      }
      const envBasename = normalizeCommandForMatching(strippedEnv, { platform, stripBinaryPath: true });
      if (matchesPrefixNormalized(envBasename, normalizedRule)) {
        return normalizedRule.length;
      }
    }
  }

  return 0;
}

/**
 * Resolves the effective shell policy for an agent actor or swarm worker.
 */
export function resolveShellPolicy({
  allowShell = false,
  allowedCommands,
  deniedCommands,
  priorSession = null,
  config = null,
  platform = getDefaultPlatform(),
} = {}) {
  const effectiveAllowShell = Boolean(allowShell);

  const resolvedAllowed =
    allowedCommands !== undefined
      ? assertOptionalCommandList(allowedCommands, "allowedCommands")
      : Array.isArray(priorSession?.allowedCommands)
        ? assertOptionalCommandList(priorSession.allowedCommands, "allowedCommands")
        : Array.isArray(config?.allowedCommands)
          ? assertOptionalCommandList(config.allowedCommands, "allowedCommands")
          : [];

  const resolvedDenied =
    deniedCommands !== undefined
      ? assertOptionalCommandList(deniedCommands, "deniedCommands")
      : Array.isArray(priorSession?.deniedCommands)
        ? assertOptionalCommandList(priorSession.deniedCommands, "deniedCommands")
        : Array.isArray(config?.deniedCommands)
          ? assertOptionalCommandList(config.deniedCommands, "deniedCommands")
          : [...DEFAULT_DENIED_COMMANDS];

  const canRunCommand = effectiveAllowShell || resolvedAllowed.length > 0;
  const mode = !canRunCommand ? "disabled" : resolvedAllowed.length > 0 ? "scoped" : "allow_with_denylist";

  return {
    allowShell: effectiveAllowShell,
    allowedCommands: resolvedAllowed,
    deniedCommands: resolvedDenied,
    canRunCommand,
    mode,
    platform,
  };
}

/**
 * Parses and splits a shell command into compound segments and pipelines.
 * Fails closed on unbalanced quotes, trailing escapes, dangerous substitutions/redirections,
 * subshell grouping, or malformed operators when `scoped` is true (or when syntax is unparseable).
 */
export function parseShellCommand(command, { platform = getDefaultPlatform(), scoped = true } = {}) {
  const raw = String(command ?? "");
  if (raw.includes("\0")) {
    return {
      ok: false,
      reason: "unparseable_syntax",
      detail: "Command contains a null byte.",
      segment: raw,
    };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      ok: false,
      reason: "empty_command",
      detail: "Command must not be empty.",
      segment: "",
    };
  }

  const isWin = platform === "win32";
  const segments = [];
  const pipelines = [];
  let currentPipeline = [];
  let buf = "";
  let quote = null; // null | "'" | '"'
  let expectingSegmentAfterBinaryOp = false;
  let lastBinaryOp = "";

  const flushSegment = (operator) => {
    const seg = buf.trim();
    buf = "";
    if (!seg) {
      if (operator === "&&" || operator === "||" || operator === "|" || operator === "|&") {
        return {
          ok: false,
          reason: "unparseable_syntax",
          detail: `Empty command segment before operator "${operator}".`,
          segment: trimmed,
        };
      }
      if (expectingSegmentAfterBinaryOp) {
        return {
          ok: false,
          reason: "unparseable_syntax",
          detail: `Empty command segment after operator "${lastBinaryOp}".`,
          segment: trimmed,
        };
      }
      return { ok: true };
    }

    segments.push(seg);
    currentPipeline.push(seg);

    if (operator === "|" || operator === "|&") {
      expectingSegmentAfterBinaryOp = true;
      lastBinaryOp = operator;
    } else {
      if (currentPipeline.length > 0) {
        pipelines.push(currentPipeline);
        currentPipeline = [];
      }
      if (operator === "&&" || operator === "||") {
        expectingSegmentAfterBinaryOp = true;
        lastBinaryOp = operator;
      } else {
        expectingSegmentAfterBinaryOp = false;
        lastBinaryOp = "";
      }
    }
    return { ok: true };
  };

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    const next = i + 1 < trimmed.length ? trimmed[i + 1] : "";
    const next2 = i + 2 < trimmed.length ? trimmed[i + 2] : "";

    // Inside single quotes
    if (quote === "'") {
      if (ch === "'") {
        if (isWin && next === "'") {
          buf += "''";
          i++;
          continue;
        }
        quote = null;
      }
      buf += ch;
      continue;
    }

    // Inside double quotes
    if (quote === '"') {
      if (!isWin && ch === "\\") {
        if (i + 1 >= trimmed.length) {
          return {
            ok: false,
            reason: "unparseable_syntax",
            detail: "Trailing escape character inside double quotes.",
            segment: trimmed,
          };
        }
        buf += ch + next;
        i++;
        continue;
      }
      if (ch === "`") {
        if (scoped) {
          return {
            ok: false,
            reason: "blocked_substitution",
            detail: 'Backtick command substitution ("`...`") is not permitted under a scoped shell policy.',
            segment: trimmed,
          };
        }
        buf += ch;
        continue;
      }
      if (ch === "$" && next === "(") {
        if (scoped) {
          return {
            ok: false,
            reason: "blocked_substitution",
            detail: 'Command substitution ("$(...)") is not permitted under a scoped shell policy.',
            segment: trimmed,
          };
        }
      }
      if (ch === '"') {
        quote = null;
      }
      buf += ch;
      continue;
    }

    // Unquoted state
    if (ch === "'" || ch === '"') {
      quote = ch;
      buf += ch;
      continue;
    }

    if (!isWin && ch === "\\") {
      if (i + 1 >= trimmed.length) {
        return {
          ok: false,
          reason: "unparseable_syntax",
          detail: "Trailing escape character at end of command.",
          segment: trimmed,
        };
      }
      buf += ch + next;
      i++;
      continue;
    }

    // Command substitution: $(...) or backtick
    if (ch === "$" && next === "(") {
      if (scoped) {
        return {
          ok: false,
          reason: "blocked_substitution",
          detail: 'Command substitution ("$(...)") is not permitted under a scoped shell policy.',
          segment: trimmed,
        };
      }
    }
    if (ch === "`") {
      if (scoped) {
        return {
          ok: false,
          reason: "blocked_substitution",
          detail: 'Backtick command substitution ("`...`") is not permitted under a scoped shell policy.',
          segment: trimmed,
        };
      }
    }

    // Process substitution: <(...) or >(...)
    if ((ch === "<" || ch === ">") && next === "(") {
      if (scoped) {
        return {
          ok: false,
          reason: "blocked_substitution",
          detail: `Process substitution ("${ch}(...)") is not permitted under a scoped shell policy.`,
          segment: trimmed,
        };
      }
    }

    // Subshell / grouping operators
    if (ch === "(" || ch === ")") {
      if (scoped) {
        return {
          ok: false,
          reason: "unparseable_syntax",
          detail: `Subshell grouping operator "${ch}" is not permitted under a scoped shell policy.`,
          segment: trimmed,
        };
      }
    }
    if (ch === "{" || ch === "}") {
      const prevChar = i > 0 ? trimmed[i - 1] : "";
      const isStandaloneBrace = (!prevChar || /\s|;|&|\|/.test(prevChar)) && (!next || /\s|;|&|\|/.test(next));
      if (scoped && isStandaloneBrace) {
        return {
          ok: false,
          reason: "unparseable_syntax",
          detail: `Command group brace "${ch}" is not permitted under a scoped shell policy.`,
          segment: trimmed,
        };
      }
    }

    // Redirections (check benign fd-to-fd like 2>&1 vs destructive file redirection)
    if (ch === ">") {
      if (scoped) {
        const isFdDup =
          next === "&" && next2 >= "0" && next2 <= "9" && (i + 3 >= trimmed.length || /\s|;|&|\|/.test(trimmed[i + 3]));
        if (isFdDup) {
          buf += `${ch}${next}${next2}`;
          i += 2;
          continue;
        }
        const redirOp = next === ">" || next === "|" ? `${ch}${next}` : ch;
        return {
          ok: false,
          reason: "blocked_redirection",
          detail: `Output redirection ("${redirOp}") is not permitted under a scoped shell policy.`,
          segment: trimmed,
        };
      }
    }

    if (ch === "<" && next === "<") {
      if (scoped) {
        const op = next2 === "<" ? "<<<" : "<<";
        return {
          ok: false,
          reason: "blocked_redirection",
          detail: `Here-document / here-string ("${op}") is not permitted under a scoped shell policy.`,
          segment: trimmed,
        };
      }
    }

    // Compound operators: &&, ||, |&, |, ;, \n, \r
    if (ch === "&") {
      if (next === "&") {
        const res = flushSegment("&&");
        if (!res.ok) return res;
        i++;
        continue;
      }
      if (next === ">") {
        if (scoped) {
          return {
            ok: false,
            reason: "blocked_redirection",
            detail: 'Combined output redirection ("&>") is not permitted under a scoped shell policy.',
            segment: trimmed,
          };
        }
        buf += "&>";
        i++;
        continue;
      }
      // PowerShell call operator `& cmd` at start of segment
      if (isWin && buf.trim() === "") {
        buf += ch;
        continue;
      }
      if (scoped) {
        return {
          ok: false,
          reason: "unparseable_syntax",
          detail: 'Background / unrecognized operator "&" is not permitted under a scoped shell policy.',
          segment: trimmed,
        };
      }
      // In unscoped mode, treat single `&` as a statement separator so trailing commands are still checked against denylist
      const res = flushSegment(";");
      if (!res.ok) return res;
      continue;
    }

    if (ch === "|") {
      if (next === "|") {
        const res = flushSegment("||");
        if (!res.ok) return res;
        i++;
        continue;
      }
      if (next === "&") {
        const res = flushSegment("|&");
        if (!res.ok) return res;
        i++;
        continue;
      }
      const res = flushSegment("|");
      if (!res.ok) return res;
      continue;
    }

    if (ch === ";") {
      if (next === ";") {
        return {
          ok: false,
          reason: "unparseable_syntax",
          detail: 'Unrecognized shell operator ";;".',
          segment: trimmed,
        };
      }
      const res = flushSegment(";");
      if (!res.ok) return res;
      continue;
    }

    if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && next === "\n") {
        i++;
      }
      const res = flushSegment("\n");
      if (!res.ok) return res;
      continue;
    }

    buf += ch;
  }

  if (quote !== null) {
    return {
      ok: false,
      reason: "unparseable_syntax",
      detail: `Unbalanced ${quote === "'" ? "single" : "double"} quote in command.`,
      segment: trimmed,
    };
  }

  const finalRes = flushSegment(null);
  if (!finalRes.ok) return finalRes;

  if (expectingSegmentAfterBinaryOp) {
    return {
      ok: false,
      reason: "unparseable_syntax",
      detail: `Trailing operator "${lastBinaryOp}" with no following command.`,
      segment: trimmed,
    };
  }

  if (segments.length === 0) {
    return {
      ok: false,
      reason: "empty_command",
      detail: "Command contains no executable segments.",
      segment: trimmed,
    };
  }

  return {
    ok: true,
    segments,
    pipelines,
  };
}

function splitRuleStages(rule) {
  if (!rule.includes("|")) return null;
  const parts = rule
    .split("|")
    .map((p) => p.trim())
    .filter(Boolean);
  return parts.length >= 2 ? parts : null;
}

function findMatchingPipelineRule(pipeline, rules, { platform, isDeny }) {
  let best = null;
  for (const rule of rules) {
    const stages = splitRuleStages(rule);
    if (!stages || pipeline.length < stages.length) continue;
    for (let start = 0; start <= pipeline.length - stages.length; start++) {
      let allMatch = true;
      for (let k = 0; k < stages.length; k++) {
        if (matchSingleSegmentRule(pipeline[start + k], stages[k], { platform, isDeny }) === 0) {
          allMatch = false;
          break;
        }
      }
      if (allMatch) {
        const normalizedLen = stages.map((s) => normalizeCommandForMatching(s, { platform })).join(" | ").length;
        if (!best || normalizedLen > best.length) {
          best = {
            rule,
            length: normalizedLen,
            matchedText: pipeline.slice(start, start + stages.length).join(" | "),
          };
        }
      }
    }
  }
  return best;
}

function findBestSegmentRule(segment, rules, { platform, isDeny }) {
  let best = null;
  for (const rule of rules) {
    if (rule.includes("|")) continue;
    const len = matchSingleSegmentRule(segment, rule, { platform, isDeny });
    if (len > 0 && (!best || len > best.length)) {
      best = { rule, length: len };
    }
  }
  return best;
}

/**
 * Evaluates a command string against a resolved shell policy.
 * Returns `{ allowed, reason, detail, segment, matchedRule, mode }`.
 */
export function evaluateShellPolicy(command, policy, { purpose = "run_command", platform } = {}) {
  const effectivePolicy = policy && typeof policy === "object" ? policy : resolveShellPolicy({ allowShell: false });
  const targetPlatform = platform || effectivePolicy.platform || getDefaultPlatform();
  const cmdStr = String(command ?? "").trim();

  if (!cmdStr) {
    return {
      allowed: false,
      reason: "empty_command",
      detail: "Command must not be empty.",
      segment: "",
      matchedRule: null,
      mode: effectivePolicy.mode,
    };
  }

  if (!effectivePolicy.canRunCommand || effectivePolicy.mode === "disabled") {
    const disabledTarget = purpose === "verify" ? "verifyCommand" : "run_command";
    return {
      allowed: false,
      reason: "shell_disabled",
      detail: `${disabledTarget} is disabled because allowShell=false and allowedCommands is empty.`,
      segment: cmdStr,
      matchedRule: null,
      mode: "disabled",
    };
  }

  const isScoped = effectivePolicy.mode === "scoped";
  const allowRules = Array.isArray(effectivePolicy.allowedCommands) ? effectivePolicy.allowedCommands : [];
  const denyRules = Array.isArray(effectivePolicy.deniedCommands) ? effectivePolicy.deniedCommands : [];

  // In unscoped mode with an empty denylist (explicitly overridden), allow directly.
  if (!isScoped && denyRules.length === 0) {
    return {
      allowed: true,
      reason: "allowed_unrestricted",
      detail: "Shell enabled with empty denylist.",
      segment: cmdStr,
      matchedRule: null,
      mode: effectivePolicy.mode,
    };
  }

  const parsed = parseShellCommand(cmdStr, { platform: targetPlatform, scoped: isScoped });
  if (!parsed.ok) {
    return {
      allowed: false,
      reason: parsed.reason,
      detail: parsed.detail,
      segment: parsed.segment || cmdStr,
      matchedRule: null,
      mode: effectivePolicy.mode,
    };
  }

  // 1. Check multi-stage pipeline rules (e.g. "curl | sh") across each pipeline
  for (const pipeline of parsed.pipelines) {
    if (pipeline.length < 2) continue;
    const bestDenyPipe = findMatchingPipelineRule(pipeline, denyRules, { platform: targetPlatform, isDeny: true });
    if (bestDenyPipe) {
      const bestAllowPipe = findMatchingPipelineRule(pipeline, allowRules, {
        platform: targetPlatform,
        isDeny: false,
      });
      if (!bestAllowPipe || bestDenyPipe.length >= bestAllowPipe.length) {
        return {
          allowed: false,
          reason: "denied_by_rule",
          detail: `Matched denied pipeline rule "${bestDenyPipe.rule}".`,
          segment: bestDenyPipe.matchedText,
          matchedRule: bestDenyPipe.rule,
          mode: effectivePolicy.mode,
        };
      }
    }
  }

  // 2. Evaluate every subcommand segment independently with longest-prefix precedence
  for (const segment of parsed.segments) {
    const bestAllow = findBestSegmentRule(segment, allowRules, { platform: targetPlatform, isDeny: false });
    const bestDeny = findBestSegmentRule(segment, denyRules, { platform: targetPlatform, isDeny: true });

    if (isScoped) {
      if (!bestAllow) {
        return {
          allowed: false,
          reason: bestDeny ? "denied_by_rule" : "not_in_allowlist",
          detail: bestDeny
            ? `Matched denied rule "${bestDeny.rule}" and not permitted by allowedCommands.`
            : "Segment does not match any prefix in allowedCommands.",
          segment,
          matchedRule: bestDeny ? bestDeny.rule : null,
          mode: effectivePolicy.mode,
        };
      }
      if (bestDeny && bestDeny.length >= bestAllow.length) {
        return {
          allowed: false,
          reason: "denied_by_rule",
          detail:
            bestDeny.length === bestAllow.length
              ? `Denied rule "${bestDeny.rule}" tied in length with allowed rule "${bestAllow.rule}" (ties deny).`
              : `Denied rule "${bestDeny.rule}" overrides shorter allowed rule "${bestAllow.rule}" by longest-prefix precedence.`,
          segment,
          matchedRule: bestDeny.rule,
          mode: effectivePolicy.mode,
        };
      }
    } else if (bestDeny) {
      return {
        allowed: false,
        reason: "denied_by_rule",
        detail: `Matched denied rule "${bestDeny.rule}".`,
        segment,
        matchedRule: bestDeny.rule,
        mode: effectivePolicy.mode,
      };
    }
  }

  return {
    allowed: true,
    reason: isScoped ? "allowed_by_prefix" : "allowed_by_shell",
    detail: isScoped ? "All command segments matched allowedCommands." : "No denied rules matched.",
    segment: cmdStr,
    matchedRule: null,
    mode: effectivePolicy.mode,
  };
}

/**
 * Formats a structured, actionable refusal message for the model or caller.
 */
export function formatShellPolicyRefusal(decision, policy) {
  const effectivePolicy = policy && typeof policy === "object" ? policy : {};
  const allowList = Array.isArray(effectivePolicy.allowedCommands) ? effectivePolicy.allowedCommands : [];
  const denyList = Array.isArray(effectivePolicy.deniedCommands) ? effectivePolicy.deniedCommands : [];

  if (decision?.reason === "shell_disabled") {
    return `Error: ${decision.detail || "run_command is disabled because allowShell=false and allowedCommands is empty."}`;
  }

  const segmentLabel = decision?.segment ? `"${decision.segment}"` : "(empty)";
  const ruleBits = [];
  if (allowList.length > 0) {
    ruleBits.push(`allowedCommands=[${allowList.map((r) => JSON.stringify(r)).join(", ")}]`);
  }
  if (denyList.length > 0) {
    ruleBits.push(`deniedCommands=[${denyList.map((r) => JSON.stringify(r)).join(", ")}]`);
  }
  const policySummary = ruleBits.length > 0 ? ` Active policy: ${ruleBits.join("; ")}.` : "";
  return `Error: Shell policy blocked command segment ${segmentLabel} (${decision?.detail || "policy denied"}).${policySummary}`;
}

/**
 * Validates that a non-empty verifyCommand is permitted by the effective shell policy.
 * Throws when shell execution is disabled (allowShell=false and allowedCommands is empty)
 * or when the command violates effective allow/deny rules.
 */
export function assertVerifyCommandAllowed(verifyCommand, policy, contextLabel = "") {
  const trimmed = typeof verifyCommand === "string" ? verifyCommand.trim() : "";
  if (!trimmed) return "";

  const decision = evaluateShellPolicy(trimmed, policy, { purpose: "verify" });
  if (decision.allowed) return trimmed;

  if (decision.reason === "shell_disabled") {
    if (contextLabel) {
      throw new Error(
        `${contextLabel} specifies 'verifyCommand' but 'allowShell' is false and 'allowedCommands' is empty.`,
      );
    }
    throw new Error("'verifyCommand' requires 'allowShell: true' or a matching entry in 'allowedCommands'.");
  }

  const prefix = contextLabel ? `${contextLabel}: ` : "";
  throw new Error(`${prefix}'verifyCommand' blocked by shell policy: ${formatShellPolicyRefusal(decision, policy)}`);
}

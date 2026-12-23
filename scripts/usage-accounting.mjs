/**
 * Shared usage normalization, streaming merge, service-tier pricing multiplier resolution,
 * and multi-turn/failover usage accumulation across all Magpie wire protocols.
 */

const STANDARD_CHAT_USAGE_KEYS = new Set(["prompt_tokens", "completion_tokens", "total_tokens"]);

const DEFAULT_SERVICE_TIER_MULTIPLIERS = {
  standard: 1,
  default: 1,
  auto: 1,
  priority: 2,
  fast: 2,
  ultrafast: 2,
  flex: 0.5,
  batch: 0.5,
};

function toFiniteNonNegNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return null;
  return num;
}

function firstFiniteNonNeg(...values) {
  for (const v of values) {
    const num = toFiniteNonNegNumber(v);
    if (num !== null) return num;
  }
  return null;
}

function roundUsd(value) {
  if (!Number.isFinite(value)) return null;
  return value > 0 ? Number(value.toFixed(6)) : 0;
}

function addUsd(a, b) {
  const aValid = typeof a === "number" && Number.isFinite(a);
  const bValid = typeof b === "number" && Number.isFinite(b);
  if (!aValid && !bValid) return null;
  return roundUsd((aValid ? a : 0) + (bValid ? b : 0));
}

/**
 * Validates an optional USD budget cap parameter.
 * Returns `undefined` when omitted, returns the finite positive number when valid,
 * and throws a clear Error for zero, negative, non-numeric, or non-finite values.
 */
export function assertOptionalMaxBudgetUsd(value, fieldName = "maxBudgetUsd", contextLabel = "") {
  if (value === undefined) return undefined;
  const prefix = contextLabel ? `${contextLabel}: ` : "";
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    const received =
      value === null
        ? "null"
        : Array.isArray(value)
          ? "array"
          : typeof value === "number"
            ? String(value)
            : typeof value === "string"
              ? JSON.stringify(value)
              : typeof value;
    throw new Error(`${prefix}'${fieldName}' must be a finite positive number (USD > 0), received ${received}.`);
  }
  return value;
}

/**
 * Formats a finite USD amount into a compact, readable dollar string (e.g. "$0.00", "$0.0042", "$1.50").
 * Returns null if value is not a finite number.
 */
export function formatUsd(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  if (value === 0) return "$0.00";
  const abs = Math.abs(value);
  const sign = value < 0 ? "-" : "";
  if (abs < 0.0001) return `${sign}$${abs.toFixed(6).replace(/0+$/, "").replace(/\.$/, "")}`;
  if (abs < 0.01) return `${sign}$${abs.toFixed(4).replace(/0+$/, "").replace(/\.$/, "")}`;
  if (abs < 10) {
    const fixed4 = abs.toFixed(4);
    const trimmed = fixed4.replace(/0+$/, "");
    const parts = trimmed.split(".");
    const decimals = parts[1] || "";
    if (decimals.length <= 2) return `${sign}$${abs.toFixed(2)}`;
    return `${sign}$${trimmed}`;
  }
  return `${sign}$${abs.toFixed(2)}`;
}

/**
 * Extracts canonical numeric token counts from any protocol or proxy usage payload.
 * Returns `null` when `rawUsage` is absent or contains no recognized numeric token fields
 * (never fabricates zero usage for missing provider reports).
 */
export function extractNormalizedUsage(rawUsage, options = {}) {
  if (!rawUsage || typeof rawUsage !== "object" || Array.isArray(rawUsage)) return null;

  const protocol = String(options.protocol || "").toLowerCase();
  const hasExplicitPrompt =
    toFiniteNonNegNumber(rawUsage.prompt_tokens) !== null ||
    toFiniteNonNegNumber(rawUsage.prompt_token_count) !== null ||
    toFiniteNonNegNumber(rawUsage.promptTokenCount) !== null;

  const cacheReadRaw = firstFiniteNonNeg(
    rawUsage.prompt_tokens_details?.cached_tokens,
    rawUsage.input_tokens_details?.cached_tokens,
    rawUsage.cache_read_input_tokens,
    rawUsage.cached_tokens,
    rawUsage.cached_content_token_count,
    rawUsage.cachedContentTokenCount,
    rawUsage.prompt_cache_hit_tokens,
  );

  const cacheWriteRaw = firstFiniteNonNeg(
    rawUsage.prompt_tokens_details?.cache_write_tokens,
    rawUsage.input_tokens_details?.cache_write_tokens,
    rawUsage.cache_creation_input_tokens,
    rawUsage.cache_write_input_tokens,
    rawUsage.cache_write_tokens,
    rawUsage.cache_creation_tokens,
  );

  const rawPromptField = firstFiniteNonNeg(
    rawUsage.prompt_tokens,
    rawUsage.input_tokens,
    rawUsage.prompt_token_count,
    rawUsage.promptTokenCount,
    rawUsage.input_token_count,
    rawUsage.inputTokenCount,
  );

  const rawCompletionField = firstFiniteNonNeg(
    rawUsage.completion_tokens,
    rawUsage.output_tokens,
    rawUsage.candidates_token_count,
    rawUsage.candidatesTokenCount,
    rawUsage.output_token_count,
    rawUsage.outputTokenCount,
  );

  const reasoningRaw = firstFiniteNonNeg(
    rawUsage.completion_tokens_details?.reasoning_tokens,
    rawUsage.output_tokens_details?.reasoning_tokens,
    rawUsage.output_tokens_details?.thinking_tokens,
    rawUsage.reasoning_tokens,
    rawUsage.thinking_tokens,
    rawUsage.thoughts_token_count,
    rawUsage.thoughtsTokenCount,
  );

  const rawTotalField = firstFiniteNonNeg(rawUsage.total_tokens, rawUsage.total_token_count, rawUsage.totalTokenCount);

  const hasAnyRecognizedField =
    rawPromptField !== null ||
    rawCompletionField !== null ||
    cacheReadRaw !== null ||
    cacheWriteRaw !== null ||
    reasoningRaw !== null ||
    rawTotalField !== null;

  if (!hasAnyRecognizedField) return null;

  const cachedTokens = cacheReadRaw ?? 0;
  const cacheWriteTokens = cacheWriteRaw ?? 0;
  const reasoningTokens = reasoningRaw ?? 0;

  const isAnthropicSplit =
    !hasExplicitPrompt &&
    (protocol === "anthropic" ||
      protocol === "messages" ||
      toFiniteNonNegNumber(rawUsage.cache_creation_input_tokens) !== null ||
      toFiniteNonNegNumber(rawUsage.cache_read_input_tokens) !== null);

  const promptTokens = isAnthropicSplit
    ? (rawPromptField ?? 0) + cachedTokens + cacheWriteTokens
    : (rawPromptField ?? 0);

  const completionTokens = rawCompletionField ?? 0;
  const computedTotal = promptTokens + completionTokens;
  const totalTokens = isAnthropicSplit ? computedTotal : (rawTotalField ?? computedTotal);

  return {
    promptTokens,
    completionTokens,
    totalTokens,
    cachedTokens,
    cacheWriteTokens,
    reasoningTokens,
  };
}

/**
 * Normalizes any protocol or proxy usage object into the canonical OpenAI-compatible superset
 * carrying `prompt_tokens`, `completion_tokens`, `total_tokens`,
 * `prompt_tokens_details.{cached_tokens, cache_write_tokens}`, and
 * `completion_tokens_details.reasoning_tokens`, while preserving original raw fields.
 */
export function normalizeUsage(rawUsage, options = {}) {
  const counts = extractNormalizedUsage(rawUsage, options);
  if (!counts) return null;

  return {
    ...rawUsage,
    prompt_tokens: counts.promptTokens,
    completion_tokens: counts.completionTokens,
    total_tokens: counts.totalTokens,
    prompt_tokens_details: {
      ...(rawUsage.prompt_tokens_details && typeof rawUsage.prompt_tokens_details === "object"
        ? rawUsage.prompt_tokens_details
        : {}),
      cached_tokens: counts.cachedTokens,
      cache_write_tokens: counts.cacheWriteTokens,
    },
    completion_tokens_details: {
      ...(rawUsage.completion_tokens_details && typeof rawUsage.completion_tokens_details === "object"
        ? rawUsage.completion_tokens_details
        : {}),
      reasoning_tokens: counts.reasoningTokens,
    },
  };
}

/**
 * Normalizes `/v1/chat/completions` usage payloads.
 * - Returns `null` if usage is missing or has no recognized numeric fields.
 * - Preserves minimal standard OpenAI `{ prompt_tokens, completion_tokens, total_tokens? }`
 *   objects verbatim when no non-standard proxy keys or detail fields are present.
 * - Normalizes any non-standard proxy keys or cache/reasoning fields into the shared usage schema.
 */
export function normalizeChatUsage(rawUsage) {
  if (!rawUsage || typeof rawUsage !== "object" || Array.isArray(rawUsage)) return null;
  const counts = extractNormalizedUsage(rawUsage, { protocol: "chat" });
  if (!counts) return null;

  const keys = Object.keys(rawUsage);
  const onlyStandardKeys =
    keys.length > 0 &&
    keys.every((k) => STANDARD_CHAT_USAGE_KEYS.has(k)) &&
    toFiniteNonNegNumber(rawUsage.prompt_tokens) !== null &&
    toFiniteNonNegNumber(rawUsage.completion_tokens) !== null;

  if (onlyStandardKeys) {
    return { ...rawUsage };
  }

  return normalizeUsage(rawUsage, { protocol: "chat" });
}

/**
 * Merges streaming usage events (such as Anthropic `message_start` + `message_delta`
 * or multi-chunk proxy streams) field-by-field without ever overwriting a positive
 * numeric token count with `0`, `null`, or `undefined`.
 */
export function mergeStreamUsage(currentUsage, incomingUsage) {
  if (!incomingUsage || typeof incomingUsage !== "object" || Array.isArray(incomingUsage)) {
    return currentUsage || null;
  }

  const next =
    currentUsage && typeof currentUsage === "object" && !Array.isArray(currentUsage) ? { ...currentUsage } : {};

  for (const [key, val] of Object.entries(incomingUsage)) {
    if (val === undefined || val === null) continue;

    if (typeof val === "number") {
      if (!Number.isFinite(val)) continue;
      const existing = next[key];
      if (typeof existing === "number" && Number.isFinite(existing) && existing > 0 && val <= 0) {
        continue;
      }
      next[key] = val;
      continue;
    }

    if (typeof val === "object" && !Array.isArray(val)) {
      const existingObj = next[key] && typeof next[key] === "object" && !Array.isArray(next[key]) ? next[key] : null;
      next[key] = mergeStreamUsage(existingObj, val);
      continue;
    }

    next[key] = val;
  }

  return Object.keys(next).length > 0 ? next : null;
}

/**
 * Resolves the effective pricing multiplier (and optional tier-specific pricing override)
 * for a given `serviceTier` using `modelMeta.service_tiers`, `pricing` tier tables, or
 * standard known tier defaults.
 */
export function resolveServiceTierPricing(serviceTier, pricing, modelMeta = null) {
  const rawTier = String(serviceTier || "")
    .trim()
    .toLowerCase();
  if (!rawTier || rawTier === "standard" || rawTier === "default" || rawTier === "auto") {
    return { effectivePricing: pricing, multiplier: 1 };
  }

  const normalizedTier = rawTier === "fast" ? "priority" : rawTier;

  // 1. Check modelMeta.service_tiers metadata first
  const tiers = Array.isArray(modelMeta?.service_tiers) ? modelMeta.service_tiers : [];
  const matchedTier = tiers.find(
    (t) =>
      t &&
      typeof t === "object" &&
      (String(t.id || "").toLowerCase() === normalizedTier ||
        String(t.id || "").toLowerCase() === rawTier ||
        String(t.name || "").toLowerCase() === rawTier),
  );
  if (matchedTier) {
    if (matchedTier.pricing && typeof matchedTier.pricing === "object") {
      return { effectivePricing: matchedTier.pricing, multiplier: 1 };
    }
    const metaMult = firstFiniteNonNeg(
      matchedTier.cost_multiplier,
      matchedTier.price_multiplier,
      matchedTier.pricing_multiplier,
      matchedTier.multiplier,
      matchedTier.quota_multiplier,
    );
    if (metaMult !== null && metaMult > 0) {
      return { effectivePricing: pricing, multiplier: metaMult };
    }
  }

  // 2. Check pricing.service_tiers / pricing.tier_multipliers
  const pricingTiers = pricing?.service_tiers || pricing?.tier_multipliers;
  if (pricingTiers && typeof pricingTiers === "object") {
    const entry = pricingTiers[normalizedTier] ?? pricingTiers[rawTier];
    if (typeof entry === "number" && Number.isFinite(entry) && entry > 0) {
      return { effectivePricing: pricing, multiplier: entry };
    }
    if (entry && typeof entry === "object") {
      if (entry.prompt !== undefined || entry.completion !== undefined) {
        return { effectivePricing: entry, multiplier: 1 };
      }
      const entryMult = firstFiniteNonNeg(
        entry.cost_multiplier,
        entry.price_multiplier,
        entry.pricing_multiplier,
        entry.multiplier,
        entry.quota_multiplier,
      );
      if (entryMult !== null && entryMult > 0) {
        return { effectivePricing: pricing, multiplier: entryMult };
      }
    }
  }

  // 3. Fallback to known service_tier defaults
  const defaultMult = DEFAULT_SERVICE_TIER_MULTIPLIERS[normalizedTier] ?? 1;
  return { effectivePricing: pricing, multiplier: defaultMult };
}

export function createEmptyFailedAttemptUsage() {
  return {
    attempts: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    cachedTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    estimatedCostUsd: null,
    missingUsageCalls: 0,
    unpricedCalls: 0,
  };
}

export function createEmptyUsageSummary() {
  return {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    cachedTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    estimatedCostUsd: null,
    reportedUsageCalls: 0,
    missingUsageCalls: 0,
    unpricedCalls: 0,
    failedAttemptUsage: createEmptyFailedAttemptUsage(),
  };
}

function hydrateFailedAttemptUsage(initial) {
  const base = createEmptyFailedAttemptUsage();
  if (!initial || typeof initial !== "object") return base;
  base.attempts = Number(initial.attempts || 0);
  base.promptTokens = Number(initial.promptTokens || 0);
  base.completionTokens = Number(initial.completionTokens || 0);
  base.totalTokens = Number(initial.totalTokens || base.promptTokens + base.completionTokens);
  base.cachedTokens = Number(initial.cachedTokens || 0);
  base.cacheWriteTokens = Number(initial.cacheWriteTokens || 0);
  base.reasoningTokens = Number(initial.reasoningTokens || 0);
  base.estimatedCostUsd =
    typeof initial.estimatedCostUsd === "number" && Number.isFinite(initial.estimatedCostUsd)
      ? roundUsd(initial.estimatedCostUsd)
      : null;
  base.missingUsageCalls = Number(initial.missingUsageCalls || 0);
  base.unpricedCalls = Number(initial.unpricedCalls || 0);
  return base;
}

/**
 * Stateful accumulator for multi-turn agent, session, and failover usage accounting.
 */
export function createUsageAccumulator(initialSummary = null) {
  const state = createEmptyUsageSummary();
  if (initialSummary && typeof initialSummary === "object") {
    state.promptTokens = Number(initialSummary.promptTokens ?? initialSummary.prompt ?? 0);
    state.completionTokens = Number(initialSummary.completionTokens ?? initialSummary.completion ?? 0);
    state.totalTokens = Number(
      initialSummary.totalTokens ?? initialSummary.total ?? state.promptTokens + state.completionTokens,
    );
    state.cachedTokens = Number(initialSummary.cachedTokens ?? initialSummary.cached ?? 0);
    state.cacheWriteTokens = Number(initialSummary.cacheWriteTokens ?? initialSummary.cacheWrite ?? 0);
    state.reasoningTokens = Number(initialSummary.reasoningTokens ?? initialSummary.reasoning ?? 0);
    state.estimatedCostUsd =
      typeof initialSummary.estimatedCostUsd === "number" && Number.isFinite(initialSummary.estimatedCostUsd)
        ? roundUsd(initialSummary.estimatedCostUsd)
        : null;
    state.reportedUsageCalls = Number(initialSummary.reportedUsageCalls || 0);
    state.missingUsageCalls = Number(initialSummary.missingUsageCalls || 0);
    state.unpricedCalls = Number(initialSummary.unpricedCalls || 0);
    state.failedAttemptUsage = hydrateFailedAttemptUsage(initialSummary.failedAttemptUsage);
  }

  function mergeFailedAttemptSummary(failedSummary) {
    if (!failedSummary || typeof failedSummary !== "object") return;
    const f = hydrateFailedAttemptUsage(failedSummary);
    if (f.attempts <= 0 && f.promptTokens <= 0 && f.completionTokens <= 0 && f.missingUsageCalls <= 0) {
      return;
    }
    state.failedAttemptUsage.attempts += f.attempts;
    state.failedAttemptUsage.promptTokens += f.promptTokens;
    state.failedAttemptUsage.completionTokens += f.completionTokens;
    state.failedAttemptUsage.totalTokens += f.totalTokens;
    state.failedAttemptUsage.cachedTokens += f.cachedTokens;
    state.failedAttemptUsage.cacheWriteTokens += f.cacheWriteTokens;
    state.failedAttemptUsage.reasoningTokens += f.reasoningTokens;
    state.failedAttemptUsage.estimatedCostUsd = addUsd(state.failedAttemptUsage.estimatedCostUsd, f.estimatedCostUsd);
    state.failedAttemptUsage.missingUsageCalls += f.missingUsageCalls;
    state.failedAttemptUsage.unpricedCalls += f.unpricedCalls;
    state.estimatedCostUsd = addUsd(state.estimatedCostUsd, f.estimatedCostUsd);
  }

  function recordFailedAttempt(attempt = {}) {
    state.failedAttemptUsage.attempts += 1;
    const counts = extractNormalizedUsage(attempt.usage ?? attempt.partialUsage ?? null, {
      protocol: attempt.protocol,
    });
    if (counts) {
      state.failedAttemptUsage.promptTokens += counts.promptTokens;
      state.failedAttemptUsage.completionTokens += counts.completionTokens;
      state.failedAttemptUsage.totalTokens += counts.totalTokens;
      state.failedAttemptUsage.cachedTokens += counts.cachedTokens;
      state.failedAttemptUsage.cacheWriteTokens += counts.cacheWriteTokens;
      state.failedAttemptUsage.reasoningTokens += counts.reasoningTokens;
    } else {
      state.failedAttemptUsage.missingUsageCalls += 1;
    }
    const cost =
      typeof attempt.estimatedCostUsd === "number" && Number.isFinite(attempt.estimatedCostUsd)
        ? roundUsd(attempt.estimatedCostUsd)
        : null;
    if (cost !== null) {
      state.failedAttemptUsage.estimatedCostUsd = addUsd(state.failedAttemptUsage.estimatedCostUsd, cost);
      state.estimatedCostUsd = addUsd(state.estimatedCostUsd, cost);
    } else if (counts) {
      state.failedAttemptUsage.unpricedCalls += 1;
    }
  }

  function recordCall(turnResult = {}) {
    if (!turnResult || typeof turnResult !== "object") {
      state.missingUsageCalls += 1;
      return;
    }

    if (turnResult.failedAttemptUsage && typeof turnResult.failedAttemptUsage === "object") {
      mergeFailedAttemptSummary(turnResult.failedAttemptUsage);
    } else if (Array.isArray(turnResult.failedAttempts) && turnResult.failedAttempts.length > 0) {
      for (const fa of turnResult.failedAttempts) {
        recordFailedAttempt(fa);
      }
    }

    const counts = extractNormalizedUsage(turnResult.usage, { protocol: turnResult.protocolUsed });
    if (counts) {
      state.promptTokens += counts.promptTokens;
      state.completionTokens += counts.completionTokens;
      state.totalTokens += counts.totalTokens;
      state.cachedTokens += counts.cachedTokens;
      state.cacheWriteTokens += counts.cacheWriteTokens;
      state.reasoningTokens += counts.reasoningTokens;
      state.reportedUsageCalls += 1;
    } else {
      state.missingUsageCalls += 1;
    }

    if (typeof turnResult.estimatedCostUsd === "number" && Number.isFinite(turnResult.estimatedCostUsd)) {
      state.estimatedCostUsd = addUsd(state.estimatedCostUsd, turnResult.estimatedCostUsd);
    } else if (counts) {
      state.unpricedCalls += 1;
    }
  }

  function getSummary() {
    return {
      promptTokens: state.promptTokens,
      completionTokens: state.completionTokens,
      totalTokens: state.totalTokens,
      cachedTokens: state.cachedTokens,
      cacheWriteTokens: state.cacheWriteTokens,
      reasoningTokens: state.reasoningTokens,
      estimatedCostUsd: state.estimatedCostUsd,
      reportedUsageCalls: state.reportedUsageCalls,
      missingUsageCalls: state.missingUsageCalls,
      unpricedCalls: state.unpricedCalls,
      failedAttemptUsage: { ...state.failedAttemptUsage },
    };
  }

  return {
    recordCall,
    recordFailedAttempt,
    mergeFailedAttemptSummary,
    getSummary,
  };
}

/**
 * Summarizes an array of failed attempt records into a `failedAttemptUsage` summary object.
 */
export function summarizeFailedAttempts(failedAttempts = []) {
  if (!Array.isArray(failedAttempts) || failedAttempts.length === 0) return null;
  const acc = createUsageAccumulator();
  for (const fa of failedAttempts) {
    acc.recordFailedAttempt(fa);
  }
  return acc.getSummary().failedAttemptUsage;
}

/**
 * Builds the `worker.tokens` object for `swarm-engine.mjs`, preserving existing `prompt` and
 * `completion` keys while exposing full cache, reasoning, cost, missing-usage, and failover fields.
 */
export function buildWorkerTokensFromUsage(usageSummary = null, fallback = {}) {
  const prompt = Number(usageSummary?.promptTokens ?? usageSummary?.prompt ?? fallback.prompt ?? 0);
  const completion = Number(usageSummary?.completionTokens ?? usageSummary?.completion ?? fallback.completion ?? 0);
  const total = Number(usageSummary?.totalTokens ?? usageSummary?.total ?? prompt + completion);
  const cached = Number(usageSummary?.cachedTokens ?? usageSummary?.cached ?? 0);
  const cacheWrite = Number(usageSummary?.cacheWriteTokens ?? usageSummary?.cacheWrite ?? 0);
  const reasoning = Number(usageSummary?.reasoningTokens ?? usageSummary?.reasoning ?? 0);
  const estimatedCostUsd =
    typeof usageSummary?.estimatedCostUsd === "number" && Number.isFinite(usageSummary.estimatedCostUsd)
      ? roundUsd(usageSummary.estimatedCostUsd)
      : null;
  const reportedUsageCalls = Number(usageSummary?.reportedUsageCalls || 0);
  const missingUsageCalls = Number(usageSummary?.missingUsageCalls || 0);
  const unpricedCalls = Number(usageSummary?.unpricedCalls || 0);
  const failedAttemptUsage = hydrateFailedAttemptUsage(usageSummary?.failedAttemptUsage);

  return {
    prompt,
    completion,
    total,
    cached,
    cacheWrite,
    reasoning,
    estimatedCostUsd,
    reportedUsageCalls,
    missingUsageCalls,
    unpricedCalls,
    failedAttemptUsage,
  };
}

/**
 * Aggregates multiple usage summaries or worker `tokens` objects into a single unified summary.
 */
export function aggregateUsageSummaries(items = []) {
  const total = createEmptyUsageSummary();
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const prompt = Number(item.promptTokens ?? item.prompt ?? 0);
    const completion = Number(item.completionTokens ?? item.completion ?? 0);
    total.promptTokens += prompt;
    total.completionTokens += completion;
    total.totalTokens += Number(item.totalTokens ?? item.total ?? prompt + completion);
    total.cachedTokens += Number(item.cachedTokens ?? item.cached ?? 0);
    total.cacheWriteTokens += Number(item.cacheWriteTokens ?? item.cacheWrite ?? 0);
    total.reasoningTokens += Number(item.reasoningTokens ?? item.reasoning ?? 0);
    if (typeof item.estimatedCostUsd === "number" && Number.isFinite(item.estimatedCostUsd)) {
      total.estimatedCostUsd = addUsd(total.estimatedCostUsd, item.estimatedCostUsd);
    }
    total.reportedUsageCalls += Number(item.reportedUsageCalls || 0);
    total.missingUsageCalls += Number(item.missingUsageCalls || 0);
    total.unpricedCalls += Number(item.unpricedCalls || 0);

    if (item.failedAttemptUsage && typeof item.failedAttemptUsage === "object") {
      const f = hydrateFailedAttemptUsage(item.failedAttemptUsage);
      total.failedAttemptUsage.attempts += f.attempts;
      total.failedAttemptUsage.promptTokens += f.promptTokens;
      total.failedAttemptUsage.completionTokens += f.completionTokens;
      total.failedAttemptUsage.totalTokens += f.totalTokens;
      total.failedAttemptUsage.cachedTokens += f.cachedTokens;
      total.failedAttemptUsage.cacheWriteTokens += f.cacheWriteTokens;
      total.failedAttemptUsage.reasoningTokens += f.reasoningTokens;
      total.failedAttemptUsage.estimatedCostUsd = addUsd(total.failedAttemptUsage.estimatedCostUsd, f.estimatedCostUsd);
      total.failedAttemptUsage.missingUsageCalls += f.missingUsageCalls;
      total.failedAttemptUsage.unpricedCalls += f.unpricedCalls;
    }
  }
  return total;
}

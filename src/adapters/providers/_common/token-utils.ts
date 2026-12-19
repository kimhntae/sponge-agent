import type { UsageAggregator } from "../../../platform/observability/usage.js";

export type TokenUsageParams = {
  sessionKey: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
};

/**
 * Context occupancy of a single LLM call: input tokens that are not cached
 * (`inputTokens`) plus the cached tokens that still occupy the window
 * (`cacheReadTokens` + `cacheWriteTokens`). Anthropic reports cached tokens
 * separately from `input_tokens`, so they must be added back for an accurate
 * occupancy figure. Missing cache fields degrade to 0.
 */
export function callOccupancy(u: {
  inputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}): number {
  return u.inputTokens + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0);
}

/**
 * Whether a call reported any token usage at all. Only a call that reported nothing is "no usage".
 * Anthropic reports cached tokens apart from `input_tokens`, so a full cache hit can have input 0 while
 * output and cache tokens are real; a server that omits prompt tokens can still report output tokens.
 * Every place that decides "is there usage to record or return" uses this one rule.
 */
export function hasReportedUsage(u: {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}): boolean {
  return u.inputTokens + u.outputTokens + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0) > 0;
}

export function recordTokenUsage(
  aggregator: UsageAggregator,
  params: TokenUsageParams,
): void {
  if (!hasReportedUsage(params)) return;
  aggregator.record({
    sessionKey: params.sessionKey,
    model: params.model,
    inputTokens: params.inputTokens,
    outputTokens: params.outputTokens,
    cacheReadTokens: params.cacheReadTokens,
    cacheWriteTokens: params.cacheWriteTokens,
    recordedAt: Date.now(),
  });
}

/**
 * Splits a prompt count that already includes cached tokens (openai `prompt_tokens`, gemini `promptTokenCount`)
 * into the contract shape: `inputTokens` excludes cache tokens, `cacheReadTokens` carries them (0 when the
 * server reports none). The cached part is clamped to the prompt count so a bad report cannot go negative.
 */
export function splitCachedPrompt(
  promptTokens: number,
  cachedTokens: number | undefined | null,
): { inputTokens: number; cacheReadTokens: number } {
  const cached = Math.min(Math.max(cachedTokens ?? 0, 0), promptTokens);
  return { inputTokens: promptTokens - cached, cacheReadTokens: cached };
}

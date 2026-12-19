// ---------------------------------------------------------------------------
// TTFT (Time To First Token) — the time until the first delta of a streaming response.
//
// A metric for comparing provider responsiveness. The fallback chain switches among several candidates
// (`core/models/candidate-chain.ts`), but so far there was no data to tell which one is faster.
//
// ⚠️ **The name "first token" does not refer to the same thing across providers.**
// As the onChunk contract in `contracts/execution.ts` already states, anthropic, openai, and gemini
// deliver deltas at token granularity, but claudecode delivers completed assistant messages via
// `stream-json`, so it is at **message block granularity**. Therefore, claudecode's figure
// means "up to the first block" and is not directly comparable with other providers. A comment alone
// does not reach data readers, so `granularity` is recorded **attached to each measured value**.
// Each executor states its own granularity (`TtftContext.granularity` in `adapters/providers/_common/chunk-wrapper.ts`),
// because it is a fact of how that executor streams, not of the provider's name.
//
// Pure functions with no IO. Timestamps are passed in as arguments (`Date.now()` is not called here).
// ---------------------------------------------------------------------------

/**
 * Granularity of the measured target.
 * - `token`: token-level deltas (anthropic, openai, gemini) — true TTFT
 * - `block`: completed message-block deltas (claudecode) — up to the first block. Not comparable with token
 */
export type TtftGranularity = "token" | "block";

export type TtftSample = {
  provider: string;
  model: string;
  ttftMs: number;
  granularity: TtftGranularity;
};

/**
 * Elapsed time in ms until the first delta.
 *
 * No value is produced for untrusted input (`undefined`) — the same discipline as
 * `computeContextWarning`, which raises no warning for an unknown or non-positive denominator.
 * Returning 0 would be read as "very fast" and would skew the average. Absence stays absent.
 */
export function computeTtftMs(startedAt: number, firstChunkAt: number): number | undefined {
  if (!Number.isFinite(startedAt) || !Number.isFinite(firstChunkAt)) return undefined;
  if (startedAt <= 0 || firstChunkAt <= 0) return undefined;
  const elapsed = firstChunkAt - startedAt;
  // A negative elapsed time caused by the clock running backwards (e.g. NTP correction) is not recorded.
  if (elapsed < 0) return undefined;
  return elapsed;
}

export type TtftAggregate = {
  provider: string;
  model: string;
  granularity: TtftGranularity;
  sampleCount: number;
  totalMs: number;
  minMs: number;
  maxMs: number;
  /** Average in ms, rounded. */
  averageMs: number;
};

/**
 * Adds one sample to an existing aggregate (pure — does not mutate the input and returns a new object).
 *
 * Samples of different granularity are **never mixed** — callers split keys by provider, so in practice
 * this does not happen, but if mixed, the aggregate is meaningless, so the existing granularity is kept.
 */
export function foldTtftSample(
  existing: TtftAggregate | undefined,
  sample: TtftSample,
): TtftAggregate {
  if (!existing) {
    return {
      provider: sample.provider,
      model: sample.model,
      granularity: sample.granularity,
      sampleCount: 1,
      totalMs: sample.ttftMs,
      minMs: sample.ttftMs,
      maxMs: sample.ttftMs,
      averageMs: sample.ttftMs,
    };
  }
  const sampleCount = existing.sampleCount + 1;
  const totalMs = existing.totalMs + sample.ttftMs;
  return {
    ...existing,
    sampleCount,
    totalMs,
    minMs: Math.min(existing.minMs, sample.ttftMs),
    maxMs: Math.max(existing.maxMs, sample.ttftMs),
    averageMs: Math.round(totalMs / sampleCount),
  };
}

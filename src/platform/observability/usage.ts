// ---------------------------------------------------------------------------
// Usage aggregator (P11)
//
// Tracks token usage per session and model, in memory only (never persisted).
// 2026-08-23: Provider responsiveness (TTFT) is also recorded by this aggregator, so `usage.get`
// consumers can read it without extra wiring. The aggregation logic itself lives in the pure
// function (`foldTtftSample`) in `core/observability/ttft.ts`; this file only stores the results.
// ---------------------------------------------------------------------------
import { foldTtftSample, type TtftAggregate, type TtftSample } from "../../core/observability/ttft.js";

export type UsageSample = {
  sessionKey: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** Unix timestamp (ms). */
  recordedAt: number;
};

export type UsageAggregate = {
  sessionKey: string;
  model: string;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheReadTokens: number;
  totalCacheWriteTokens: number;
  sampleCount: number;
  lastRecordedAt: number;
};

// ---------------------------------------------------------------------------
// UsageAggregator
// ---------------------------------------------------------------------------

export class UsageAggregator {
  /** "sessionKey:model" → aggregate */
  private readonly aggregates = new Map<string, UsageAggregate>();

  /** "provider:model" → TTFT aggregate. Its key scheme differs from usage because responsiveness
   *  is a property of the **provider choice**, not of the session. */
  private readonly ttft = new Map<string, TtftAggregate>();

  /**
   * Records one TTFT sample. Responses that produced no delta are never passed here:
   * filling a missing value with 0 would read as "very fast" and skew the average.
   */
  recordTtft(sample: TtftSample): void {
    const key = `${sample.provider}:${sample.model}`;
    this.ttft.set(key, foldTtftSample(this.ttft.get(key), sample));
  }

  listTtft(): TtftAggregate[] {
    return [...this.ttft.values()];
  }

  record(sample: UsageSample): void {
    const key = `${sample.sessionKey}:${sample.model}`;
    const existing = this.aggregates.get(key);
    if (existing) {
      existing.totalInputTokens += sample.inputTokens;
      existing.totalOutputTokens += sample.outputTokens;
      existing.totalCacheReadTokens += sample.cacheReadTokens ?? 0;
      existing.totalCacheWriteTokens += sample.cacheWriteTokens ?? 0;
      existing.sampleCount += 1;
      existing.lastRecordedAt = sample.recordedAt;
    } else {
      this.aggregates.set(key, {
        sessionKey: sample.sessionKey,
        model: sample.model,
        totalInputTokens: sample.inputTokens,
        totalOutputTokens: sample.outputTokens,
        totalCacheReadTokens: sample.cacheReadTokens ?? 0,
        totalCacheWriteTokens: sample.cacheWriteTokens ?? 0,
        sampleCount: 1,
        lastRecordedAt: sample.recordedAt,
      });
    }
  }

  list(): UsageAggregate[] {
    return [...this.aggregates.values()].sort((a, b) => b.lastRecordedAt - a.lastRecordedAt);
  }

  totalTokens(): { input: number; output: number } {
    let input = 0;
    let output = 0;
    for (const agg of this.aggregates.values()) {
      input += agg.totalInputTokens;
      output += agg.totalOutputTokens;
    }
    return { input, output };
  }

  reset(): void {
    this.aggregates.clear();
  }
}

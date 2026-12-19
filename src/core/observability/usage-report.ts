/**
 * core/observability/usage-report.ts
 *
 * `/usage` — per-model token usage for this session. Amounts are not covered (prices are
 * external information that sponge cannot control, so it was decided not to display them).
 */
import type { UsageRow } from "../../contracts/gateway/command-responses.js";

/** Token usage of one model — its shape lives with the `usage.get` response contract. */
export type { UsageRow };

const sumTokens = (r: UsageRow): number =>
  r.totalInputTokens + r.totalOutputTokens + r.totalCacheReadTokens + r.totalCacheWriteTokens;

/** Merges rows of the same model (aggregated several times in a session) and keeps first-seen order. */
function mergeByModel(rows: UsageRow[]): UsageRow[] {
  const merged = new Map<string, UsageRow>();
  for (const r of rows) {
    const prev = merged.get(r.model);
    merged.set(
      r.model,
      prev
        ? {
            model: r.model,
            totalInputTokens: prev.totalInputTokens + r.totalInputTokens,
            totalOutputTokens: prev.totalOutputTokens + r.totalOutputTokens,
            totalCacheReadTokens: prev.totalCacheReadTokens + r.totalCacheReadTokens,
            totalCacheWriteTokens: prev.totalCacheWriteTokens + r.totalCacheWriteTokens,
          }
        : { ...r },
    );
  }
  return [...merged.values()];
}

export type UsageSummary = {
  /** One row per model, with its summed token count. */
  models: Array<UsageRow & { total: number }>;
  /** Sum over all models. */
  total: number;
};

/** Merges rows of the same model and totals them. Layout belongs to the screen that shows it. */
export function summarizeUsage(rows: UsageRow[]): UsageSummary {
  const models = mergeByModel(rows).map((r) => ({ ...r, total: sumTokens(r) }));
  return { models, total: models.reduce((acc, r) => acc + r.total, 0) };
}

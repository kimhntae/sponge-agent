/**
 * core/system-jobs/metering.ts
 *
 * Adds up what one system job run cost — model calls and tokens — from the usage each call reports.
 * Pure: the queue wraps the executor and feeds every reply's `usage` through `addUsage`.
 */
import type { AttemptOutput } from "../../contracts/execution.js";

export type RunUsage = {
  readonly llmCalls: number;
  readonly tokens: { readonly input: number; readonly output: number; readonly cacheRead: number; readonly cacheWrite: number };
  /** The model of the last call that reported one. */
  readonly model: string | undefined;
};

export const EMPTY_USAGE: RunUsage = {
  llmCalls: 0,
  tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  model: undefined,
};

/** One more call. A reply without `usage` still counts as a call; it adds no tokens. */
export function addUsage(total: RunUsage, usage: AttemptOutput["usage"]): RunUsage {
  if (!usage) return { ...total, llmCalls: total.llmCalls + 1 };
  return {
    llmCalls: total.llmCalls + 1,
    tokens: {
      input: total.tokens.input + usage.inputTokens,
      output: total.tokens.output + usage.outputTokens,
      cacheRead: total.tokens.cacheRead + (usage.cacheReadTokens ?? 0),
      cacheWrite: total.tokens.cacheWrite + (usage.cacheWriteTokens ?? 0),
    },
    model: usage.model,
  };
}

// ---------------------------------------------------------------------------
// Auto-compaction trigger decision (pure)
//
// Thresholds are not defined here. This module reinterprets the context warning levels
// (60% warn / 80% danger) owned solely by `core/observability/context-usage.ts` as they are.
// So the moment the CLI shows the "Context low" warning matches, by definition, the moment
// compaction actually runs. Writing 0.8 again here would let the two values drift apart someday.
// ---------------------------------------------------------------------------

import { computeContextWarning } from "../observability/context-usage.js";

/**
 * Returns `true` when context occupancy reaches the danger level (80%).
 *
 * Returns `false` when the window size is unknown or occupancy is 0, so that an unreliable verdict
 * does not incur LLM summarization cost the user never requested
 * (the same discipline `computeContextWarning` follows when it returns "none" for the same reason).
 */
export function shouldAutoCompact(
  occupiedTokens: number,
  windowTokens: number | undefined,
): boolean {
  return computeContextWarning(occupiedTokens, windowTokens).level === "danger";
}

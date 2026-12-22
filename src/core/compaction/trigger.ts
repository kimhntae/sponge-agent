// ---------------------------------------------------------------------------
// Auto-compaction trigger decision (pure)
//
// Thresholds are not defined here. This module reinterprets the context warning levels
// (60% warn / 80% danger) owned solely by `core/observability/context-usage.ts` as they are.
// So the moment the CLI shows the "Context low" warning matches, by definition, the moment
// compaction actually runs. Writing 0.8 again here would let the two values drift apart someday.
// ---------------------------------------------------------------------------

import type { AttemptCutOff } from "../../contracts/execution.js";
import { computeContextWarning } from "../observability/context-usage.js";

/**
 * Whether the run that just answered is followed by compaction: when context occupancy reaches the danger level
 * (80%), or at any occupancy when the answer itself was cut off because the context filled (`context-full`).
 *
 * The 80% verdict is `false` when the window size or the occupancy is unknown, or the occupancy is 0, so that an
 * unreliable verdict does not incur LLM summarization cost the user never requested
 * (the same discipline `computeContextWarning` follows when it returns "none" for the same reason).
 * `context-full` needs neither number: the provider has already said the conversation does not fit.
 */
export function shouldAutoCompact(
  occupiedTokens: number | undefined,
  windowTokens: number | undefined,
  cutOff?: AttemptCutOff,
): boolean {
  if (cutOff === "context-full") return true;
  return occupiedTokens !== undefined && computeContextWarning(occupiedTokens, windowTokens).level === "danger";
}

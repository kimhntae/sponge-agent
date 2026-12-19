// ---------------------------------------------------------------------------
// Context-usage warning calculation (pure)
//
// Computes how full the model's context window is, based on the most recent
// LLM call's occupancy (input + cache tokens), and maps it to a warning level.
// No IO — core layer.
// ---------------------------------------------------------------------------

export type ContextWarningLevel = "none" | "warn" | "danger";

export type ContextWarning = {
  level: ContextWarningLevel;
  occupiedTokens: number;
  windowTokens: number;
  /** 0..100, rounded. */
  percentUsed: number;
  /** 100 - percentUsed, clamped to 0..100. */
  percentRemaining: number;
};

/**
 * The warning levels, as ratios (0..1) of the window: 60% warn, 80% danger. Fixed — no setting
 * changes them, and auto-compaction (`core/compaction/trigger.ts`) reads the same danger level.
 */
export const CONTEXT_THRESHOLDS = { warn: 0.6, danger: 0.8 } as const;

const NONE: ContextWarning = {
  level: "none",
  occupiedTokens: 0,
  windowTokens: 0,
  percentUsed: 0,
  percentRemaining: 100,
};

/**
 * Compute the context-usage warning.
 *
 * Suppressed (level "none") when the window is unknown/non-positive or when
 * occupancy is non-positive — we never raise a warning we can't trust.
 */
export function computeContextWarning(
  occupiedTokens: number,
  windowTokens: number | undefined,
): ContextWarning {
  if (windowTokens === undefined || windowTokens <= 0 || occupiedTokens <= 0) {
    return NONE;
  }

  const ratio = occupiedTokens / windowTokens;
  const percentUsed = Math.min(100, Math.max(0, Math.round(ratio * 100)));
  const percentRemaining = 100 - percentUsed;

  let level: ContextWarningLevel = "none";
  if (ratio >= CONTEXT_THRESHOLDS.danger) level = "danger";
  else if (ratio >= CONTEXT_THRESHOLDS.warn) level = "warn";

  return { level, occupiedTokens, windowTokens, percentUsed, percentRemaining };
}

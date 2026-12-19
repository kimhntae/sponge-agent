/**
 * Who triggered the compaction.
 *
 * - `manual` — a user request (`sessions.compact` RPC). The default for `runtime.compactSession()`.
 * - `auto` — the runtime triggers it itself at run end once occupancy hits the threshold (`trigger.ts`).
 * - `overflow` — retries after a provider context-overflow failure (`CompactionManager.runWithCompaction`).
 *
 * `manual` and `auto` replace the session transcript with a summary; `overflow` only shrinks
 * that run's message array.
 * Neither deletes the on-disk jsonl (see the header comment in `app/compaction/compaction-manager.ts`).
 */
export type CompactionTrigger = "overflow" | "manual" | "auto";

/**
 * Why a compaction request found nothing to cut. A code, not display text: the runtime picks the user-facing
 * sentence from the copy catalog, while logs and error messages carry this value as it is.
 */
export type CompactionSkipReason = "pruning did not reduce context";

export type CompactionResult =
  | {
      ok: true;
      compacted: true;
      /**
       * The compacted context itself: the artifact the caller applies to the next attempt or session.
       *
       * The previous contract returned only statistics, so `runWithCompaction` had no way to get the
       * compaction result and retried the same overflowing context, which failed every time.
       * The artifact must go in the return value for compaction to actually take effect.
       */
      entries: ContextEntry[];
      tokensBefore: number;
      tokensAfter: number;
      entriesRemoved: number;
      compactionCount: number;
      summary?: string;
    }
  | { ok: true; compacted: false; reason: CompactionSkipReason }
  | {
      ok: false;
      error: string;
      /**
       * Set when the call asked for a summary only (`onSummaryFailure: "fail"`) and the summary call produced
       * none: the reason code the strategy gave (`timeout`, `aborted`, an error kind such as `rate_limit`, a
       * cut-off such as `output-limit`, or `empty`). The caller words it for the user; `error` carries it for logs.
       */
      summaryFailure?: string;
    };

// ---------------------------------------------------------------------------
// In-memory context message types (used by pruner)
// ---------------------------------------------------------------------------

export type ContextTextBlock = { type: "text"; text: string };

export type ContextToolResultBlock = {
  type: "tool_result";
  tool_use_id: string;
  content: string | ContextTextBlock[];
};

export type ContextContentBlock = ContextTextBlock | ContextToolResultBlock;

export type ContextEntry = {
  role: "user" | "assistant";
  content: string | ContextContentBlock[];
  /**
   * Marks the leading compaction seed pair (the summary of the earlier conversation, see
   * `compaction-seed.ts`). Hard-clear never drops these: losing them would silently strip the retry of
   * all earlier context. The pruner cannot see `runId`, so the caller sets this flag.
   */
  isCompactionSeed?: boolean;
};

// ---------------------------------------------------------------------------
// Pruning settings
// ---------------------------------------------------------------------------

export type PruningSettings = {
  /** Start trimming oversized tool results when chars/charWindow reaches this ratio (default 0.30). */
  trimAtRatio: number;
  /** Start dropping old turns when chars/charWindow reaches this ratio (default 0.50). */
  dropAtRatio: number;
  /** Number of most-recent assistant messages to always keep intact (default 3). */
  protectLastAssistants: number;
  toolResultTrim: {
    /** Tool-result length above which trimming kicks in (default 4 000). */
    thresholdChars: number;
    /** Chars to keep from the start of the result (default 1 500). */
    leadChars: number;
    /** Chars to keep from the end of the result (default 1 500). */
    trailChars: number;
  };
};

export const DEFAULT_PRUNING_SETTINGS: PruningSettings = {
  trimAtRatio: 0.3,
  dropAtRatio: 0.5,
  protectLastAssistants: 3,
  toolResultTrim: {
    thresholdChars: 4_000,
    leadChars: 1_500,
    trailChars: 1_500,
  },
};

// ---------------------------------------------------------------------------
// Compaction state (in memory, per sessionId — reported back as `compactionCount`)
// ---------------------------------------------------------------------------

export type CompactionState = {
  compactionCount: number;
};

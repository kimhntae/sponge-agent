// ---------------------------------------------------------------------------
// CompactionManager — overflow retry logic with in-memory pruning
//
// When a run fails with a context-overflow error the manager:
//   1. Prunes the in-memory message array (soft-trim or hard-clear)
//   2. Retries the run with the compacted context (up to COMPACTION_MAX_ATTEMPTS attempts)
//
// If pruning cannot reduce context enough, or all retries fail, it throws.
//
// **The disk is not touched.** In-memory compaction aims to cut LLM call cost, while
// the jsonl transcript is an append-only record for audit and debugging, so its lifecycle differs.
// Previously one call did both. On the LLM summary path, firstKeptIndex was always 0, so the
// whole file was rewritten with identical content, which was pointless IO.
// ---------------------------------------------------------------------------

import {
  CompactionFailureError,
  isContextOverflowError,
} from "../../core/compaction/overflow.js";
import { charWindowForTokens, pruneContextMessages } from "../../core/compaction/pruner.js";
import { estimateTokensForContent } from "../../core/compaction/token-estimate.js";
import type { StoreSessionKey } from "../../contracts/routing/store-session-key.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import {
  DEFAULT_PRUNING_SETTINGS,
  type CompactionResult,
  type CompactionState,
  type CompactionTrigger,
  type ContextEntry,
} from "../../core/compaction/types.js";
import { errorMessage } from "../../contracts/errors.js";

// ---------------------------------------------------------------------------
// CompactionStrategy — pluggable LLM-based summarisation (optional)
// ---------------------------------------------------------------------------

/**
 * The summary call ran and failed. `failed` is the reason code the strategy also logs (`timeout`, `aborted`, an
 * error kind such as `rate_limit`, a cut-off such as `output-limit`), so a caller that only applies a summary can
 * say why there is none instead of reporting what the fallback pruning found.
 */
export type SummaryFailure = { readonly failed: string };

export type CompactionStrategy = {
  /**
   * Summarise the given entries into a compact representation.
   * Returns `null` when there is no summary without the call failing (nothing to summarise, an empty answer),
   * and a `SummaryFailure` when the call itself failed.
   * `signal`, when given, cuts the summary short (it then fails with `aborted`); without it only the strategy's own time limit applies.
   */
  summarise(
    entries: ContextEntry[],
    context: { readonly sessionKey: StoreSessionKey; readonly signal?: AbortSignal },
  ): Promise<ContextEntry[] | SummaryFailure | null>;
};

/**
 * The session being compacted. `sessionId` keys the compaction state (it changes on `/clear`); `sessionKey` is
 * passed to the strategy, which needs it to decide what this session may be given (the summary language
 * comes from the user profile only in a session allowed to read it, spec PM-25) and to bill the summary call to
 * the session's project.
 */
export type CompactionSession = { readonly sessionId: string; readonly sessionKey: StoreSessionKey };

/**
 * Per-call options. `signal` is the lifetime of the run that triggered compaction: aborting the run cuts the
 * summary call short (the strategy fails with `aborted` and pruning takes over; the next attempt then sees the abort).
 * Manual and automatic compaction run outside a run, so they pass none.
 *
 * `contextWindowTokens` is the context window of the model the conversation is sent to. The fallback pruning
 * (after the summary fails) measures the conversation against it; without it, against `COMPACTION_CHAR_WINDOW`.
 * It is per call because each attempt of a run may use a different model.
 */
export type CompactionCallOptions = {
  readonly signal?: AbortSignal;
  readonly contextWindowTokens?: number;
  /**
   * What happens when a strategy is wired but yields no summary. `prune` (the default, the overflow retry) falls
   * back to pruning. `fail` is for callers that apply only a summary (manual and automatic compaction): they would
   * discard a pruned result, and reporting it hid the failed summary behind "nothing to trim" or "empty summary".
   * They get `ok:false` with `summaryFailure` instead.
   */
  readonly onSummaryFailure?: "prune" | "fail";
};

// ---------------------------------------------------------------------------
// CompactionManager options
// ---------------------------------------------------------------------------

export type CompactionManagerOptions = {
  /** Optional LLM-based strategy (used before pruning when available). */
  strategy?: CompactionStrategy;
  /**
   * Observes retries and compaction results. When not injected, it stays silent.
   *
   * This loop had no logging, so the defect where "compaction never reduces context at all"
   * stayed hidden for a long time. Failures appeared to the user only as CompactionFailureError.
   */
  logger?: StructuredLogger;
};

// ---------------------------------------------------------------------------
// CompactionManager
// ---------------------------------------------------------------------------

/** Max total run attempts including the initial one. */
export const COMPACTION_MAX_ATTEMPTS = 3;
/**
 * Char window the fallback pruning measures against when the model's window is unknown. It is a plain char
 * count, independent of the token estimate, and was chosen as a mid-size window for English text. With a known
 * window the pruning measures estimated tokens against it instead.
 */
export const COMPACTION_CHAR_WINDOW = 400_000;

export class CompactionManager {
  private readonly maxAttempts = COMPACTION_MAX_ATTEMPTS;
  private readonly strategy: CompactionStrategy | undefined;
  private readonly logger: StructuredLogger | undefined;

  /** sessionId → compaction state. Each session tracks its own jsonl transcript independently. */
  private readonly state = new Map<string, CompactionState>();

  constructor(options: CompactionManagerOptions = {}) {
    this.strategy = options.strategy;
    this.logger = options.logger;
  }

  // ---------------------------------------------------------------------------
  // runWithCompaction — the main loop
  // ---------------------------------------------------------------------------

  async runWithCompaction<T>(
    session: CompactionSession,
    getMessages: () => ContextEntry[],
    run: (messages: ContextEntry[]) => Promise<T>,
    trigger: CompactionTrigger = "overflow",
    options: CompactionCallOptions = {},
  ): Promise<T> {
    let messages = getMessages();
    let lastError: unknown;

    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      try {
        const result = await run(messages);
        return result;
      } catch (error) {
        lastError = error;

        if (!isContextOverflowError(error)) {
          // Non-overflow errors are not retried
          throw error;
        }

        if (attempt === this.maxAttempts) {
          break;
        }

        // Attempt compaction before retry
        const compacted = await this.compact(session, messages, options);
        // Two different causes, logged under different events: compaction itself threw, or it ran and had
        // nothing left to remove. Either way the reason goes into the log and the error message.
        if (!compacted.ok) {
          this.logger?.warn("compaction.failed", {
            sessionId: session.sessionId,
            trigger,
            attempt,
            maxAttempts: this.maxAttempts,
            error: compacted.error,
          });
          throw new CompactionFailureError(
            `Compaction failed (attempt ${attempt}/${this.maxAttempts}): ${compacted.error}`,
            error,
          );
        }
        if (!compacted.compacted) {
          this.logger?.warn("compaction.not_reduced", {
            sessionId: session.sessionId,
            trigger,
            attempt,
            maxAttempts: this.maxAttempts,
            reason: compacted.reason,
          });
          throw new CompactionFailureError(
            `Compaction did not reduce context (attempt ${attempt}/${this.maxAttempts}): ${compacted.reason}`,
            error,
          );
        }

        // Feed the compaction output into the next attempt. The previous implementation re-read
        // `getMessages()` and put it back, but `compact()` does not mutate the caller's array, so
        // that was an identity operation. Every retry failed again with the same overflowing context.
        messages = compacted.entries;
        this.logger?.info("compaction.retry", {
          sessionId: session.sessionId,
          trigger,
          attempt,
          maxAttempts: this.maxAttempts,
          tokensBefore: compacted.tokensBefore,
          tokensAfter: compacted.tokensAfter,
          entriesRemoved: compacted.entriesRemoved,
        });
      }
    }

    this.logger?.warn("compaction.exhausted", {
      sessionId: session.sessionId,
      trigger,
      maxAttempts: this.maxAttempts,
      error: errorMessage(lastError),
    });
    throw new CompactionFailureError(
      `All ${this.maxAttempts} attempt(s) failed with context overflow`,
      lastError,
    );
  }

  // ---------------------------------------------------------------------------
  // compact — perform one compaction cycle
  // ---------------------------------------------------------------------------

  async compact(
    session: CompactionSession,
    entries: ContextEntry[],
    options: CompactionCallOptions = {},
  ): Promise<CompactionResult> {
    const { sessionId } = session;
    try {
      const tokensBefore = countTokens(entries);
      const prevState = this.state.get(sessionId) ?? { compactionCount: 0 };

      // 1. Try LLM-based strategy first
      if (this.strategy) {
        const summarised = await this.strategy.summarise(entries, {
          sessionKey: session.sessionKey,
          ...(options.signal !== undefined ? { signal: options.signal } : {}),
        });
        if (Array.isArray(summarised)) {
          const tokensAfter = countTokens(summarised);
          const nextState: CompactionState = { compactionCount: prevState.compactionCount + 1 };
          this.state.set(sessionId, nextState);
          return {
            ok: true,
            compacted: true,
            entries: summarised,
            tokensBefore,
            tokensAfter,
            entriesRemoved: entries.length - summarised.length,
            compactionCount: nextState.compactionCount,
            summary: extractSummary(summarised),
          };
        }
        if (options.onSummaryFailure === "fail") {
          const reason = summarised === null ? "empty" : summarised.failed;
          return { ok: false, error: `summary failed: ${reason}`, summaryFailure: reason };
        }
      }

      // 2. Fall back to in-memory pruning, measured against the model's window when it is known
      const charWindow =
        options.contextWindowTokens === undefined
          ? COMPACTION_CHAR_WINDOW
          : charWindowForTokens(entries, options.contextWindowTokens);
      const pruneResult = pruneContextMessages(entries, charWindow, DEFAULT_PRUNING_SETTINGS);

      if (pruneResult.entriesRemoved === 0 && pruneResult.tokensBefore <= pruneResult.tokensAfter) {
        return {
          ok: true,
          compacted: false,
          reason: "pruning did not reduce context",
        };
      }

      const nextState: CompactionState = { compactionCount: prevState.compactionCount + 1 };
      this.state.set(sessionId, nextState);

      return {
        ok: true,
        compacted: true,
        entries: pruneResult.entries,
        tokensBefore: pruneResult.tokensBefore,
        tokensAfter: pruneResult.tokensAfter,
        entriesRemoved: pruneResult.entriesRemoved,
        compactionCount: nextState.compactionCount,
      };
    } catch (err) {
      return {
        ok: false,
        error: errorMessage(err),
      };
    }
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** The same estimate the pruner and the `/context` table use — one rule, so the figures agree. */
function countTokens(entries: ContextEntry[]): number {
  return entries.reduce((sum, e) => sum + estimateTokensForContent(e.content), 0);
}

function extractSummary(entries: ContextEntry[]): string | undefined {
  const assistant = entries.find((e) => e.role === "assistant");
  if (!assistant) return undefined;
  if (typeof assistant.content === "string") return assistant.content;
  const textBlock = assistant.content.find((b) => b.type === "text");
  return textBlock?.type === "text" ? textBlock.text : undefined;
}

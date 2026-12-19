/**
 * adapters/channels/telegram/send-retry.ts
 *
 * Separates send failures into "errors Telegram responded with" and "errors where the request never
 * arrived."
 *
 * Why it is needed: the plain-text retry is meant to rescue Markdown parse failures, but it has no
 * effect on transport failures where the request never even reached Telegram's parser.
 * Retrying those anyway can deliver the same message to the user twice, when the first request
 * was already processed on the server and only the response was lost.
 *
 * Why grammy is not imported: a structural check keeps this module a zero-dependency pure function.
 * Also, adapter.test.ts replaces the whole module with `vi.mock("grammy")`, so an instanceof-based check
 * would break because the class becomes undefined in tests.
 * We avoid creating that coupling in the first place.
 */

/** Source of a send failure. */
export type SendFailureKind =
  /** Telegram responded and returned an error code (grammy GrammyError). */
  | "api_error"
  /** The HTTP call itself failed, so the request never arrived (grammy HttpError). */
  | "transport"
  /** A value that matches neither of the above. */
  | "unknown";

export type SendFailure = {
  kind: SendFailureKind;
  /** Present only for api_error: the Telegram error code (400, 429, 403, etc.). */
  errorCode?: number;
  /**
   * Wait time that Telegram reported for a 429, **converted from seconds to ms** and stored here
   * (putting the unit in the field name prevents confusion).
   *
   * Include the field only when the value exists. Always attaching it, even as `undefined`,
   * would break exact comparisons in existing call sites and tests.
   */
  retryAfterMs?: number;
  /**
   * The edit matched the existing message, so Telegram rejected it (400 `message is not modified`).
   * The screen state the request wanted already exists, so the caller treats it **as success**. This is a
   * different axis from `kind`. The source is still `api_error`. Include the field only when the
   * value exists.
   */
  notModified?: true;
  /**
   * The forum topic the send named no longer exists (400 `message thread not found`; the user deleted the
   * topic). A retry cannot succeed. `project-topics.ts` drops that topic's project binding on it. Include
   * the field only when the value exists.
   */
  threadGone?: true;
  /**
   * The message this send replied to does not exist (400 `message to be replied not found`). Only a live topic
   * answers this way to a reply to a missing message, so `project-topics.ts` reads it as "the topic is alive".
   * Include the field only when the value exists.
   */
  replyNotFound?: true;
};

const NOT_MODIFIED_MARKER = "message is not modified";
const THREAD_GONE_MARKER = "message thread not found";
const REPLY_NOT_FOUND_MARKER = "message to be replied not found";

/**
 * Structurally classifies an unknown error.
 *
 * `err` is `unknown` from the catch clause, so it needs an assertion for shape checks —
 * the project convention allows type assertions at external boundaries like this one.
 */
export function classifySendFailure(err: unknown): SendFailure {
  if (typeof err === "object" && err !== null) {
    const shape = err as {
      error_code?: unknown;
      name?: unknown;
      parameters?: unknown;
      description?: unknown;
    };
    if (typeof shape.error_code === "number") {
      const retryAfterMs = extractRetryAfterMs(shape.parameters);
      const description400 = shape.error_code === 400 && typeof shape.description === "string" ? shape.description : "";
      const notModified = description400.includes(NOT_MODIFIED_MARKER);
      const threadGone = description400.includes(THREAD_GONE_MARKER);
      const replyNotFound = description400.includes(REPLY_NOT_FOUND_MARKER);
      return {
        kind: "api_error",
        errorCode: shape.error_code,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        ...(notModified ? { notModified: true as const } : {}),
        ...(threadGone ? { threadGone: true as const } : {}),
        ...(replyNotFound ? { replyNotFound: true as const } : {}),
      };
    }
    if (shape.name === "HttpError") {
      return { kind: "transport" };
    }
  }
  return { kind: "unknown" };
}

/**
 * Extracts `parameters.retry_after` (seconds) from a Telegram 429 response as ms.
 *
 * The server gives the exact wait time, so there is no need to guess with exponential backoff.
 * However, the value may be untrustworthy (negative, NaN, or Infinity), so only finite values >= 0
 * are accepted. Using an outlier as-is would break the budget calculation.
 */
function extractRetryAfterMs(parameters: unknown): number | undefined {
  if (typeof parameters !== "object" || parameters === null) return undefined;
  const retryAfter = (parameters as { retry_after?: unknown }).retry_after;
  if (typeof retryAfter !== "number") return undefined;
  if (!Number.isFinite(retryAfter) || retryAfter < 0) return undefined;
  return Math.round(retryAfter * 1000);
}

/**
 * Whether a plain-text retry is meaningful for this failure.
 *
 * A transport failure never reaches the parser, so the result is the same even without parse_mode, and
 * retrying only creates duplicate sends. Other failures (api_error, unknown) may be Markdown parse failures,
 * so retrying them prevents response loss.
 */
export function shouldRetryWithoutParseMode(kind: SendFailureKind): boolean {
  return kind !== "transport";
}

// ---------------------------------------------------------------------------
// Retry policy
// ---------------------------------------------------------------------------

/** Reason for giving up on retries. Used as-is in logs and diagnostics. */
export type SendGiveUpReason =
  /** 403: blocked or removed. Retrying never succeeds. */
  | "fatal"
  /** The request never reached Telegram. Retrying risks duplicate sends. */
  | "transport"
  /** The target forum topic is gone. A retry cannot succeed. */
  | "thread_gone"
  /** The required wait exceeds the remaining send budget, and the caller has already given up by then. */
  | "budget_exceeded"
  /** Reached the attempt limit. */
  | "attempts_exhausted";

export type SendRetryDecision =
  /** Drops only parse_mode and sends again immediately (rescues Markdown parse failures). */
  | { action: "retry_plain" }
  /** Waits waitMs, then sends the same request again. */
  | { action: "retry_after"; waitMs: number }
  | { action: "give_up"; reason: SendGiveUpReason };

export type SendRetryContext = {
  /**
   * Time remaining for this send (ms).
   *
   * Why it is needed: sending runs within the upper `SerialReplySender`'s `sendTimeoutMs`.
   * Exceeding that time makes the pipeline **discard all remaining responses** and show the user a warning.
   * So if we wait past the budget, even a successful retry produces a result that nobody receives, meaning
   * there is a real range where retrying does more harm than good.
   */
  remainingBudgetMs: number;
  /** Number of attempts already made for this chunk (1 at the first failure). */
  attempt: number;
  /** The failed request carried no formatting (T-2014), so there is nothing a plain retry could drop. */
  alreadyPlain?: boolean;
};

/**
 * Fallback backoff for a 429 without `retry_after`.
 * Telegram almost always provides the value, so this is a defensive path.
 */
const FALLBACK_BACKOFF_MS = [1_000, 2_000, 4_000];
/** Retry 5xx only once, briefly. The budget is 15 seconds, so there is no room for multiple attempts. */
const SERVER_ERROR_WAIT_MS = 500;
const MAX_ATTEMPTS = 3;

function isServerError(code: number): boolean {
  return code >= 500 && code < 600;
}

/**
 * What should be done for this failure.
 *
 * `classifySendFailure` answers "where did the failure come from?", and
 * `shouldRetryWithoutParseMode` answers "is dropping parse_mode meaningful?".
 * This function answers **"what should be done?"**.
 * The three questions differ, so there are three functions.
 *
 * **A pure function.** It does not read the clock (the budget comes in as an argument), set timers, or throw.
 * The caller performs the actual wait. The moment this module has IO, unit tests become hard to write.
 *
 * ⚠️ **The budget is checked only where there is a wait** (the 429 and 5xx branches). The attempt limit,
 * a transport failure, a gone topic and a 403 give up before it. `retry_plain`, which has no wait, is not
 * subject to the budget check: it uses no time, so it is worth trying even when the budget is 0.
 */
export function decideSendRetry(
  failure: SendFailure,
  ctx: SendRetryContext,
): SendRetryDecision {
  if (ctx.attempt >= MAX_ATTEMPTS) return { action: "give_up", reason: "attempts_exhausted" };

  // The request never reached the parser. Dropping parse_mode gives the same result, and if the first request
  // was already processed on the server, the same message would be sent twice.
  if (!shouldRetryWithoutParseMode(failure.kind)) {
    return { action: "give_up", reason: "transport" };
  }

  // Not a formatting problem: the topic does not exist, so a plain retry fails the same way.
  if (failure.threadGone) return { action: "give_up", reason: "thread_gone" };

  const code = failure.errorCode;

  if (code === 403) return { action: "give_up", reason: "fatal" };

  if (code === 429) {
    const waitMs = failure.retryAfterMs ?? fallbackBackoffMs(ctx.attempt);
    return withinBudget(waitMs, ctx);
  }

  if (code !== undefined && isServerError(code)) {
    // Only one retry for 5xx. A second failure means this is not a transient error.
    if (ctx.attempt > 1) return { action: "give_up", reason: "attempts_exhausted" };
    return withinBudget(SERVER_ERROR_WAIT_MS, ctx);
  }

  // All other cases, including 400 parse failures: retry immediately without parse_mode (existing behavior).
  // If the plain send also fails, it is not a parse problem, so no further attempts are made.
  if (ctx.attempt > 1 || ctx.alreadyPlain === true) return { action: "give_up", reason: "attempts_exhausted" };
  return { action: "retry_plain" };
}

function fallbackBackoffMs(attempt: number): number {
  const index = Math.max(0, Math.min(attempt - 1, FALLBACK_BACKOFF_MS.length - 1));
  return FALLBACK_BACKOFF_MS[index]!;
}

/**
 * Retries only when the wait fits within the remaining budget.
 * If it exceeds the budget, gives up without waiting.
 */
function withinBudget(waitMs: number, ctx: SendRetryContext): SendRetryDecision {
  if (waitMs > ctx.remainingBudgetMs) {
    return { action: "give_up", reason: "budget_exceeded" };
  }
  return { action: "retry_after", waitMs };
}

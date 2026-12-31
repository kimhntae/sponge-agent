/**
 * core/models/attempt-policy.ts
 *
 * Pure decision function that determines the next action when an execution attempt fails.
 * Extracted from the catch branch of runtime.executeRun, separated from side effects
 * (lifecycle events, profileStore writes). The decision rules have a single source here — including
 * when an attempt that returned a cut-off answer moves on (`shouldFailOverCutOff`).
 *
 * A user abort never reaches this function: the catch in executeRun finishes the run as aborted
 * before asking, because no fallback rule applies to it.
 */
import type { FailoverReason } from "./failover.js";
import type { AttemptCutOff } from "../../contracts/execution.js";

export type AttemptDecision =
  /** Unrecoverable — finish with error */
  | { action: "finish_error"; reason: "context_overflow" | "credential_in_answer" | "deterministic_failure" | "attempts_exhausted" }
  /** Retry with the next candidate model */
  | { action: "next_candidate" };

/**
 * Sending to the same provider again yields the same failure. Request format (400), key (auth),
 * and billing are provider-level, so other provider candidates may succeed → judge with the provider.
 * A connection that was never made (network) is the same: every model of the provider is behind the same server. So is a
 * stored key that cannot be read (key_unreadable): the provider has one key.
 */
const PROVIDER_DETERMINISTIC_REASONS: ReadonlySet<FailoverReason> = new Set([
  "format",
  "auth",
  "billing",
  "network",
  "key_unreadable",
]);

export function decideNextAttempt(params: {
  failoverReason: FailoverReason;
  attempt: number;
  maxAttempts: number;
  /** Number of candidate models in this run, the selected one included */
  candidateCount: number;
  /** Provider of the candidate that just failed */
  failedProvider: string;
  /** Providers of candidates not yet attempted */
  remainingProviders: readonly string[];
}): AttemptDecision {
  // The answer was stopped for holding text shaped like a key (T-2267). Whatever candidates remain, the same input may
  // bring the same text again, so no other model is asked and the user is told why the run stopped.
  if (params.failoverReason === "credential_in_answer") {
    return { action: "finish_error", reason: "credential_in_answer" };
  }
  // context_overflow with multiple fallback candidates: retrying another model won't shrink the context,
  // so skip the remaining candidates and finish immediately.
  if (params.failoverReason === "context_overflow" && params.candidateCount > 1) {
    return { action: "finish_error", reason: "context_overflow" };
  }
  // Deterministic failure with all remaining candidates on the same provider: it would repeat, so finish.
  if (
    PROVIDER_DETERMINISTIC_REASONS.has(params.failoverReason) &&
    params.remainingProviders.every((p) => p === params.failedProvider)
  ) {
    return { action: "finish_error", reason: "deterministic_failure" };
  }
  if (params.attempt >= params.maxAttempts) {
    return { action: "finish_error", reason: "attempts_exhausted" };
  }
  return { action: "next_candidate" };
}

/**
 * Whether an attempt that returned normally but with no answer (`empty`) or an unfinished one
 * (`incomplete-stream`) moves on to the next candidate instead of completing the run (T-1266).
 *
 * Only when the attempt started no tool: sending the turn again after a tool ran could repeat its side
 * effect (a file written, a message sent), and a tool cut off before its result counts as run for the same
 * reason. The other cut-offs are a whole turn the model chose to end that way (output limit, turn limit,
 * refusal), so another model is not asked. On the last attempt the run completes as before.
 * The answer's shape says nothing about the model's health, so the caller writes no cooldown for it.
 */
export function shouldFailOverCutOff(params: {
  cutOff: AttemptCutOff | undefined;
  /** Tools this attempt started, whether or not their result came. */
  toolsStarted: number;
  attempt: number;
  maxAttempts: number;
}): boolean {
  if (params.cutOff !== "empty" && params.cutOff !== "incomplete-stream") return false;
  if (params.toolsStarted > 0) return false;
  return params.attempt < params.maxAttempts;
}

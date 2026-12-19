/**
 * core/cron/network-retry.ts
 *
 * When an occurrence that failed on a dead connection runs once more (T-1974). A daily job whose one moment fell into
 * a short outage used to stay empty until the next day.
 *
 * Only a run that called no tool is repeated: nothing it did can happen twice. Not knowing counts as having called one.
 *
 * The second run must not meet the next regular occurrence, which would do the same work: it starts only while its
 * whole time limit still fits before that occurrence. A job that runs every few minutes is therefore never repeated —
 * its next occurrence is the repeat.
 *
 * The wait ends. The failure has not been told while it lasts, and a schedule's owner waits for a result or for the
 * news that there is none — so after `MAX_AWAKE_WAIT_MS` awake the occurrence is given up and the failure is told.
 */
import { backoffMs } from "../system-jobs/backoff.js";

/** The shortest time between the failure and the second run: the first step of the shared retry table. */
export const NETWORK_RETRY_MIN_DELAY_MS = backoffMs(1);
/** How long, counting only time awake, an occurrence waits for the network before its failure is told. */
export const MAX_AWAKE_WAIT_MS = 60 * 60_000;
/**
 * The most one look at the wait may add to it. The scheduler looks at least once a minute while awake, so a longer gap
 * means the machine slept.
 */
export const MAX_WAIT_STEP_MS = 2 * 60_000;

export interface HoldInput {
  readonly errorKind: string | undefined;
  /** What the run's ending said; absent means "not known", which counts as used. */
  readonly toolsUsed: boolean | undefined;
  /** Whether the run that failed already was an occurrence's second run. */
  readonly isRetry: boolean;
  /** The next regular occurrence; `undefined` for a one-shot job. */
  readonly nextRunAtMs: number | undefined;
  readonly nowMs: number;
  /** The job's run time limit. */
  readonly timeoutMs: number;
}

/** Whether a failed run's occurrence waits for the network instead of ending here. */
export function shouldHoldForRetry(input: HoldInput): boolean {
  if (input.errorKind !== "network" || input.toolsUsed !== false || input.isRetry) return false;
  return (
    input.nextRunAtMs === undefined ||
    input.nextRunAtMs > input.nowMs + NETWORK_RETRY_MIN_DELAY_MS + input.timeoutMs
  );
}

export type RetryVerdict =
  | { readonly action: "wait" }
  | { readonly action: "run" }
  | { readonly action: "give-up"; readonly reason: "next-run" | "waited-too-long" };

export interface RetryInput {
  readonly nowMs: number;
  /** Not before this: the failure plus the shortest delay, or later after a busy session. */
  readonly notBeforeMs: number;
  readonly nextRunAtMs: number | undefined;
  readonly timeoutMs: number;
  readonly awakeWaitedMs: number;
  readonly networkBack: boolean;
}

export function judgeRetry(input: RetryInput): RetryVerdict {
  if (input.nextRunAtMs !== undefined && input.nextRunAtMs <= input.nowMs + input.timeoutMs) {
    return { action: "give-up", reason: "next-run" };
  }
  if (input.awakeWaitedMs > MAX_AWAKE_WAIT_MS) return { action: "give-up", reason: "waited-too-long" };
  return input.networkBack && input.nowMs >= input.notBeforeMs ? { action: "run" } : { action: "wait" };
}

/** The wait so far after one more look, `sinceLastLookMs` after the one before. */
export function addAwakeWait(awakeWaitedMs: number, sinceLastLookMs: number): number {
  return awakeWaitedMs + Math.min(Math.max(0, sinceLastLookMs), MAX_WAIT_STEP_MS);
}

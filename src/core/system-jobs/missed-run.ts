/**
 * core/system-jobs/missed-run.ts
 *
 * Whether a system job is due — a pure decision. It does not read the clock or parse cron expressions:
 * the caller passes the first scheduled slot after the job's last success (`schedule.ts` computes it),
 * so the schedule is interpreted in one place.
 *
 * "Due" means a slot has come since the last success. However many slots passed — the Gateway off for
 * three weeks, a laptop asleep over the weekend — that is one run, not one per slot (systemd timers'
 * `Persistent=true`, anacron). The same check runs on every tick, so starting up and waking up from
 * sleep take the same path.
 */

export type DueInput = {
  /** First scheduled slot after the last success; `undefined` when the job has never succeeded. */
  readonly nextSlotAfterLastRunMs: number | undefined;
  /** Whether the job has a last success at all. Without one it is due at once (missed). */
  readonly hasLastRun: boolean;
  readonly nowMs: number;
  /** No retry before this time (failure backoff). */
  readonly retryAtMs: number | undefined;
};

export function isDue(input: DueInput): boolean {
  if (input.retryAtMs !== undefined && input.nowMs < input.retryAtMs) return false;
  if (!input.hasLastRun) return true;
  if (input.nextSlotAfterLastRunMs === undefined) return false;
  return input.nextSlotAfterLastRunMs <= input.nowMs;
}

/**
 * Whether a due run is its regular slot or a missed one: a slot less than two ticks old is regular —
 * one tick of slack for the timer firing late, one for the check itself.
 */
export function dueTrigger(slotMs: number | undefined, nowMs: number, tickMs: number): "scheduled" | "missed" {
  if (slotMs === undefined) return "missed";
  return nowMs - slotMs < 2 * tickMs ? "scheduled" : "missed";
}

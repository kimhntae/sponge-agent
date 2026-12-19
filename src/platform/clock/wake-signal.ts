/**
 * platform/clock/wake-signal.ts
 *
 * The one place that knows the machine slept (T-1236). Every consumer that must not count sleep — the run
 * timeout, the web tool timeouts, the cron scheduler's "start only once awake for a while" gate — asks this
 * signal instead of detecting sleep on its own.
 *
 * Why a heartbeat and not "wall clock minus monotonic clock": on macOS Node's monotonic clock (libuv
 * `uv_hrtime`, the same clock `setTimeout` runs on) keeps counting while the machine sleeps — a 10-minute
 * run timeout armed 18 s before a one-hour sleep fired the instant the Mac woke (field log 2026-11-11). So
 * the two clocks do not drift apart across sleep, and the difference would always read zero. What does show
 * sleep is a heartbeat that arrives far later than it was due: the process was frozen in between. A beat
 * later than its period by more than `SLEEP_GAP_MS` records that gap as a sleep.
 *
 * A gap that is still open counts too. A timer that expired during sleep runs the instant the machine wakes,
 * possibly before the heartbeat does — so every query treats "the last beat was long ago" as a sleep that
 * ends now.
 *
 * Linux is out of scope: its `CLOCK_MONOTONIC` stops during suspend, so timers there already measure awake
 * time and the heartbeat sees no gap — the signal then simply never reports a wake.
 *
 * Built once by the gateway assembly and handed to every consumer (no module-level instance); `stop()` is on
 * the shutdown resource list. The heartbeat timer is unref'd so it never keeps the process alive.
 */
import type { StructuredLogger } from "../observability/structured-logger.js";

/** Heartbeat period. Cheap (one callback a second) and short enough that timeouts stay accurate to ~1 s. */
export const HEARTBEAT_MS = 1_000;
/**
 * How much later than its period a beat must arrive to count as sleep. Long enough that a busy event loop
 * (a large sync parse) is not mistaken for sleep; far shorter than any real sleep (minutes to hours).
 */
export const SLEEP_GAP_MS = 10_000;
/**
 * How long the machine must stay awake after a wake before scheduled runs start. A short battery maintenance
 * wake (macOS DarkWake) on the field machine takes up to 47 s until sleep begins, and the process then keeps
 * running for up to 29 s more — about 75 s in all, while the next longer wakes start at 125 s (pmset,
 * 2026-12-06..13). 90 s outlasts the short ones; a wake the user caused delays schedules by at most this plus
 * what is left of a consumer's tick.
 */
export const STABLE_WAKE_MS = 90_000;
/** Sleeps kept for `sleptBetween`. Far more than any timeout spans (a sleep cycle per few minutes at most). */
const MAX_SLEEPS = 1024;

/** Calls `fire` once `ms` of awake time has passed; the returned function cancels it. */
export interface AwakeTimer {
  awakeTimeout(ms: number, fire: () => void): () => void;
}

export interface WakeSignal extends AwakeTimer {
  /** Milliseconds of detected sleep inside `[fromMs, toMs]` (monotonic clock), the open gap included. */
  sleptBetween(fromMs: number, toMs: number): number;
  /** Awake time since the last detected wake; `Infinity` when no wake has been seen since start. */
  awakeSinceWakeMs(): number;
  /** The monotonic clock the signal measures with. */
  nowMs(): number;
  stop(): void;
}

/** A timer that counts wall time, for assemblies without a wake signal (tests, one-off CLI paths). */
export const realTimeTimer: AwakeTimer = {
  awakeTimeout(ms, fire) {
    const timer = setTimeout(fire, ms);
    // Like `AbortSignal.timeout`: a pending timeout alone never keeps the process alive.
    timer.unref?.();
    return () => clearTimeout(timer);
  },
};

/**
 * An AbortSignal that aborts after `ms` of awake time, with the same reason `AbortSignal.timeout` gives
 * (a `TimeoutError` DOMException) so callers keep classifying it as a timeout. `cancel` releases the timer
 * once the work it guards has ended.
 */
export function awakeTimeoutSignal(
  timer: AwakeTimer,
  ms: number,
  message: string,
): { signal: AbortSignal; cancel: () => void } {
  const controller = new AbortController();
  const cancel = timer.awakeTimeout(ms, () => {
    controller.abort(new DOMException(message, "TimeoutError"));
  });
  return { signal: controller.signal, cancel };
}

/**
 * Whether a failure that ended an attempt started at `attemptStartMs` is blamed on sleep rather than on the
 * model (T-1279): the attempt spanned a sleep (a connection the sleep cut), or the machine woke less than
 * `STABLE_WAKE_MS` ago (the network may not be back yet). The same stability threshold as the cron gate, so
 * "how long after a wake things are settled" stays one rule. Returns what was seen when the failure is
 * excused, `null` when it counts against the model. A real outage inside that window is only spared once —
 * the next failure past the window cools the model down as before, except a connection that was never made, which
 * the runtime spares at any time (T-1973).
 */
export function wakeExcusesFailure(
  wake: Pick<WakeSignal, "sleptBetween" | "awakeSinceWakeMs" | "nowMs">,
  attemptStartMs: number,
): { sleptMs: number; awakeSinceWakeMs: number } | null {
  const sleptMs = wake.sleptBetween(attemptStartMs, wake.nowMs());
  const awakeSinceWakeMs = wake.awakeSinceWakeMs();
  if (sleptMs > 0 || awakeSinceWakeMs < STABLE_WAKE_MS) return { sleptMs, awakeSinceWakeMs };
  return null;
}

type Sleep = { startMs: number; endMs: number };

export function createWakeSignal(
  options: { monotonicMs?: () => number; logger?: StructuredLogger } = {},
): WakeSignal {
  const now = options.monotonicMs ?? (() => performance.now());
  const sleeps: Sleep[] = [];
  let lastBeatMs = now();
  let lastWakeMs: number | null = null;
  let stopped = false;

  /** The gap since the last beat, when it is long enough to be a sleep that has not been recorded yet. */
  const openGap = (at: number): Sleep | null =>
    at - lastBeatMs > HEARTBEAT_MS + SLEEP_GAP_MS ? { startMs: lastBeatMs + HEARTBEAT_MS, endMs: at } : null;

  const beat = (): void => {
    const at = now();
    const gap = openGap(at);
    if (gap !== null) {
      sleeps.push(gap);
      if (sleeps.length > MAX_SLEEPS) sleeps.shift();
      lastWakeMs = at;
      options.logger?.info("clock.wake.detected", { sleptMs: Math.round(gap.endMs - gap.startMs) });
    }
    lastBeatMs = at;
  };

  const heartbeat = setInterval(beat, HEARTBEAT_MS);
  heartbeat.unref?.();

  const sleptBetween = (fromMs: number, toMs: number): number => {
    const gap = stopped ? null : openGap(now());
    let total = 0;
    for (const sleep of gap === null ? sleeps : [...sleeps, gap]) {
      const overlap = Math.min(sleep.endMs, toMs) - Math.max(sleep.startMs, fromMs);
      if (overlap > 0) total += overlap;
    }
    return total;
  };

  const awakeSinceWakeMs = (): number => {
    const at = now();
    if (!stopped && openGap(at) !== null) return 0;
    return lastWakeMs === null ? Infinity : at - lastWakeMs;
  };

  const awakeTimeout = (ms: number, fire: () => void): (() => void) => {
    const startMs = now();
    let timer: NodeJS.Timeout | null = null;
    const arm = (delay: number): void => {
      timer = setTimeout(check, Math.max(0, delay));
      timer.unref?.();
    };
    const check = (): void => {
      timer = null;
      const at = now();
      const awake = at - startMs - sleptBetween(startMs, at);
      if (awake >= ms) {
        fire();
        return;
      }
      arm(ms - awake);
    };
    arm(ms);
    return () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    };
  };

  return {
    sleptBetween,
    awakeSinceWakeMs,
    awakeTimeout,
    nowMs: now,
    stop: () => {
      stopped = true;
      clearInterval(heartbeat);
    },
  };
}

import { Cron } from "croner";
import type { CronSchedule } from "./types.js";
import { processTimeZone } from "../../platform/locale/os-time-zone.js";

/** A blank or omitted zone is the process zone. */
function resolveTz(tz?: string): string {
  const trimmed = tz?.trim() ?? "";
  return processTimeZone(trimmed || undefined);
}

/**
 * Returns the absolute time (ms) of an "at" schedule. It only parses, regardless of whether
 * the time is past or future, and returns undefined if the schedule is not "at" or cannot be
 * parsed. Used to decide recovery for one-shot jobs missed during downtime.
 */
export function parseAtScheduleMs(schedule: CronSchedule): number | undefined {
  if (schedule.kind !== "at") return undefined;
  const atMs = Date.parse(schedule.at.trim());
  return Number.isFinite(atMs) ? atMs : undefined;
}

/**
 * When a job should fire next, strictly after `nowMs`, or undefined when it never will again.
 *
 * All three schedule kinds share that postcondition: the scheduler treats a job as due when
 * `now >= nextRunAtMs`, so a result equal to `nowMs` would fire the job again right away.
 */
export function nextRunAfter(schedule: CronSchedule, nowMs: number): number | undefined {
  switch (schedule.kind) {
    case "at": {
      const atMs = parseAtScheduleMs(schedule);
      return atMs !== undefined && atMs > nowMs ? atMs : undefined;
    }
    case "every":
      return nextIntervalSlotMs(schedule.everyMs, schedule.anchorMs, nowMs);
    case "cron":
      return nextCronOccurrenceMs(schedule.expr, schedule.tz, nowMs);
    default: {
      // A hand-edited job file can carry a kind the types do not know; fail loudly rather than skip it.
      const unknownKind: never = schedule;
      throw new Error(`Unknown schedule kind: ${JSON.stringify(unknownKind)}`);
    }
  }
}

/**
 * An "every" schedule fires on the slots origin, origin + period, origin + 2·period, …
 * The origin is the anchor (or now, for a job without one), clamped to whole non-negative ms;
 * the period is at least 1 ms. The answer is the first slot later than now — slot 0 when the
 * origin itself is still ahead, otherwise the slot after the ones already passed. Counting
 * passed slots with floor and adding one keeps an exact multiple of the period from returning
 * now itself.
 */
function nextIntervalSlotMs(everyMs: number, anchorMs: number | undefined, nowMs: number): number {
  const period = Math.max(1, Math.floor(everyMs));
  const origin = Math.max(0, Math.floor(anchorMs ?? nowMs));
  const slot = origin > nowMs ? 0 : Math.floor((nowMs - origin) / period) + 1;
  return origin + slot * period;
}

/**
 * Next firing of a cron expression strictly after `nowMs` (see `nextRunAfter`), or undefined when there is none.
 *
 * An unusable expression or time zone also yields undefined rather than an error. Expressions are
 * already checked when a job is registered (the cron tool reports the error to the user there),
 * so one that fails here came from a hand-edited job file; the scheduler warns
 * (`cron.job.no_next_run`) and tells the owner, and leaves the job in place.
 */
function nextCronOccurrenceMs(rawExpr: string, tz: string | undefined, nowMs: number): number | undefined {
  const expr = rawExpr.trim();
  if (!expr) return undefined;

  // Croner picks occurrences at whole-second resolution. Starting from the second that contains
  // `nowMs` makes an occurrence inside that same second count as already passed.
  const startMs = Math.floor(nowMs / 1000) * 1000;
  let next: Date | null;
  try {
    next = new Cron(expr, { timezone: resolveTz(tz), catch: false }).nextRun(new Date(startMs));
  } catch {
    // Croner throws on an invalid pattern or time zone — "no next run" per the doc comment above.
    return undefined;
  }

  const nextMs = next?.getTime();
  if (nextMs === undefined || !Number.isFinite(nextMs) || nextMs <= startMs) return undefined;
  return nextMs;
}

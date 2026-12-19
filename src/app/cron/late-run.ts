/**
 * app/cron/late-run.ts
 *
 * Determines whether a schedule ran **later than its original scheduled time**, and builds the
 * notice text that reports it.
 *
 * Why it is needed: the scheduler runs occurrences that passed while the process was suspended
 * (e.g. Mac sleep) after it wakes up. If the scheduled time is not carried along, the agent reads
 * "today" as the moment of execution, and the user cannot tell which day's schedule actually ran.
 * The trigger was a 22:18 briefing that ran past midnight and was stamped as the next day's
 * briefing (2026-10-08).
 *
 * Everything is a pure function: it reads no clock and imports only catalogs and pure helpers. The only environment
 * dependency is the time zone. When it is omitted, the process-local time zone is used (`platform/locale/os-time-zone.ts`) (the same
 * basis as the `[MM-DD HH:mm]` in the missed-results list). Tests pin it by passing `timeZone`.
 * The split into date, weekday and time is `core/time/local-clock.ts`, shared with `system_jobs_history`.
 */
import type { Locale } from "../../contracts/config/locale.js";
import { MODEL_COPY } from "../../contracts/model-copy/catalog.js";
import { fillTemplate } from "../../core/text/template.js";
import { localClockParts, type LocalClockParts } from "../../core/time/local-clock.js";
import { cronText } from "./cron-text.js";
import { processTimeZone } from "../../platform/locale/os-time-zone.js";

/**
 * A run this late or later counts as a "late run". There is no config key; the threshold only needs
 * to be large enough that timer jitter never triggers the notice.
 */
export const LATE_RUN_THRESHOLD_MS = 5 * 60_000;

/** One late-fired occurrence: its original scheduled time and its actual fire time (epoch ms). */
export type LateRun = {
  scheduledAtMs: number;
  firedAtMs: number;
};

/**
 * Returns a `LateRun` when the run was late by at least the threshold. Otherwise returns
 * `undefined`: on time, scheduled time unknown, or the clock moved backwards.
 */
export function resolveLateRun(scheduledAtMs: number | undefined, firedAtMs: number): LateRun | undefined {
  if (scheduledAtMs === undefined) return undefined;
  return firedAtMs - scheduledAtMs >= LATE_RUN_THRESHOLD_MS ? { scheduledAtMs, firedAtMs } : undefined;
}

/**
 * Decides the original scheduled time of the next fire.
 *
 * If the next fire time equals the next regular occurrence, it is a **new occurrence**. If it
 * differs, it is a **retry** of the same occurrence (delayed because the session was busy, or
 * backoff after an error), so the scheduled time is kept.
 *
 * It must not be kept unconditionally on retry: when the daily 22:18 job hits a submission error,
 * the next fire is tomorrow's 22:18 regular occurrence. Keeping the time would attach a false
 * "24 hours late" notice to that run.
 */
export function carryScheduledAtMs(params: {
  current: number | undefined;
  nextRunAtMs: number | undefined;
  naturalNextMs: number | undefined;
}): number | undefined {
  if (params.nextRunAtMs === undefined) return undefined;
  if (params.nextRunAtMs === params.naturalNextMs) return params.nextRunAtMs;
  return params.current ?? params.nextRunAtMs;
}

/**
 * Formats a lateness as days, hours and minutes (e.g. 7 minutes, 1 hour 43 minutes, 2 days 3 hours).
 * Seconds are dropped, and lower units that are zero are omitted. The split into units and the choice of
 * which units to show are made once here; how they are spelled in each language is in `cron-text.ts`.
 */
export function formatLateDuration(lateMs: number, locale: Locale): string {
  const totalMinutes = Math.max(0, Math.floor(lateMs / 60_000));
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  const spell = cronText(locale).lateness;
  if (days > 0) return hours > 0 ? spell.daysHours(days, hours) : spell.days(days);
  if (hours > 0) return minutes > 0 ? spell.hoursMinutes(hours, minutes) : spell.hours(hours);
  return spell.minutes(minutes);
}

/** An omitted or empty zone is the process-local one, resolved here because core reads no ambient state. */
function clockParts(ms: number, timeZone: string | undefined): LocalClockParts {
  return localClockParts(ms, processTimeZone(timeZone || undefined));
}

/**
 * One-line notice attached for the agent. It carries only numbers the scheduler produced, and never
 * mixes in user input.
 */
export function formatLateRunNotice(late: LateRun, timeZone?: string): string {
  const scheduled = clockParts(late.scheduledAtMs, timeZone);
  const fired = clockParts(late.firedAtMs, timeZone);
  const scheduledDate = `${scheduled.year}-${scheduled.month}-${scheduled.day}`;
  const firedDate = `${fired.year}-${fired.month}-${fired.day}`;
  // English whatever the display language: the agent reads this, not the user.
  return fillTemplate(MODEL_COPY.messages.lateRun.notice, {
    scheduledDate,
    scheduledWeekday: scheduled.weekday,
    scheduledHour: scheduled.hour,
    scheduledMinute: scheduled.minute,
    lateness: formatLateDuration(late.firedAtMs - late.scheduledAtMs, "en"),
    firedDate,
    firedWeekday: fired.weekday,
    firedHour: fired.hour,
    firedMinute: fired.minute,
  });
}

/** One notice line, a blank line, then the original message. The original message is left untouched. */
export function prependLateRunNotice(message: string, late: LateRun, timeZone?: string): string {
  return `${formatLateRunNotice(late, timeZone)}\n\n${message}`;
}

/**
 * Second line of the result header: the scheduled time, the fire time, and the lateness, e.g.
 * `(MM-DD HH:mm scheduled · MM-DD HH:mm fired — <lateness>)`.
 * "Fired" means the fire time, not when the result was delivered or stored.
 */
export function formatLateRunHeaderLine(late: LateRun, locale: Locale, timeZone?: string): string {
  const stamp = (ms: number): string => {
    const at = clockParts(ms, timeZone);
    return `${at.month}-${at.day} ${at.hour}:${at.minute}`;
  };
  return cronText(locale).lateHeader(
    stamp(late.scheduledAtMs),
    stamp(late.firedAtMs),
    formatLateDuration(late.firedAtMs - late.scheduledAtMs, locale),
  );
}

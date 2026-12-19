/**
 * adapters/tools/cron/schedule-line.ts
 *
 * The "when" line of the "register without the pre-check?" window: the one sentence that tells the user
 * when a job fires. Only the user reads it, so it is in the display language and the time is written as a
 * person reads it — `YYYY-MM-DD HH:mm (Area/Location)` — not as the UTC ISO string the model and the job
 * file carry. Those ISO values are not changed here.
 *
 * The time zone is the one the job fires in: a recurring job's own `tz`, otherwise the zone the process
 * runs in (the scheduler's rule, `app/cron/schedule.ts`). A one-time job has no zone of its own, so it
 * uses the process zone. The caller may inject a zone (tests pin it); absent means the `Intl` default.
 * The zone is written as its IANA name: short names (`KST`, `GMT+9`) differ by locale and runtime.
 *
 * The words are in `cron-schedule-text.ts` (catalog `contracts/copy/<locale>/cron-schedule.json`).
 */
import type { Locale } from "../../../contracts/config/locale.js";
import type { CronRegistrationSchedule } from "../../../contracts/cron/registrar.js";
import { formatModelMoment } from "../../../core/time/local-clock.js";
import { processTimeZone } from "../../../platform/locale/os-time-zone.js";
import { cronScheduleText } from "./cron-schedule-text.js";

/**
 * `YYYY-MM-DD HH:mm (zone)` on a 24-hour clock. Midnight is `00`, not `24` (`hourCycle: "h23"`).
 * No `timeZone` means the runtime's default zone, which is also the name shown in the parentheses.
 */
export function formatScheduleMoment(ms: number, timeZone?: string): string {
  const zone = processTimeZone(timeZone);
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const parts = format.formatToParts(new Date(ms));
  const pick = (type: Intl.DateTimeFormatPartTypes): string => parts.find((p) => p.type === type)?.value ?? "";
  return `${pick("year")}-${pick("month")}-${pick("day")} ${pick("hour")}:${pick("minute")} (${zone})`;
}

/**
 * `2026-10-27 (Tue) 09:00 UTC+09:00` — the next run as the model reads it in a tool result. The weekday
 * is spelled out so the model never works it out from a UTC ISO string (T-187, T-193). The zone is the
 * job's own `tz`, otherwise the injected zone, otherwise the zone the process runs in.
 */
export function formatNextRun(ms: number, timeZone?: string): string {
  return formatModelMoment(ms, processTimeZone(timeZone));
}

export type ScheduleLineInput = {
  readonly schedule: CronRegistrationSchedule;
  /** The next fire time, if the scheduler could compute one. */
  readonly nextRunAtMs: number | undefined;
  readonly locale: Locale;
  /** The zone of the process, injected so a test can pin it. Absent means the `Intl` default. */
  readonly timeZone?: string;
};

/** One line, no line break: it is embedded in the approval window and in a one-line summary. */
export function buildScheduleLine(input: ScheduleLineInput): string {
  const words = cronScheduleText(input.locale);
  const { schedule, nextRunAtMs } = input;
  if (schedule.kind === "at") {
    // A one-time schedule's next run is its own time: say it once.
    return words.once(formatScheduleMoment(Date.parse(schedule.at), input.timeZone));
  }
  if (nextRunAtMs === undefined) return words.noNextRun(schedule.expr);
  return words.recurring(schedule.expr, formatScheduleMoment(nextRunAtMs, schedule.tz ?? input.timeZone));
}

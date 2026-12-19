/**
 * app/cron/missed-runs.ts
 *
 * Finds the occurrences of a recurring schedule that passed while the Gateway was down (T-873), and writes
 * the one notice a conversation gets about them.
 *
 * The evidence is the job's last-run record (`firedAtMs`), not a stored "next run" — the job file keeps
 * definitions only (`contracts/cron/persisted.ts`). Occurrences after that moment and not after now were
 * missed. A job that never ran has no record, so nothing can be said about it. Occurrences already told at an
 * earlier startup are not told again: the scheduler counts from the later of `firedAtMs` and the last notice
 * (`missedNoticedThroughMs`, T-969) — the firing record itself is never moved by a notice.
 *
 * Nothing here runs a job: a result hours old would read as a current one, so whether to run again is the
 * reader's decision. Pure — no clock, no IO; the time zone is a parameter so tests can pin it.
 */
import type { Locale } from "../../contracts/config/locale.js";
import { localClockParts } from "../../core/time/local-clock.js";
import { processTimeZone } from "../../platform/locale/os-time-zone.js";
import { cronText } from "./cron-text.js";
import { nextRunAfter } from "./schedule.js";
import type { CronSchedule } from "./types.js";

/** Counting stops here: a minutely schedule down for weeks would otherwise loop for a long time. */
export const MISSED_RUN_COUNT_CAP = 1000;

export type MissedRuns = {
  /** Occurrences missed; `MISSED_RUN_COUNT_CAP` means "at least that many". */
  count: number;
  firstMs: number;
  lastMs: number;
};

/** Occurrences of a recurring schedule in (lastFiredAtMs, nowMs]; undefined for none or a one-shot schedule. */
export function findMissedRuns(schedule: CronSchedule, lastFiredAtMs: number, nowMs: number): MissedRuns | undefined {
  if (schedule.kind === "at") return undefined;
  let count = 0;
  let firstMs = 0;
  let lastMs = 0;
  let cursor = lastFiredAtMs;
  while (count < MISSED_RUN_COUNT_CAP) {
    const next = nextRunAfter(schedule, cursor);
    if (next === undefined || next > nowMs) break;
    if (count === 0) firstMs = next;
    lastMs = next;
    count += 1;
    cursor = next;
  }
  return count === 0 ? undefined : { count, firstMs, lastMs };
}

export type MissedJobLine = { jobName: string; missed: MissedRuns };

/** One notice for one conversation: a header, then one line per job. */
export function formatMissedDowntimeNotice(lines: readonly MissedJobLine[], locale: Locale, timeZone?: string): string {
  const text = cronText(locale);
  const zone = processTimeZone(timeZone);
  const stamp = (ms: number): string => {
    const at = localClockParts(ms, zone);
    return `${at.month}-${at.day} ${at.hour}:${at.minute}`;
  };
  const body = lines.map(({ jobName, missed }) =>
    missed.count === 1
      ? text.missedDowntimeOne(jobName, stamp(missed.firstMs))
      : text.missedDowntimeMany(
          jobName,
          missed.count >= MISSED_RUN_COUNT_CAP ? `${MISSED_RUN_COUNT_CAP}+` : String(missed.count),
          stamp(missed.firstMs),
          stamp(missed.lastMs),
        ),
  );
  return [text.missedDowntimeHeader, ...body].join("\n");
}

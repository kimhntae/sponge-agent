/**
 * app/cron/cron-text.ts
 *
 * What the scheduler tells the user directly: a schedule that passed while sponge was down, the
 * second header line of a result that ran late, the line that says a result was kept for another project, and
 * the notices about saved jobs and files it could not read. The notice the **agent** reads for a late run is not
 * here — it is English for every user (`late-run.ts`).
 *
 * The lateness spellings are the one place that knows how a duration is written, in either language.
 * Which of them applies (days and hours, hours and minutes, …) is decided once in `late-run.ts`, and the
 * agent notice asks for the English spelling of the same choice — so the user's header and the agent's
 * notice cannot split a lateness differently.
 *
 * The words are in `contracts/copy/<locale>/cron.json`; this file only binds them. Each unit is a plural
 * entry (`lateness.day` etc.) and `lateness.pair` joins two units, so each language orders and inflects
 * its own words. `lateHeader`'s `scheduled` and `fired` are `MM-DD HH:mm` readings, the same in every language.
 */
import { mapLocales, type Locale } from "../../contracts/config/locale.js";
import { CATALOGS } from "../../contracts/copy/catalogs.js";
import { fillPlural } from "../../core/text/plural.js";
import { fillTemplate } from "../../core/text/template.js";

function build(locale: Locale) {
  const c = CATALOGS[locale].cron;
  const unit = (forms: typeof c.lateness.day, n: number): string => fillPlural(locale, forms, n, { n });
  const pair = (first: string, second: string): string => fillTemplate(c.lateness.pair, { first, second });
  return {
    lateness: {
      daysHours: (days: number, hours: number): string =>
        pair(unit(c.lateness.day, days), unit(c.lateness.hour, hours)),
      days: (days: number): string => unit(c.lateness.day, days),
      hoursMinutes: (hours: number, minutes: number): string =>
        pair(unit(c.lateness.hour, hours), unit(c.lateness.minute, minutes)),
      hours: (hours: number): string => unit(c.lateness.hour, hours),
      minutes: (minutes: number): string => unit(c.lateness.minute, minutes),
    },
    lateHeader: (scheduled: string, fired: string, late: string): string =>
      fillTemplate(c.lateHeader, { scheduled, fired, late }),
    missedAt: (jobName: string): string => fillTemplate(c.missedAt, { jobName }),
    /** The line about a job whose run was cut off by a restart and is not run again (T-1220). */
    interruptedByRestart: (jobName: string): string => fillTemplate(c.interruptedByRestart, { jobName }),
    /** The line about a settings-file one-shot job that already ran and is not run again (T-1247). */
    alreadyRanAt: (jobName: string): string => fillTemplate(c.alreadyRanAt, { jobName }),
    /** The line about a past one-shot job not run because its run record could not be read (T-1299). */
    lastRunUnreadable: (jobName: string): string => fillTemplate(c.lastRunUnreadable, { jobName }),
    /** The first line of the notice about recurring runs that passed while the Gateway was down (T-873). */
    missedDowntimeHeader: c.missedDowntimeHeader,
    missedDowntimeOne: (jobName: string, at: string): string => fillTemplate(c.missedDowntimeOne, { jobName, at }),
    missedDowntimeMany: (jobName: string, count: string, first: string, last: string): string =>
      fillTemplate(c.missedDowntimeMany, { jobName, count, first, last }),
    /** The body of a scheduled run that failed or was aborted (T-851): one line with the reason. */
    unfinished: (reason: string): string => fillTemplate(c.unfinished, { reason }).trim(),
    /** The lines listing bash runs that finished before an unfinished run stopped (T-1194). */
    finishedBash: {
      header: c.finishedBashHeader,
      ok: (command: string): string => fillTemplate(c.finishedBashOk, { command }),
      failed: (command: string, code: string): string => fillTemplate(c.finishedBashFailed, { command, code }),
      omitted: (count: string): string => fillTemplate(c.finishedBashOmitted, { count }),
    },
    /** The reason shown for a run aborted by the run time limit. */
    timeoutReason: c.timeoutReason,
    /** The reason shown for an aborted run that carries none. */
    abortedReason: c.abortedReason,
    /** The one line a chat gets when a result or a notice of another project was kept in that project's inbox. */
    heldNotice: (project: string): string => fillTemplate(c.heldNotice, { project }),
    /** The same line for a notice (not a result) kept in that project's inbox (T-1227). */
    heldNoticeNotice: (project: string): string => fillTemplate(c.heldNoticeNotice, { project }),
    /** The line delivered when a run ended with no text to send (T-1221). */
    emptyResult: c.emptyResult,
    /** The notice that a recurring schedule has no next run and will never fire (T-1221). */
    noNextRun: (jobName: string): string => fillTemplate(c.noNextRun, { jobName }),
    /** The notice that some saved schedules of a project could not be read and were kept aside (T-1235). */
    rejectedJobsKept: (project: string, count: number, path: string): string =>
      fillTemplate(c.rejectedJobsKept, { project, count: String(count), path }),
    /** The notice that a project's whole schedule file was damaged and moved aside (T-1298). */
    fileCorruptKept: (project: string, path: string): string => fillTemplate(c.fileCorruptKept, { project, path }),
    /** The notice that a project's schedule file cannot be read; repeated at every start (T-1298). */
    fileUnreadable: (project: string, path: string): string => fillTemplate(c.fileUnreadable, { project, path }),
    /** The notice that the whole saved schedule list could not be read; repeated at every start (T-1522). */
    listUnreadable: (reason: string): string => fillTemplate(c.listUnreadable, { reason }),
    /** The notice that a watch cursor file was damaged and moved aside; the watch job ran once more (T-1306). */
    watchCursorCorruptKept: (project: string, path: string): string =>
      fillTemplate(c.watchCursorCorruptKept, { project, path }),
    /** The notice that a watch cursor file cannot be read; told once per start (T-1306). */
    watchCursorUnreadable: (project: string, path: string): string =>
      fillTemplate(c.watchCursorUnreadable, { project, path }),
    /** The notice that a schedule could not start several times in a row; told once per streak (T-1549). */
    unsubmittedAlert: (project: string, jobName: string, count: number, reason: string): string =>
      fillTemplate(c.unsubmittedAlert, { project, jobName, count: String(count), reason }),
    /** The reason given when the occurrences were skipped because the job's session was still busy (T-1549). */
    unsubmittedBusyReason: c.unsubmittedBusyReason,
  };
}

const BY_LOCALE = mapLocales(build);

export const cronText = (locale: Locale): ReturnType<typeof build> => BY_LOCALE[locale];

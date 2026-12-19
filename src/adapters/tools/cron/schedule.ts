/**
 * adapters/tools/cron/schedule.ts
 *
 * Converts cron tool input (`when` + `recurring`) into a `CronRegistrationSchedule`.
 *
 * Logic moved over from the removed claudecode mirror (its `executor.ts`). When recurring, it
 * passes `{ kind: "cron" }` through unchanged. When one-shot, it uses croner to compute the next occurrence
 * and converts it to `{ kind: "at" }`. `CronScheduler.executeJob()` runs only the "at" kind once and then
 * deactivates it automatically, so registering a one-shot as "cron" creates a bug where it repeats forever.
 *
 * `now` is injected: the one-shot conversion computes the first occurrence after now,
 * so tests must be deterministic.
 */
import { Cron } from "croner";
import type { CronRegistrationSchedule } from "../../../contracts/cron/registrar.js";
import { MODEL_COPY } from "../../../contracts/model-copy/catalog.js";
import { fillTemplate } from "../../../core/text/template.js";

/**
 * Minimum period for recurring schedules. If `* * * * *` passed through unchanged, a full agent run
 * would repeat every minute **forever, across restarts**. One job would occupy the runtime permanently.
 * For a personal-assistant use case, anything more frequent than every 5 minutes is effectively a runaway,
 * so the tool surface rejects it.
 *
 * **Not applied to config `cron.jobs`** (warning log only). That file is written directly by the owner,
 * so there is no reason to override an intentional setting at boot. This limit targets only schedules
 * that the model creates.
 */
export const MIN_CRON_INTERVAL_MS = 5 * 60_000;

/** Number of occurrences sampled to measure the minimum interval (4 intervals). */
const INTERVAL_SAMPLE_COUNT = 5;

/**
 * How often a cron expression fires: the **shortest gap** (ms) among the next `INTERVAL_SAMPLE_COUNT`
 * occurrences. Returns `undefined` if there is one occurrence or fewer, or if the expression is invalid.
 *
 * The reason it does not look only at the first two occurrences: irregular expressions such as `0,1 9 * * *`
 * have uneven gaps between occurrences. The shortest gap is the highest frequency this schedule can produce.
 */
export function smallestCronIntervalMs(expr: string, now: Date): number | undefined {
  let cron: Cron;
  try {
    cron = new Cron(expr, { catch: false });
  } catch {
    // intentional: the caller already judges the expression's validity; here it means "cannot be measured".
    return undefined;
  }

  let prev = cron.nextRun(now);
  if (!prev) return undefined;

  let smallest: number | undefined;
  for (let i = 1; i < INTERVAL_SAMPLE_COUNT; i += 1) {
    const next = cron.nextRun(prev);
    if (!next) break;
    const gap = next.getTime() - prev.getTime();
    smallest = smallest === undefined ? gap : Math.min(smallest, gap);
    prev = next;
  }
  return smallest;
}

/** Treats 5 to 6 whitespace-separated fields as a cron expression (croner performs the final validation). */
function looksLikeCronExpr(when: string): boolean {
  const fields = when.trim().split(/\s+/);
  return fields.length === 5 || fields.length === 6;
}

export type ScheduleResult =
  | { readonly ok: true; readonly schedule: CronRegistrationSchedule; readonly nextRunAtMs?: number }
  | { readonly ok: false; readonly error: string };

export function toCronRegistrationSchedule(
  when: string,
  recurring: boolean | undefined,
  now: () => Date,
): ScheduleResult {
  const isCronExpr = looksLikeCronExpr(when);
  const repeats = recurring ?? isCronExpr;

  if (repeats) {
    if (!isCronExpr) {
      return {
        ok: false,
        error: MODEL_COPY.results.cronSchedule.recurringNeedsCron,
      };
    }
    try {
      const cron = new Cron(when, { catch: false });
      const next = cron.nextRun(now());
      // The frequency cap applies only to recurring schedules; the one-shot branch below fires once and ends.
      const smallestMs = smallestCronIntervalMs(when, now());
      if (smallestMs !== undefined && smallestMs < MIN_CRON_INTERVAL_MS) {
        return {
          ok: false,
          error: fillTemplate(MODEL_COPY.results.cronSchedule.intervalTooShort, {
            minMinutes: MIN_CRON_INTERVAL_MS / 60_000,
            when,
            seconds: Math.round(smallestMs / 1000),
          }),
        };
      }
      return {
        ok: true,
        schedule: { kind: "cron", expr: when },
        ...(next ? { nextRunAtMs: next.getTime() } : {}),
      };
    } catch {
      return { ok: false, error: fillTemplate(MODEL_COPY.results.cronSchedule.invalidRecurringCron, { when }) };
    }
  }

  // one-shot
  if (isCronExpr) {
    try {
      const cron = new Cron(when, { catch: false });
      const next = cron.nextRun(now());
      if (!next) return { ok: false, error: fillTemplate(MODEL_COPY.results.cronSchedule.noNextRun, { when }) };
      return { ok: true, schedule: { kind: "at", at: next.toISOString() }, nextRunAtMs: next.getTime() };
    } catch {
      return { ok: false, error: fillTemplate(MODEL_COPY.results.cronSchedule.invalidOneTimeCron, { when }) };
    }
  }

  const at = new Date(when);
  if (Number.isNaN(at.getTime())) {
    return {
      ok: false,
      error: fillTemplate(MODEL_COPY.results.cronSchedule.invalidDatetime, { when }),
    };
  }
  // Reject times already in the past. Registering them makes nextRunAfter return undefined, so the job
  // **would never fire**, yet the tool reports success and the job stays in the file. This was the path where
  // a schedule silently vanished when the model miscalculated a relative time or timezone.
  const passed = timePassedError(at.getTime(), now().getTime());
  if (passed !== undefined) return { ok: false, error: passed };
  return { ok: true, schedule: { kind: "at", at: at.toISOString() }, nextRunAtMs: at.getTime() };
}

/** The one rule for "this one-shot time is already over": the model-facing refusal, or `undefined` while it is still ahead. */
function timePassedError(atMs: number, nowMs: number): string | undefined {
  if (atMs > nowMs) return undefined;
  return fillTemplate(MODEL_COPY.results.cronSchedule.timePassed, {
    at: new Date(atMs).toISOString(),
    now: new Date(nowMs).toISOString(),
  });
}

/**
 * The same past-time check, run again right before registering. Time keeps moving between parsing and
 * `addJob` — the "register without the pre-check?" window can stay open for minutes — and a one-shot whose
 * time went by in that gap would be stored but never fire (`nextRunAfter` gives `undefined`).
 * Returns the refusal text for a passed `at`; `undefined` for a future `at` and for recurring schedules,
 * whose next run is computed again at registration anyway.
 */
export function recheckOneShotTime(schedule: CronRegistrationSchedule, nowMs: number): string | undefined {
  if (schedule.kind !== "at") return undefined;
  const atMs = Date.parse(schedule.at);
  return Number.isFinite(atMs) ? timePassedError(atMs, nowMs) : undefined;
}

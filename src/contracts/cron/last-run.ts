/**
 * contracts/cron/last-run.ts
 *
 * The file that keeps, per job, how its **last run ended** — so `cron_list` can still show it after a
 * Gateway restart (T-229). One file per project, next to the job file (`state/projects/<id>/cron-last-run.json`).
 *
 * **Ended is not succeeded.** `completed` means the run reached its end; the body may still report a
 * failure (a script that could not reach the network). So the record carries the first line of the result
 * as it was, and nothing here says "success".
 *
 * **Why it is not in the job file or the watch cursor file**: the job file holds definitions only, and a
 * definition must not be rewritten on every run. The watch cursor moves on success only; this record
 * moves on every ending. Each changes for a different reason, so each has its own file.
 *
 * Losing it is cheap — the next run writes it again — so a file that fails this check reads as "no record".
 *
 * **`started` is not an ending (T-1220).** It is written when the occurrence is accepted and replaced by the
 * real ending when the run settles. Found at the next startup, it means the process stopped mid-run: the
 * scheduler then neither fires that one-shot job again nor stays quiet about it. Accepted limit: a build
 * from before this value rejects the whole file and reads it as "no record" (only the missed-run count goes
 * blank; the jobs themselves are untouched), so going back to such a build loses the records once.
 *
 * **`undelivered` is a run that completed but whose result reached no conversation and no inbox (T-1549).** Written
 * as `completed`, `cron_list` showed a lost result as a normal run. Same accepted limit as `started`: a build from
 * before this value reads the whole file as "no record" until the next run writes it again.
 */
import { Type, type Static } from "@sinclair/typebox";
import { parserFor } from "../parse.js";
import { persistedFormat } from "../persisted-format.js";

export const CRON_LAST_RUN_FILE_VERSION = 1;

/** Longest first line kept in the record; a longer one is cut. */
export const CRON_LAST_RUN_FIRST_LINE_MAX = 200;

export const CronLastRunSchema = Type.Object(
  {
    /** When the accepted occurrence started (epoch ms). */
    firedAtMs: Type.Number({ minimum: 0 }),
    /**
     * How the run ended — the runtime's terminal event — or `started` while it has not ended yet, or `undelivered`
     * for a completed run whose result was lost (T-1549).
     */
    outcome: Type.Union([
      Type.Literal("completed"),
      Type.Literal("undelivered"),
      Type.Literal("failed"),
      Type.Literal("aborted"),
      Type.Literal("started"),
    ]),
    /** First non-empty line of the result, the failure message, or the abort reason. */
    firstLine: Type.Optional(Type.String({ maxLength: CRON_LAST_RUN_FIRST_LINE_MAX })),
  },
  { additionalProperties: false },
);
export type CronLastRun = Static<typeof CronLastRunSchema>;

export const CronNoNextRunNoticeSchema = Type.Object(
  {
    /** The told schedule in its canonical text form, compared with the job's current one. */
    schedule: Type.String({ minLength: 1 }),
    /** When the notice was handed to delivery (epoch ms). */
    atMs: Type.Number({ minimum: 0 }),
  },
  { additionalProperties: false },
);
export type CronNoNextRunNotice = Static<typeof CronNoNextRunNoticeSchema>;

export const CronNetworkRetrySchema = Type.Object(
  {
    /** When the failed run ended (epoch ms): the network counts as back only on evidence after it. */
    failedAtMs: Type.Number({ minimum: 0 }),
    /** The occurrence's own scheduled time, so a late second run still names it. */
    scheduledAtMs: Type.Optional(Type.Number({ minimum: 0 })),
    /** First line of the failure, for the notice sent if the occurrence is given up. */
    firstLine: Type.Optional(Type.String({ maxLength: CRON_LAST_RUN_FIRST_LINE_MAX })),
  },
  { additionalProperties: false },
);
export type CronNetworkRetry = Static<typeof CronNetworkRetrySchema>;

export const CronLastRunFileSchema = Type.Object(
  {
    version: Type.Literal(CRON_LAST_RUN_FILE_VERSION),
    /** Job id → its last run. */
    runs: Type.Record(Type.String({ minLength: 1 }), CronLastRunSchema),
    /**
     * Job id → the moment up to which missed occurrences were already told to the owner (epoch ms, T-969).
     * Kept apart from `runs`: a run record says when the job last fired, and a notice must not move that.
     * The next startup counts only occurrences after the later of the two.
     */
    missedNoticedThroughMs: Type.Optional(Type.Record(Type.String({ minLength: 1 }), Type.Number({ minimum: 0 }))),
    /**
     * Job id → the schedule the owner was already told has no next run, and when (T-1253). A recurring job whose
     * expression cannot be read is told once per schedule, not at every startup; a different schedule is told
     * again. Same accepted limit as `started`: a build from before this field reads the whole file as "no record".
     */
    noNextRunNoticed: Type.Optional(Type.Record(Type.String({ minLength: 1 }), CronNoNextRunNoticeSchema)),
    /**
     * Job id → the failed occurrence that waits for the network to run once more (T-1974); its failure has not been
     * told yet. Removed by the same write that records the second run as `started`, so it can neither run twice nor
     * be forgotten over a restart. Top level, not inside the run record: an older build then still reads the records.
     */
    networkRetry: Type.Optional(Type.Record(Type.String({ minLength: 1 }), CronNetworkRetrySchema)),
  },
  { additionalProperties: false },
);
export type CronLastRunFile = Static<typeof CronLastRunFileSchema>;

export const parseCronLastRunFile = parserFor(CronLastRunFileSchema);

/** How the store reads the file — the newer-file rule included (`contracts/persisted-format.ts`). */
export const cronLastRunFileFormat = persistedFormat(CronLastRunFileSchema);

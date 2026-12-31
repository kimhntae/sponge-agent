/**
 * The persisted shape of cron jobs that must survive restarts.
 *
 * **Holds something different from config `cron.jobs`.** Config jobs are re-read from the config file
 * on every startup, so they have no reason to be persisted. What is stored here is **message jobs
 * added dynamically at runtime** — schedules the model creates with the `cron_create` tool (`cron:`
 * prefix), which before 2026-09-06 mirrored the native claudecode `CronCreate` (`cc-cron:` prefix).
 * Since they were written in no config file, they vanished when the process died.
 *
 * Only message jobs exist here. sponge's own upkeep is not a cron job — it runs on the system job queue,
 * which keeps its own record (`contracts/system-jobs/job.ts`).
 *
 * **Runtime state (`nextRunAtMs`, `consecutiveErrors`, etc.) is not stored either.** The next run time
 * is deterministically recomputed from the schedule, and missed one-shot jobs are already handled by
 * `atMissedPolicy`. Storing state would only introduce a new problem: the clock at save time and the
 * clock at restore time can disagree.
 */
import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { CronScheduleConfigSchema, CronWatchPathsSchema } from "./config.js";
import { CronDeliveryTargetSchema, type CronDeliveryTarget } from "./delivery.js";
import type { SchemaIssue } from "../parse.js";
import { newerFormatOf, type PersistedFormat, type PersistedRead } from "../persisted-format.js";

/** Current file format version — the only one read and written. */
export const PERSISTED_CRON_VERSION = 2;

export const PersistedCronJobSchema = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    name: Type.String({ minLength: 1 }),
    schedule: CronScheduleConfigSchema,
    message: Type.String({ minLength: 1 }),
    sessionKey: Type.String({ minLength: 1 }),
    model: Type.Optional(Type.String({ minLength: 1 })),
    timeoutSeconds: Type.Optional(Type.Number({ minimum: 1 })),
    /**
     * The channel and session that created the job (new in v2). This is the result delivery address.
     *
     * It **points somewhere different from `sessionKey`** (the session where it runs): a cron run executes
     * in its own isolated session, and its result returns to the origin written here.
     */
    origin: Type.Optional(CronDeliveryTargetSchema),
    /**
     * Shared-zone paths whose changes gate each run (relative, normalized). Added without a version bump:
     * files of jobs without it stay byte-identical, so only a job that uses `watch` cannot be read by an
     * older build (which leaves that job alone in the file, does not run it and tells the owner — see
     * `persistedCronJobsFormat`). The cursor — runtime state
     * — is not here but in the project's `cron-watch.json` (`contracts/cron/watch-cursor.ts`).
     */
    watch: Type.Optional(CronWatchPathsSchema),
    /**
     * Whether `name` was derived from the instruction (true) or given by the user (false). Absent on jobs saved
     * before it existed. Added without a version bump, like `watch`: a build that predates it leaves a job
     * carrying it in the file and does not run it. `cron_update` reads it to rename a job whose instruction changed.
     */
    nameAuto: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);
export type PersistedCronJob = Static<typeof PersistedCronJobSchema>;

export const PersistedCronJobsFileSchema = Type.Object(
  {
    version: Type.Literal(PERSISTED_CRON_VERSION),
    jobs: Type.Array(PersistedCronJobSchema),
  },
  { additionalProperties: false },
);
export type PersistedCronJobsFile = Static<typeof PersistedCronJobsFileSchema>;

export type PersistedCronJobsParseResult =
  | { ok: true; file: PersistedCronJobsFile }
  | { ok: false; reason: string };

function firstError(schema: Parameters<typeof Value.Errors>[0], raw: unknown): string {
  const first = [...Value.Errors(schema, raw)][0];
  return first ? `${first.path || "/"}: ${first.message}` : "schema mismatch";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Strict check of the whole file: every job must fit. It answers "is this file clean?" — the doctor reports
 * a file that is not. Loading does not use it; it reads job by job (`persistedCronJobsFormat`).
 */
export function validatePersistedCronJobs(raw: unknown): PersistedCronJobsParseResult {
  if (!Value.Check(PersistedCronJobsFileSchema, raw)) {
    return { ok: false, reason: firstError(PersistedCronJobsFileSchema, raw) };
  }
  return { ok: true, file: raw };
}

/**
 * The outer shape alone: a known version and a list. Each job is checked on its own afterwards, so the
 * items are `unknown` here. Extra top-level fields are still refused — an envelope sponge does not know is
 * not a file it can rewrite without losing something.
 */
const PersistedCronJobsEnvelopeSchema = Type.Object(
  {
    version: Type.Literal(PERSISTED_CRON_VERSION),
    jobs: Type.Array(Type.Unknown()),
  },
  { additionalProperties: false },
);

/**
 * A job that did not fit the schema. `raw` is the job as it is on disk: it stays in the file, and the store writes
 * it back unchanged with every save. `origin` is set only when that field alone is valid.
 */
export type RejectedPersistedCronJob = {
  index: number;
  reason: string;
  raw: unknown;
  origin?: CronDeliveryTarget;
};

export type PersistedCronJobsEntriesResult =
  | { ok: true; version: typeof PERSISTED_CRON_VERSION; jobs: PersistedCronJob[]; rejected: RejectedPersistedCronJob[] }
  | { ok: false; reason: string };

/**
 * Reads the file **job by job**. One job that does not fit — a value a newer build added (a new channel, a new
 * schedule kind) or a hand edit — must not cost the project every schedule, nor be lost: the jobs that fit are
 * returned and the others come back as `rejected`. A rejected job stays in the file as it is on disk; this build
 * does not run it, writes it back with every save and tells the owner (user decision 2026-11-26, T-1627 — it
 * replaced T-1235's copy-aside-and-drop, under which a job a newer build wrote did not come back after going back
 * to that build). A value cannot tell a newer build's job from a broken one (both are a mismatch), so both are
 * kept the same way (`contracts/persisted-format.ts`) — and so is a job whose only mismatch is fields this build
 * does not know (user decision 2026-11-27, T-1635: it no longer makes the whole file read-only). A file whose
 * outer shape is wrong (an unknown version, `jobs` not a list, an unknown top-level field) is still refused whole.
 *
 * A rejected job's `origin` is offered when that field alone is valid: it is the conversation the notice
 * belongs in.
 *
 * The store does not call this; only tests do. It reads through `persistedCronJobsFormat` below, which sorts the jobs
 * the same way but tells a newer build's file (a higher version, an unknown top-level field) from a broken one.
 */
export function parsePersistedCronJobsEntries(raw: unknown): PersistedCronJobsEntriesResult {
  if (!Value.Check(PersistedCronJobsEnvelopeSchema, raw)) {
    return { ok: false, reason: firstError(PersistedCronJobsEnvelopeSchema, raw) };
  }
  return sortJobs(raw);
}

export type PersistedCronJobsEntries = Extract<PersistedCronJobsEntriesResult, { ok: true }>;

function issuesOf(schema: Parameters<typeof Value.Errors>[0], raw: unknown): SchemaIssue[] {
  return [...Value.Errors(schema, raw)].map((e) => ({ path: e.path, message: e.message }));
}

/** The jobs of an envelope that fits: jobs that fit, and jobs that do not for any reason (`rejected`). */
function sortJobs(envelope: { version: typeof PERSISTED_CRON_VERSION; jobs: unknown[] }): PersistedCronJobsEntries {
  const jobs: PersistedCronJob[] = [];
  const rejected: RejectedPersistedCronJob[] = [];
  envelope.jobs.forEach((item, index) => {
    if (Value.Check(PersistedCronJobSchema, item)) {
      jobs.push(item);
      return;
    }
    const origin: unknown = isRecord(item) ? item.origin : undefined;
    rejected.push({
      index,
      reason: firstError(PersistedCronJobSchema, item),
      // As it is on disk, not as read: this is what is written back, so the file keeps it byte for byte.
      raw: item,
      ...(Value.Check(CronDeliveryTargetSchema, origin) ? { origin } : {}),
    });
  });
  return { ok: true, version: envelope.version, jobs, rejected };
}

function readCronJobsFile(raw: unknown): PersistedRead<PersistedCronJobsEntries> {
  if (Value.Check(PersistedCronJobsEnvelopeSchema, raw)) return { ok: true, value: sortJobs(raw) };
  const issues = issuesOf(PersistedCronJobsEnvelopeSchema, raw);
  const newer = newerFormatOf(PersistedCronJobsEnvelopeSchema, raw);
  if (newer === undefined) return { ok: false, issues };
  // The envelope's items are not checked by its schema, so an unknown field it reports is a top-level one.
  if (newer.kind !== "fields" || !isRecord(raw)) return { ok: false, issues, newer };
  const unknown = new Set(newer.paths.map((p) => p.slice(1)));
  const envelope: unknown = Object.fromEntries(Object.entries(raw).filter(([key]) => !unknown.has(key)));
  if (!Value.Check(PersistedCronJobsEnvelopeSchema, envelope)) return { ok: false, issues, newer };
  return { ok: false, issues, newer, known: sortJobs(envelope) };
}

/**
 * How the store reads `cron.json` under the newer-file rule (T-1542). Only the envelope can make the file newer:
 * a higher version (no known view) or an unknown top-level field (the known view holds the jobs). Such a file is
 * read-only and not rewritten. A job that does not fit — an unknown value, a hand edit, or fields only a newer
 * build knows (T-1635) — is `rejected` in every case: kept in the file as it is, not run, and the rest of the
 * file is still saved.
 */
export const persistedCronJobsFormat: PersistedFormat<PersistedCronJobsEntries> = { parse: readCronJobsFile };

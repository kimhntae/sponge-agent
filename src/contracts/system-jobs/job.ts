/**
 * contracts/system-jobs/job.ts
 *
 * The contract of a **system job** — work sponge does for itself (distillation, structure review, …) on
 * its own queue, apart from the user's schedules (`CronScheduler`). The user cannot turn these off; the
 * queue runs a job at its scheduled time, once more for a missed slot, holds it while that project has a
 * run in progress, and lets a caller ask for it now (`app/system-jobs/queue.ts` — the rules live there).
 *
 * Two files per scope are written from these shapes, both inside sponge's sealed state folder:
 * - the **state file** (`system-jobs.json`) — per job, when it last succeeded, the last result, and the
 *   failure backoff. Overwritten. It does not hold a job's own progress mark (`distilledUntil`,
 *   `lastReviewedAt`): "how far the work got" belongs to the job, "when it ran" belongs to the queue.
 * - the **run history** (`system-jobs-runs.jsonl`) — one line per run, with its LLM calls and tokens.
 *   Appended only.
 *
 * A system job is not an agent run (spec PM-25): it is plain code or a single tool-less model call made
 * through `ctx.llm`, which the queue meters so the history can say what each run cost.
 */
import { Type, type Static } from "@sinclair/typebox";
import type { AttemptExecutor } from "../execution.js";
import { parserFor } from "../parse.js";
import { persistedFormat } from "../persisted-format.js";

/** `project` — the queue runs one instance per project · `global` — one instance for the whole install. */
export type SystemJobScope = "project" | "global";

/**
 * Why a run started.
 * - `scheduled` — its slot came while the Gateway was up
 * - `missed` — a slot passed with no successful run (the Gateway was off or the machine slept)
 * - `request` — someone asked for it now and it must not wait for the conversation (the agent's tool)
 * - `prepare` — someone asked for it now but it may wait until the project's run ends (context assembly)
 */
export type SystemJobTrigger = "scheduled" | "missed" | "request" | "prepare";

/** `done` — work was done · `nothing` — nothing to do (counts as success) · `failed` — retried after a backoff. */
export type SystemJobOutcome = "done" | "nothing" | "failed";

/** What one run of a job reports. `value` is the job's own result, handed to whoever asked for the run. */
export type SystemJobResult<R> = {
  readonly outcome: SystemJobOutcome;
  /** Short reason for `failed` (or for `nothing`, when useful). */
  readonly reason?: string;
  /** One line about what the run did, kept in the run history (e.g. the distilled range). */
  readonly summary?: string;
  readonly value?: R;
};

/** What the queue hands a job for one run. */
export type SystemJobContext = {
  /** The project this instance works for; absent for a `global` job. */
  readonly projectId: string | undefined;
  /**
   * The model executor to use for this run — every call through it is counted into this run's history.
   * A job passes it on to the services it calls; it never uses an executor of its own.
   */
  readonly llm: AttemptExecutor;
};

export interface SystemJob<R> {
  /** Stable id — the key in the state file and the history. Never renamed (old records would orphan). */
  readonly id: string;
  readonly scope: SystemJobScope;
  /** A cron expression in the machine's local time zone. */
  readonly schedule: { readonly kind: "cron"; readonly expr: string };
  /**
   * `model` — calls the model: one such job runs at a time across all projects, and it waits while the
   * project has a run in progress. `none` — plain code: neither limit applies.
   */
  readonly needs: "model" | "none";
  /** Jobs of the same scope that must finish first when both are due (or running) together. */
  readonly after?: readonly string[];
  /** Hard limit for one run. The queue aborts `signal` when it passes and records a failure. */
  readonly timeoutMs: number;
  /**
   * For a job with no record yet: when it last ran, read from the job's own mark (ms), or `undefined`
   * when it never did (then it runs once). Lets a first start after install skip work already done.
   */
  readonly seed?: (projectId: string | undefined) => number | undefined;
  run(ctx: SystemJobContext, signal: AbortSignal): Promise<SystemJobResult<R>>;
}

// ---------------------------------------------------------------------------
// State file — `system-jobs.json`
// ---------------------------------------------------------------------------

export const SYSTEM_JOB_STATE_VERSION = 1;

const OutcomeSchema = Type.Union([Type.Literal("done"), Type.Literal("nothing"), Type.Literal("failed")]);
const TriggerSchema = Type.Union([
  Type.Literal("scheduled"),
  Type.Literal("missed"),
  Type.Literal("request"),
  Type.Literal("prepare"),
]);
const IsoTimeSchema = Type.String({ minLength: 1 });

export const SystemJobStateSchema = Type.Object(
  {
    /** Start of the last **successful** run (`done` or `nothing`). A failure leaves it as it was. */
    lastRunAt: Type.Optional(IsoTimeSchema),
    lastResult: Type.Optional(
      Type.Object(
        {
          outcome: OutcomeSchema,
          at: IsoTimeSchema,
          reason: Type.Optional(Type.String()),
        },
        { additionalProperties: false },
      ),
    ),
    consecutiveFailures: Type.Integer({ minimum: 0 }),
    /** No retry before this time (failure backoff). */
    retryAt: Type.Optional(IsoTimeSchema),
  },
  { additionalProperties: false },
);
export type SystemJobState = Static<typeof SystemJobStateSchema>;

export const SystemJobStateFileSchema = Type.Object(
  {
    version: Type.Literal(SYSTEM_JOB_STATE_VERSION),
    jobs: Type.Record(Type.String({ minLength: 1 }), SystemJobStateSchema),
  },
  { additionalProperties: false },
);
export const parseSystemJobStateFile = parserFor(SystemJobStateFileSchema);

// ---------------------------------------------------------------------------
// Run history — `system-jobs-runs.jsonl`, one line per run
// ---------------------------------------------------------------------------

/**
 * The line version (`v`, `contracts/persisted-format.ts` "Line files", T-1737). Not written: a line without `v` is
 * version 1. The schema accepts `v: 1` so a line that states it is not read as broken.
 */
export const SYSTEM_JOB_RUN_LINE_VERSION = 1;

export const SystemJobRunLineSchema = Type.Object(
  {
    v: Type.Optional(Type.Literal(SYSTEM_JOB_RUN_LINE_VERSION)),
    job: Type.String({ minLength: 1 }),
    /** Absent for a global job. */
    projectId: Type.Optional(Type.String({ minLength: 1 })),
    trigger: TriggerSchema,
    startedAt: IsoTimeSchema,
    endedAt: IsoTimeSchema,
    outcome: OutcomeSchema,
    reason: Type.Optional(Type.String()),
    llmCalls: Type.Integer({ minimum: 0 }),
    tokens: Type.Object(
      {
        input: Type.Integer({ minimum: 0 }),
        output: Type.Integer({ minimum: 0 }),
        cacheRead: Type.Integer({ minimum: 0 }),
        cacheWrite: Type.Integer({ minimum: 0 }),
      },
      { additionalProperties: false },
    ),
    /** The model of the last call that reported one. */
    model: Type.Optional(Type.String()),
    summary: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);
export type SystemJobRunLine = Static<typeof SystemJobRunLineSchema>;
export const parseSystemJobRunLine = parserFor(SystemJobRunLineSchema);

/** How the store reads `system-jobs.json` — the newer-file rule included (`contracts/persisted-format.ts`). */
export const systemJobStateFileFormat = persistedFormat(SystemJobStateFileSchema);

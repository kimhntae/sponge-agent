import { Type, type Static } from "@sinclair/typebox";
import { parserFor } from "../parse.js";

export const CronScheduleConfigSchema = Type.Union([
  Type.Object({ kind: Type.Literal("cron"), expr: Type.String({ minLength: 1 }), tz: Type.Optional(Type.String()) }),
  Type.Object({ kind: Type.Literal("every"), everyMs: Type.Number({ minimum: 1 }), anchorMs: Type.Optional(Type.Number()) }),
  Type.Object({ kind: Type.Literal("at"), at: Type.String({ minLength: 1 }) }),
]);

/**
 * A job's `watch` paths: relative to the shared zone, at least one. Only the shape is checked here;
 * whether a path stays inside the shared zone is `normalizeWatchPath` (`core/cron/watch.ts`), shared
 * by every place that accepts the field. One schema serves the tool input, config jobs and the job file.
 */
export const CronWatchPathsSchema = Type.Array(Type.String({ minLength: 1 }), { minItems: 1 });

/** An element of cron.jobs[] in config.json. Message cron jobs only. */
export const CronJobConfigSchema = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    name: Type.Optional(Type.String({ minLength: 1 })),
    enabled: Type.Optional(Type.Boolean()),
    schedule: CronScheduleConfigSchema,
    message: Type.String({ minLength: 1 }),
    model: Type.Optional(Type.String({ minLength: 1 })),
    timeoutSeconds: Type.Optional(Type.Number({ minimum: 1 })),
    sessionKey: Type.Optional(Type.String({ minLength: 1 })),
    watch: Type.Optional(CronWatchPathsSchema),
  },
  { additionalProperties: true },
);
export const parseCronJobConfig = parserFor(CronJobConfigSchema);

/**
 * The `cron` block of config.json. Only the block's own fields are typed here; `jobs[]` elements and
 * `atMissedPolicy` stay `unknown` on purpose — `app/bootstrap/cron.ts` checks them one by one so
 * that a single bad job or a typo in the policy drops or warns about that one thing instead of
 * rejecting the whole block (and every other job with it).
 */
export const CronConfigSchema = Type.Object(
  {
    enabled: Type.Optional(Type.Boolean()),
    jobs: Type.Optional(Type.Array(Type.Unknown())),
    atMissedPolicy: Type.Optional(Type.Unknown()),
  },
  { additionalProperties: true },
);
export type CronConfig = Static<typeof CronConfigSchema>;
export const parseCronConfig = parserFor(CronConfigSchema);

/**
 * The instruction text of a `cron.jobs[]` element, for `sponge doctor`. Looser than `CronJobConfigSchema` on
 * purpose: doctor looks for stale names in text the user wrote, so a job whose schedule is wrong still has its
 * message read. `name` and `id` stay `unknown`; which one labels the job is the reader's choice.
 */
export const parseCronJobMessage = parserFor(
  Type.Object(
    { message: Type.String(), name: Type.Optional(Type.Unknown()), id: Type.Optional(Type.Unknown()) },
    { additionalProperties: true },
  ),
);

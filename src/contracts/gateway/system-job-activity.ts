/**
 * contracts/gateway/system-job-activity.ts
 *
 * The WS event (`systemJobActivity`) the Gateway broadcasts when a system job run starts or finishes, so
 * the CLI status bar can say sponge is working in the background. It is the system job queue's own event,
 * separate from `cronActivity` (the user's schedules): the two queues change for different reasons, so
 * their events do too. The CLI shows it only for its own project's jobs and for global jobs.
 */
import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

export const SYSTEM_JOB_ACTIVITY_EVENT = "systemJobActivity";

export const SystemJobActivityPayloadSchema = Type.Object({
  job: Type.String({ minLength: 1 }),
  /** Absent for a global job. */
  projectId: Type.Optional(Type.String({ minLength: 1 })),
  status: Type.Union([Type.Literal("started"), Type.Literal("finished")]),
});
export type SystemJobActivityPayload = Static<typeof SystemJobActivityPayloadSchema>;

/**
 * One system job run in progress, as `session.init` hands it to a connecting CLI — the same `job` and
 * `projectId` the activity event carries, so a snapshot entry and a later `finished` event match.
 */
export const RunningSystemJobSchema = Type.Object({
  job: Type.String({ minLength: 1 }),
  /** Absent for a global job. */
  projectId: Type.Optional(Type.String({ minLength: 1 })),
});
export type RunningSystemJob = Static<typeof RunningSystemJobSchema>;

/** Validates fail-soft: a payload this CLI does not understand is dropped, not thrown. */
export function parseSystemJobActivityPayload(raw: unknown): SystemJobActivityPayload | undefined {
  return Value.Check(SystemJobActivityPayloadSchema, raw) ? raw : undefined;
}

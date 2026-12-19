import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

/**
 * Payload the Gateway broadcasts to the CLI when a CronScheduler job starts or stops, and when a job is
 * registered or removed. It is not tied to a run or session, so it is sent as a separate WS event
 * (`cronActivity`) rather than on the `agent` stream. Every connection gets it; the CLI keeps only its own
 * project's jobs.
 */
export const CronActivityPayloadSchema = Type.Object({
  jobId: Type.String(),
  name: Type.String(),
  /** The project the job was scheduled from. Absent when unknown; such an event is shown anywhere. */
  projectId: Type.Optional(Type.String({ minLength: 1 })),
  /** `running` from acceptance until the run actually ends; `idle` otherwise. */
  status: Type.Union([Type.Literal("running"), Type.Literal("idle")]),
  /** Only included on idle: the next scheduled run time (epoch ms).
   * Absent means nothing is scheduled (a one-time job has finished, or the job was removed). */
  nextRunAtMs: Type.Optional(Type.Number()),
});
export type CronActivityPayload = Static<typeof CronActivityPayloadSchema>;

/**
 * One job of the connection's project, as `session.init` hands it to a connecting CLI, so the status bar
 * knows about runs and countdowns that began before it connected. Later `cronActivity` events with the same
 * `jobId` replace it.
 */
export const CronJobSnapshotSchema = Type.Object({
  jobId: Type.String(),
  /** Accepted and its run has not ended yet. */
  running: Type.Boolean(),
  /** Next scheduled run time (epoch ms); absent while running or when nothing is scheduled. */
  nextRunAtMs: Type.Optional(Type.Number()),
});
export type CronJobSnapshot = Static<typeof CronJobSnapshotSchema>;

/**
 * Keeps the well-formed entries of a snapshot list and drops the rest, so one bad entry does not cost the
 * whole connection response. Not an array means no snapshot (`undefined`); an empty array stays empty.
 */
export function parseCronJobSnapshots(raw: unknown): CronJobSnapshot[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw
    .filter((entry): entry is CronJobSnapshot => Value.Check(CronJobSnapshotSchema, entry))
    .map((entry) => ({
      jobId: entry.jobId,
      running: entry.running,
      ...(entry.nextRunAtMs !== undefined ? { nextRunAtMs: entry.nextRunAtMs } : {}),
    }));
}

/** Validates fail-soft, so even a newer server paired with an older CLI does not crash. */
export function parseCronActivityPayload(raw: unknown): CronActivityPayload | undefined {
  return Value.Check(CronActivityPayloadSchema, raw) ? raw : undefined;
}

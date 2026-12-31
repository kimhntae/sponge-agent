/**
 * adapters/gateway/handlers/submit-response.ts
 *
 * How a run-submitting RPC (`agent`, `chat.send`, `skill.new`) answers its own connection: bind the run to the
 * connection, send the `accepted` response at once, then send the `final` response with the same request
 * id when the run settles. Both RPCs share this one tail so the two responses cannot drift (T-554 D7).
 *
 * The final wait never rejects: `waitForRun` resolves a timeout as a `wait_timeout` snapshot, which
 * `buildFinalAgentPayload` turns into a wire `timeout`.
 */
import type { AgentServiceRunResult } from "../../../contracts/runtime.js";
import { ErrorCodes, buildError } from "../../../contracts/gateway/frames.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import type { HandlerConnection } from "../handler-types.js";
import { buildAcceptedAgentPayload, buildFinalAgentPayload } from "../payloads.js";

/** Log event names per RPC — kept as they were before the tails merged. */
export type SubmitLogEvents = { accepted: string; final: string };

export function respondAcceptedThenFinal(
  connection: HandlerConnection,
  requestId: string,
  workflow: AgentServiceRunResult,
  logger: StructuredLogger,
  events: SubmitLogEvents,
  /** See `AcceptedAgentPayload.pictures`. */
  pictures?: number,
): void {
  const runId = workflow.accepted.runId;
  // Without this registration the run's events reach no connection (there is no fallback).
  connection.gateway.registerRun(runId, connection.connId);
  connection.push({ type: "res", id: requestId, ok: true, payload: buildAcceptedAgentPayload(workflow.accepted, pictures) });
  logger.info(events.accepted, { requestId, runId });

  queueMicrotask(async () => {
    const snapshot = await workflow.finalSnapshotPromise;
    const finalResponse = buildFinalAgentPayload(snapshot, (message) => buildError(ErrorCodes.UNAVAILABLE, message));
    connection.push({
      type: "res",
      id: requestId,
      ok: finalResponse.ok,
      payload: finalResponse.payload,
      ...(finalResponse.ok === false ? { error: finalResponse.error } : {}),
    });
    logger.info(events.final, { requestId, runId, status: finalResponse.payload.status });
  });
}

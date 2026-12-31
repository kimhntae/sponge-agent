import type {
  AcceptedAgentPayload,
  FinalAgentResponse,
  GatewayWaitResult,
  AcceptedResult,
  RunSnapshot,
} from "../../contracts/gateway/payloads.js";

export function buildAcceptedAgentPayload(accepted: AcceptedResult, pictures?: number): AcceptedAgentPayload {
  return {
    runId: accepted.runId,
    acceptedAt: accepted.acceptedAt,
    sessionId: accepted.sessionId,
    sessionKey: accepted.sessionKey,
    status: "accepted",
    ...(pictures !== undefined ? { pictures } : {}),
  };
}

/** What a runtime wait hands the adapter: a finished run, or a wait that ended without one. */
type RuntimeWaitOutcome =
  | RunSnapshot
  | { runId: string; status: "wait_timeout" }
  | { runId: string; status: "not_found" }
  | null;

type WaitExpiry = Exclude<RuntimeWaitOutcome, RunSnapshot>;

/** States where the wait has ended but the run has not terminated. On the wire they go out as `timeout`. */
function isWaitExpiry(outcome: RuntimeWaitOutcome): outcome is WaitExpiry {
  return outcome === null || outcome.status === "wait_timeout" || outcome.status === "not_found";
}

export function mapRuntimeWaitToGatewayWait(snapshot: RuntimeWaitOutcome): GatewayWaitResult {
  // The internal `wait_timeout` (wait expired) and the wire `timeout` **are intentionally named
  // differently**: internally it must be distinct from run termination; on the wire, existing client
  // parsing must hold.
  // (Splitting all three on the wire is a protocol change to handle together with the new `runs.wait`.)
  if (isWaitExpiry(snapshot)) {
    return {
      runId: snapshot?.runId,
      status: "timeout",
    };
  }
  if (snapshot.status === "aborted") {
    return {
      runId: snapshot.runId,
      status: snapshot.abortReason === "timeout" ? "timeout" : "aborted",
      startedAt: snapshot.startedAt,
      endedAt: snapshot.completedAt,
      summary: snapshot.error ?? undefined,
    };
  }
  if (snapshot.status === "error") {
    return {
      runId: snapshot.runId,
      status: "error",
      startedAt: snapshot.startedAt,
      endedAt: snapshot.completedAt,
      error: snapshot.error ?? undefined,
    };
  }
  return {
    runId: snapshot.runId,
    status: "ok",
    startedAt: snapshot.startedAt,
    endedAt: snapshot.completedAt,
  };
}

export function buildFinalAgentPayload(
  snapshot: RuntimeWaitOutcome,
  buildError: (message: string) => { code: string; message: string } = (message) => ({
    code: "UNAVAILABLE",
    message,
  }),
): FinalAgentResponse {
  // The internal `wait_timeout` (wait expired) and the wire `timeout` **are intentionally named
  // differently**: internally it must be distinct from run termination; on the wire, existing client
  // parsing must hold.
  // (Splitting all three on the wire is a protocol change to handle together with the new `runs.wait`.)
  if (isWaitExpiry(snapshot)) {
    return {
      ok: true,
      payload: {
        runId: snapshot?.runId ?? "",
        status: "timeout",
      },
    };
  }
  if (snapshot.status === "aborted") {
    return {
      ok: true,
      payload: {
        runId: snapshot.runId,
        status: snapshot.abortReason === "timeout" ? "timeout" : "aborted",
        summary: snapshot.error ?? undefined,
      },
    };
  }
  if (snapshot.status === "error") {
    const error = buildError(snapshot.error ?? "agent run failed");
    return {
      ok: false,
      payload: {
        runId: snapshot.runId,
        status: "error",
        summary: snapshot.error ?? "agent run failed",
      },
      error,
    };
  }
  return {
    ok: true,
    payload: {
      runId: snapshot.runId,
      status: "ok",
      summary: "completed",
      result: {
        payloads:
          typeof snapshot.result?.text === "string" && snapshot.result.text.length > 0
            ? [{ text: snapshot.result.text }]
            : [],
        meta: {
          attempt: snapshot.result?.attempt,
          model: snapshot.result?.model,
        },
      },
    },
  };
}

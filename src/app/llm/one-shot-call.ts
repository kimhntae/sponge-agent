/**
 * app/llm/one-shot-call.ts
 *
 * One model call with no tools: distillation, the structure review, compaction summaries, daily
 * summaries and the user profile verifier all ask the model once and read back its text. This helper
 * owns what those calls share — the attempt fields, the time limit and how a failure is classified.
 * What they do with the answer (injection scan, what an empty answer means, which log event) stays
 * with each caller, because those differ on purpose.
 *
 * - **Tools are off twice**: an empty registry, and `toolsDisabled`. An empty registry alone still
 *   lets some providers start their own tool plumbing (claudecode's MCP server).
 * - **The time limit is a race, not just a signal.** The executor is raced against the clock and the
 *   caller's signal, and aborted when either wins. A provider that ignores the signal cannot hold the
 *   caller, and a reply that arrives after the race is not used. Without `timeoutMs` there is no clock —
 *   the caller's signal is the only limit (the profile verifier: its tool owns the limit). The clock counts
 *   awake time when the caller hands the gateway's wake signal as `timer` (T-1515): on macOS a plain timer
 *   keeps running through a sleep, so a call made just before one would time out the instant the machine woke.
 * - **Once the race is decided, the reason stays.** The aborted executor usually rejects right after; that
 *   rejection is not an `error`, and when it arrives late it is noted at debug level only, so it never
 *   surfaces as an unhandled rejection.
 * - **A cut answer is its own result** (`cut`, with the executor's `cutOff` as `why`): an answer that hit
 *   the output limit or was refused is not the answer the caller asked for. Callers keep their previous
 *   state on it — a summary or a rewrite that stops mid-way must not replace the whole it summarises.
 *   An empty answer (`cutOff: "empty"`) is not `cut`: it comes back as `ok` with blank text, because what an
 *   empty answer means is each caller's to decide.
 * - **A signal already aborted** means the call is not made.
 * - **Errors are reported by `name` and `errorKind` only**: a provider's message can quote the request. `errorKind` is
 *   the `classifyError` category — a fixed word, so it says why the call failed (rate limit, auth, network) without
 *   copying any request text.
 */
import { randomUUID } from "node:crypto";
import type { AttemptCutOff, AttemptExecutor, AttemptInput } from "../../contracts/execution.js";
import type { StoreSessionKey } from "../../contracts/routing/store-session-key.js";
import { classifyError, type FailoverReason } from "../../core/models/failover.js";
import { emptyToolRegistry } from "../../core/tools/empty-registry.js";
import type { LogBindings, StructuredLogger } from "../../platform/observability/structured-logger.js";
import { realTimeTimer, type AwakeTimer } from "../../platform/clock/wake-signal.js";

/** Debug event for a rejection that arrives after the race was decided, unless the caller names its own. */
export const ONE_SHOT_LATE_FAILURE_EVENT = "llm.one_shot.late_failure";

export type OneShotLlmCall = {
  readonly executor: AttemptExecutor;
  readonly provider: string;
  readonly model: string;
  readonly prompt: string;
  /**
   * Used as both the session key and the session id of the attempt. A key of the owning project under
   * a rest of its own (`storeSessionKey({ projectId, rest: "distill" })`), never a conversation's key:
   * the session id would then be the conversation's too.
   */
  readonly sessionKey: StoreSessionKey;
  /** The run id is `<runIdPrefix>-<uuid>`. */
  readonly runIdPrefix: string;
  /** Omitted: no clock, only `signal` limits the call. */
  readonly timeoutMs?: number;
  /** What `timeoutMs` counts. Omitted: wall time (`realTimeTimer`). */
  readonly timer?: AwakeTimer;
  readonly signal?: AbortSignal;
  /** The conversation the prompt follows (the compaction summary's input). Omitted: none. */
  readonly history?: AttemptInput["history"];
  readonly logger?: StructuredLogger;
  /** Added to the late-failure debug log. */
  readonly logFields?: LogBindings;
  readonly lateFailureEvent?: string;
};

export type OneShotLlmResult =
  | { readonly kind: "ok"; readonly text: string }
  /** The answer ended early (`why`): `text` is a part of it. Every caller decides on this branch by name. */
  | { readonly kind: "cut"; readonly text: string; readonly why: Exclude<AttemptCutOff, "empty"> }
  | { readonly kind: "failed"; readonly reason: "timeout" | "aborted" }
  | { readonly kind: "failed"; readonly reason: "error"; readonly errorName: string; readonly errorKind: FailoverReason };

type StopReason = "timeout" | "aborted";

export async function callOneShotLlm(call: OneShotLlmCall): Promise<OneShotLlmResult> {
  if (call.signal?.aborted) return { kind: "failed", reason: "aborted" };

  const controller = new AbortController();
  let stopped: StopReason | undefined;
  /** Set once the call has returned: a stop that still arrives (a timer that fires late) no longer aborts anything. */
  let finished = false;
  let cancelTimer: (() => void) | undefined;
  let stopListening = (): void => undefined;
  const raced = new Promise<StopReason>((resolve) => {
    const stop = (reason: StopReason): void => {
      if (stopped !== undefined || finished) return;
      stopped = reason;
      resolve(reason);
      controller.abort();
    };
    if (call.timeoutMs !== undefined) cancelTimer = (call.timer ?? realTimeTimer).awakeTimeout(call.timeoutMs, () => stop("timeout"));
    const signal = call.signal;
    if (signal) {
      const onAbort = (): void => stop("aborted");
      signal.addEventListener("abort", onAbort, { once: true });
      stopListening = () => signal.removeEventListener("abort", onAbort);
    }
  });

  // Wrapped so that an executor that throws synchronously, or returns a plain value, is one promise.
  const attempt = Promise.resolve().then(() =>
    call.executor({
      runId: `${call.runIdPrefix}-${randomUUID()}`,
      sessionId: call.sessionKey,
      attempt: 1,
      provider: call.provider,
      model: call.model,
      history: call.history ?? [],
      turn: call.prompt,
      sessionKey: call.sessionKey,
      abortSignal: controller.signal,
      toolRegistry: emptyToolRegistry(),
      toolsDisabled: true,
    }),
  );
  // Nobody awaits the attempt once the race is decided; its rejection is noted here instead.
  attempt.catch((error: unknown) => {
    if (stopped === undefined) return;
    call.logger?.debug(call.lateFailureEvent ?? ONE_SHOT_LATE_FAILURE_EVENT, {
      ...call.logFields,
      runIdPrefix: call.runIdPrefix,
      error: errorName(error),
    });
  });

  try {
    const outcome = await Promise.race([attempt, raced]);
    if (outcome === "timeout" || outcome === "aborted") return { kind: "failed", reason: outcome };
    if (stopped !== undefined) return { kind: "failed", reason: stopped };
    const text = outcome.assistantText ?? "";
    // An empty answer is the caller's to read (see the header); only an answer that stopped early is `cut`.
    if (outcome.cutOff !== undefined && outcome.cutOff !== "empty") return { kind: "cut", text, why: outcome.cutOff };
    return { kind: "ok", text };
  } catch (error) {
    // An executor that rejected because the race aborted it failed for the race's reason.
    if (stopped !== undefined) return { kind: "failed", reason: stopped };
    return { kind: "failed", reason: "error", errorName: errorName(error), errorKind: classifyError(error) };
  } finally {
    finished = true;
    cancelTimer?.();
    stopListening();
  }
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import type { SessionStore } from "../../contracts/sessions/store.js";
import type { RunRecord, TranscriptEntryInput } from "./run-store.js";
import { isTerminalRunStatus, type ToolCall } from "./run-store.js";
import type { HookRegistry } from "../hooks/hook-registry.js";
import type { RuntimeStream, PayloadFor } from "../../contracts/runtime-events.js";
import type { AttemptCutOff, ToolCutOff } from "../../contracts/execution.js";
import type { FailoverReason } from "../../core/models/failover.js";
import { toolOutputRef } from "../../core/sessions/tool-output-ref.js";

function nowIso(): string {
  return new Date().toISOString();
}

type LifecycleOptions = {
  sessionStore: SessionStore;
  logger?: StructuredLogger;
  emit: <S extends RuntimeStream>(record: RunRecord, stream: S, data: PayloadFor<S>) => void;
  resolveWaiters: (record: RunRecord) => void;
  /** Writes a line into the conversation the run was accepted for (`record.sessionId`). */
  appendTranscript: (record: RunRecord, entry: TranscriptEntryInput) => void;
  clearTimeout: (record: RunRecord) => void;
  now?: () => string;
  hookRegistry?: HookRegistry;
};

export class AgentRunLifecycle {
  private readonly sessionStore: SessionStore;
  private readonly logger?: StructuredLogger;
  private readonly emit: <S extends RuntimeStream>(record: RunRecord, stream: S, data: PayloadFor<S>) => void;
  private readonly resolveWaiters: (record: RunRecord) => void;
  private readonly appendTranscript: (record: RunRecord, entry: TranscriptEntryInput) => void;
  private readonly clearTimeoutFn: (record: RunRecord) => void;
  private readonly now: () => string;
  private readonly hookRegistry: HookRegistry | undefined;

  constructor(options: LifecycleOptions) {
    this.sessionStore = options.sessionStore;
    this.logger = options.logger;
    this.emit = options.emit;
    this.resolveWaiters = options.resolveWaiters;
    this.appendTranscript = options.appendTranscript;
    this.clearTimeoutFn = options.clearTimeout;
    this.now = options.now ?? nowIso;
    this.hookRegistry = options.hookRegistry;
  }

  /**
   * Whether the conversation this run was accepted for is gone (its project was removed). A run writes into
   * its own conversation (`record.sessionId`) to the end even when its seat moved on (`/clear`, `/resume`),
   * so a seat switching conversations never makes a run stale — the late answer lands where it was asked,
   * not in the seat's new conversation (T-006 keeps holding by construction). The seat's own `/clear` aborts
   * the runs it started (`sessions.reset`), so their answers are not drawn on the cleared screen either.
   * Decided by state rather than by abort timing, so a tool that ignores the abort signal cannot leak.
   */
  isStale(record: RunRecord): boolean {
    if (this.sessionStore.hasConversation(record.sessionKey, record.sessionId)) return false;
    this.logger?.info("agent.run.stale_dropped", { runId: record.runId, sessionKey: record.sessionKey });
    return true;
  }

  accepted(record: RunRecord): void {
    this.sessionStore.markRunAccepted({
      sessionKey: record.sessionKey,
      sessionId: record.sessionId,
      runId: record.runId,
      acceptedAt: record.acceptedAt,
    });
    this.logger?.info("agent.run.accepted", {
      runId: record.runId,
      sessionId: record.sessionId,
      sessionKey: record.sessionKey,
    });
    this.emit(record, "lifecycle", { phase: "accepted", sessionId: record.sessionId });
  }

  async started(record: RunRecord): Promise<void> {
    record.status = "streaming";
    record.startedAt = this.now();
    this.logger?.info("agent.run.started", {
      runId: record.runId,
      sessionId: record.sessionId,
      sessionKey: record.sessionKey,
    });
    this.emit(record, "run.started", {
      phase: "started",
      input: record.message,
      ...(record.channel ? { channel: record.channel } : {}),
    });
    await this.hookRegistry?.emit("before_run", {
      runId: record.runId,
      sessionKey: record.sessionKey,
      sessionId: record.sessionId,
      message: record.message,
    });
  }

  attemptStarted(record: RunRecord, params: { attempt: number; model: string }): void {
    this.logger?.info("agent.run.attempt_started", {
      runId: record.runId,
      attempt: params.attempt,
      model: params.model,
    });
    this.emit(record, "lifecycle", {
      phase: "attempt.start",
      attempt: params.attempt,
      model: params.model,
    });
  }

  /**
   * `reason` is what the run does with the failure — the failover class, or the cut-off code of an answer that was
   * not whole — so this line names the same value as the run's later log lines. It is logged only (T-2446).
   */
  attemptErrored(
    record: RunRecord,
    params: { attempt: number; model: string; message: string; reason: FailoverReason | AttemptCutOff },
  ): void {
    this.logger?.warn("agent.run.attempt_error", {
      runId: record.runId,
      attempt: params.attempt,
      model: params.model,
      message: params.message,
      reason: params.reason,
    });
    this.emit(record, "lifecycle", {
      phase: "attempt.error",
      attempt: params.attempt,
      model: params.model,
      message: params.message,
    });
  }

  /**
   * Records one tool the moment it ends, whichever way the attempt then ends (T-1208). A result arriving after
   * the run finished — a tool that ignored the abort — is dropped and logged: the run's line count is already in
   * the store, and a line written now would land after a later run's user line and be read as that run's tool.
   * `cutOff` is given only for a tool its attempt left without a result, and only then lands on the line (T-1275).
   * Returns the `tool_output` reference of the line it wrote (T-1933), so the tool executor can cut the result for
   * the model and point at the whole; nothing when no line was written (a run that ended, a stale record).
   */
  toolResult(
    record: RunRecord,
    params: { attempt: number; model: string; toolCall: ToolCall; cutOff?: ToolCutOff | undefined },
  ): string | undefined {
    if (isTerminalRunStatus(record.status)) {
      this.logger?.warn("agent.run.tool_result_after_finish", {
        runId: record.runId,
        attempt: params.attempt,
        model: params.model,
        toolName: params.toolCall.name,
        status: record.status,
      });
      return undefined;
    }
    record.usage.toolCalls += 1;
    let ref: string | undefined;
    if (!this.isStale(record)) {
      const callNo = record.usage.toolCalls;
      this.appendTranscript(record, {
        role: "tool",
        toolName: params.toolCall.name,
        input: params.toolCall.input,
        result: params.toolCall.result,
        runId: record.runId,
        // Counted for every call, written or not, so a number is never reused within the run (T-1225).
        callNo,
        model: params.model,
        // The attempt that ran the tool, so a screen can tell an earlier attempt's tool after a failover (T-1350).
        attempt: params.attempt,
        ...(params.cutOff !== undefined ? { cutOff: params.cutOff } : {}),
      });
      ref = toolOutputRef({ runId: record.runId, callNo });
    }
    this.logger?.info("agent.run.tool_result", {
      runId: record.runId,
      attempt: params.attempt,
      model: params.model,
      toolName: params.toolCall.name,
    });
    // The `tool` stream emission was removed on 2026-08-20 — it had zero consumers.
    // ws-repl-client explicitly ignored it in a comment and Telegram did not handle it, yet the
    // **full** tool input and result were sent over WS on every call (bandwidth + unnecessary exposure).
    // `tool.start` (toolName, args) and `tool.done` (result) fully replace that information.
    // The transcript record above (role:"tool") is a separate path, so it stays as is.
    return ref;
  }

  assistantMessage(record: RunRecord, params: { attempt: number; model: string; text: string; lastTextStart?: number | undefined }): void {
    record.usage.assistantMessages += 1;
    this.logger?.info("agent.run.assistant_message", {
      runId: record.runId,
      attempt: params.attempt,
      model: params.model,
    });
    this.emit(record, "assistant", {
      phase: "message",
      attempt: params.attempt,
      model: params.model,
      text: params.text,
      ...(params.lastTextStart !== undefined ? { lastTextStart: params.lastTextStart } : {}),
    });
  }

  /**
   * A run finishes once, and this class is where that holds (T-1530): `complete`, `aborted` and `failed` on a
   * record that already ended change nothing — not the record, the transcript, the store counters
   * (`markRunFinished` adds on every call), the terminal event, the waiters nor `after_run`. Callers may race
   * (an `abort()` of an accepted run against its lane task, the run's safety net, a timeout during
   * auto-compaction) without guarding; the losing call leaves one warning so the race stays visible.
   */
  private alreadyFinished(record: RunRecord, attempted: "complete" | "aborted" | "failed"): boolean {
    if (!isTerminalRunStatus(record.status)) return false;
    this.logger?.warn("agent.run.finish_after_finish", {
      runId: record.runId,
      attempted,
      status: record.status,
    });
    return true;
  }

  async complete(
    record: RunRecord,
    params: {
      attempt: number;
      model: string;
      text: string;
      /** Where the last turn's text starts in `text`, for `after_run` only: the transcript does not keep it (T-2002). */
      lastTextStart?: number | undefined;
      contextOccupiedTokens?: number;
      cutOff?: AttemptCutOff | undefined;
      /** Whether `model` ran in place of the one the run was meant for; sent only when true (T-2408). */
      substituted?: boolean | undefined;
      /** This run's cache tokens as the provider reported them; absent means not reported (never 0 by default). */
      cacheReadTokens?: number | undefined;
      cacheWriteTokens?: number | undefined;
    },
  ): Promise<void> {
    if (this.alreadyFinished(record, "complete")) return;
    record.status = "complete";
    record.result = {
      text: params.text,
      attempt: params.attempt,
      model: params.model,
    };
    record.completedAt = this.now();
    this.clearTimeoutFn(record);
    if (!this.isStale(record)) {
      this.appendTranscript(record, {
        role: "assistant",
        text: record.result.text,
        runId: record.runId,
        model: params.model,
        // The attempt that answered: a screen compares it with the run's tool lines (T-1350).
        attempt: params.attempt,
        // Kept on the line so history assembly can tell a refused run from a whole answer (T-1198).
        ...(params.cutOff !== undefined ? { cutOff: params.cutOff } : {}),
      });
      this.sessionStore.markRunFinished({
        sessionKey: record.sessionKey,
        sessionId: record.sessionId,
        runId: record.runId,
        completedAt: record.completedAt,
        status: "complete",
        toolCalls: record.usage.toolCalls,
        assistantMessages: record.usage.assistantMessages,
      });
    }
    this.logger?.info("agent.run.completed", {
      runId: record.runId,
      attempt: params.attempt,
      model: params.model,
      // Only when the answer was not a whole one, so a refused or cut-off run can be found by this line.
      ...(params.cutOff !== undefined ? { cutOff: params.cutOff } : {}),
      // Only when the provider reported them, so a missing field means "not reported" and 0 means a cache miss.
      ...(params.cacheReadTokens !== undefined ? { cacheRead: params.cacheReadTokens } : {}),
      ...(params.cacheWriteTokens !== undefined ? { cacheWrite: params.cacheWriteTokens } : {}),
      // Tokens the run's last model call occupied (input + cache read + cache write): the prompt size of one call,
      // which the per-run cache sums above are not once tools ran. Same rule — absent when the provider did not report it.
      ...(params.contextOccupiedTokens !== undefined ? { contextOccupied: params.contextOccupiedTokens } : {}),
    });
    const sessionAfterRun = this.sessionStore.getSession(record.sessionKey);
    this.emit(record, "run.completed", {
      phase: "complete",
      attempt: params.attempt,
      model: params.model,
      ...(params.substituted === true ? { substituted: true } : {}),
      sessionTotalInput: sessionAfterRun?.usage.totalInputTokens ?? 0,
      sessionTotalOutput: sessionAfterRun?.usage.totalOutputTokens ?? 0,
      sessionTotalCacheRead: sessionAfterRun?.usage.totalCacheReadTokens ?? 0,
      sessionTotalCacheWrite: sessionAfterRun?.usage.totalCacheWriteTokens ?? 0,
      contextOccupiedTokens: params.contextOccupiedTokens ?? 0,
    });
    this.resolveWaiters(record);
    await this.hookRegistry?.emit("after_run", {
      runId: record.runId,
      sessionKey: record.sessionKey,
      sessionId: record.sessionId,
      message: record.message,
      model: params.model,
      status: "completed",
      requestSummary: record.message,
      responseSummary: params.text,
      ...(params.lastTextStart !== undefined ? { lastTextStart: params.lastTextStart } : {}),
    });
  }

  async aborted(record: RunRecord, params: { reason: string; extra?: Record<string, unknown> }): Promise<void> {
    if (this.alreadyFinished(record, "aborted")) return;
    record.status = "aborted";
    record.abortReason = params.reason;
    record.error = params.reason === "timeout" ? "run timed out" : "run aborted";
    record.completedAt = this.now();
    this.clearTimeoutFn(record);
    if (!this.isStale(record)) {
      this.sessionStore.markRunFinished({
        sessionKey: record.sessionKey,
        sessionId: record.sessionId,
        runId: record.runId,
        completedAt: record.completedAt,
        status: "aborted",
        toolCalls: record.usage.toolCalls,
        assistantMessages: record.usage.assistantMessages,
      });
    }
    this.logger?.warn("agent.run.aborted", {
      runId: record.runId,
      reason: record.abortReason,
      ...params.extra,
    });
    this.emit(record, "run.aborted", {
      phase: "aborted",
      reason: record.abortReason,
      ...params.extra,
    });
    this.resolveWaiters(record);
    await this.hookRegistry?.emit("after_run", {
      runId: record.runId,
      sessionKey: record.sessionKey,
      sessionId: record.sessionId,
      message: record.message,
      status: "aborted",
      requestSummary: record.message,
      responseSummary: `[aborted: ${record.abortReason ?? "aborted"}]`,
    });
  }

  async failed(record: RunRecord, params: { message: string; extra?: Record<string, unknown> }): Promise<void> {
    if (this.alreadyFinished(record, "failed")) return;
    record.status = "error";
    record.error = params.message;
    record.completedAt = this.now();
    this.clearTimeoutFn(record);
    if (!this.isStale(record)) {
      this.sessionStore.markRunFinished({
        sessionKey: record.sessionKey,
        sessionId: record.sessionId,
        runId: record.runId,
        completedAt: record.completedAt,
        status: "error",
        toolCalls: record.usage.toolCalls,
        assistantMessages: record.usage.assistantMessages,
      });
    }
    this.logger?.error("agent.run.failed", {
      runId: record.runId,
      message: params.message,
      ...params.extra,
    });
    this.emit(record, "run.failed", {
      phase: "error",
      message: params.message,
      ...params.extra,
    });
    this.resolveWaiters(record);
    await this.hookRegistry?.emit("after_run", {
      runId: record.runId,
      sessionKey: record.sessionKey,
      sessionId: record.sessionId,
      message: record.message,
      status: "error",
      requestSummary: record.message,
      responseSummary: `[error: ${params.message}]`,
    });
  }
}

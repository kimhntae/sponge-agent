import { normalizeStoreSessionKey } from "../../core/routing/session-key.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import type { RuntimeRunParams, RuntimeAbortResult } from "./runtime.js";
import type {
  AgentServiceLike,
  AgentServiceRunResult,
  RuntimeLike,
  WaitResultShape,
  AssistantMessageMeta,
  ResumeConversationResult,
} from "../../contracts/runtime.js";
import type { ClosedSessionSnapshot } from "../../contracts/sessions/closed-session.js";
import type { TranscriptEntry } from "./run-store.js";
import type { SessionSnapshot } from "../../contracts/sessions/store.js";
import { keepRecentTurns } from "./transcript-history.js";

export type ChatHistoryResult =
  | { status: "not_found"; sessionKey: string; messages: []; newerLines: 0 }
  | { status: "ok"; sessionKey: string; messages: TranscriptEntry[]; newerLines: number };

export class AgentService implements AgentServiceLike {
  readonly runtime: RuntimeLike;
  private readonly logger: StructuredLogger;

  constructor(options: { runtime: RuntimeLike; logger: StructuredLogger }) {
    if (!options.runtime) {
      throw new Error("AgentService requires runtime");
    }
    this.runtime = options.runtime;
    this.logger = options.logger;
  }

  runAgent(params: RuntimeRunParams) {
    this.logger.info("agent.service.run_requested", {
      sessionKey: params.sessionKey,
      timeoutMs: params.timeoutMs,
    });
    return this.runtime.run(params);
  }

  /**
   * Upper bound for a **one-shot wait** with no run bound, such as `chat.send`.
   *
   * The 5-second default of `InMemoryRunStore.waitForRun` is meant for explicit polling; using it here
   * almost always records interactive turns as wait timeouts (the original bug). This value marks
   * the point where "an interactive turn taking longer than this is not normal, but a real anomaly
   * signal." It is not left unlimited because a stalled run would leave its wait promise and
   * connection registration behind forever.
   */
  private static readonly CHAT_SEND_WAIT_TIMEOUT_MS = 10 * 60_000;

  /**
   * The wait bound must be slightly longer than the run bound, so the run can end on its own
   * and be recorded as finished rather than as a wait timeout. Without a run bound, the
   * one-shot wait default applies.
   */
  private resolveWaitTimeoutMs(runTimeoutMs: unknown): number {
    return typeof runTimeoutMs === "number"
      ? Math.max(runTimeoutMs + 250, 1_000)
      : AgentService.CHAT_SEND_WAIT_TIMEOUT_MS;
  }

  startAgentRequest(params: RuntimeRunParams): AgentServiceRunResult {
    const accepted = this.runAgent(params);
    this.logger.info("agent.service.run_accepted", {
      runId: accepted.runId,
      sessionKey: accepted.sessionKey,
    });
    const waitStartedAt = Date.now();
    const finalSnapshotPromise = this.waitForRun(accepted.runId, {
      timeoutMs: this.resolveWaitTimeoutMs(params.timeoutMs),
    }).then((snapshot) => {
      const status = snapshot.status;
      // A wait timeout and a missing run are **not terminal**. Emitting `run_finalized` here
      // would blur real termination and make observability false — the run may still be in progress.
      if (status === "wait_timeout" || status === "not_found") {
        this.logger.info("agent.service.wait_timeout", {
          runId: accepted.runId,
          sessionKey: accepted.sessionKey,
          status,
          waitedMs: Date.now() - waitStartedAt,
        });
        return snapshot;
      }
      this.logger.info("agent.service.run_finalized", {
        runId: accepted.runId,
        status,
        // Only a finished run carries `abortReason`; the two wait outcomes returned above.
        abortReason: "abortReason" in snapshot ? snapshot.abortReason : null,
      });
      return snapshot;
    });

    return {
      accepted,
      finalSnapshotPromise,
    };
  }

  waitForRun(runId: string, options: { timeoutMs?: number } = {}): Promise<WaitResultShape> {
    return this.runtime.wait(runId, options);
  }

  abortRun(runId: string, options: { reason?: string } = {}): RuntimeAbortResult {
    this.logger.warn("agent.service.abort_requested", { runId, reason: options.reason });
    return this.runtime.abort(runId, options);
  }

  getSession(sessionKey: string): SessionSnapshot | null {
    return this.runtime.getSession(
      normalizeStoreSessionKey(sessionKey),
    );
  }

  clearSessionTranscript(sessionKey: string): void {
    this.runtime.clearSessionTranscript(normalizeStoreSessionKey(sessionKey));
  }

  getChatHistory(
    sessionKey: string,
    options: { includeTools?: boolean; limit?: number; turns?: number } = {},
  ): ChatHistoryResult {
    const normalized = normalizeStoreSessionKey(sessionKey);
    const session = this.runtime.getSession(normalized);
    if (!session) {
      return {
        status: "not_found",
        sessionKey: normalized,
        messages: [],
        newerLines: 0,
      };
    }

    const includeTools = options.includeTools === true;
    const limit =
      typeof options.limit === "number" && Number.isFinite(options.limit)
        ? Math.max(1, Math.floor(options.limit))
        : undefined;
    let messages = this.runtime.getSessionTranscript(normalized);
    if (!includeTools) {
      messages = messages.filter((message) => message.role !== "tool");
    }
    if (options.turns !== undefined) {
      messages = [...keepRecentTurns(messages, options.turns)];
    }
    if (limit !== undefined) {
      messages = messages.slice(-limit);
    }

    return {
      status: "ok",
      sessionKey: normalized,
      messages,
      newerLines: this.runtime.getSessionNewerLines(normalized),
    };
  }

  appendAssistantMessage(sessionKey: string, text: string, meta?: AssistantMessageMeta): Promise<void> {
    const normalized = normalizeStoreSessionKey(sessionKey);
    return this.runtime.appendAssistantMessage(normalized, text, meta);
  }

  appendUserMessage(sessionKey: string, text: string): Promise<void> {
    const normalized = normalizeStoreSessionKey(sessionKey);
    return this.runtime.appendUserMessage(normalized, text);
  }

  /** A run in the conversation the seat shows is unfinished — from whichever seat started it. */
  hasActiveRun(sessionKey: string): boolean {
    const session = this.runtime.getSession(normalizeStoreSessionKey(sessionKey));
    return session !== null && this.runtime.runStore.hasActiveRunForConversation(session.sessionId);
  }

  /**
   * Aborts the run answering now in the conversation the seat shows — from any seat (`/stop`, ESC; the runs
   * queued behind it are left to run). With `startedHere` it aborts every run this seat started, the queued
   * ones too: after the seat's `/clear` or deletion none of them may answer on the cleared screen (T-006),
   * while a reply another seat is waiting for goes on.
   */
  abortSession(
    sessionKey: string,
    options: { reason?: string; startedHere?: boolean } = {},
  ): { aborted: boolean; runId: string | null } {
    const normalized = normalizeStoreSessionKey(sessionKey);
    const session = this.runtime.getSession(normalized);
    if (!session) return { aborted: false, runId: null };
    const conversationRun = this.runtime.runStore.getActiveRunIdForConversation(session.sessionId);
    const runIds = options.startedHere
      ? this.runtime.runStore.getActiveRunIdsForSession(normalized)
      : conversationRun !== null ? [conversationRun] : [];
    const first = runIds[0];
    if (first === undefined) return { aborted: false, runId: null };
    for (const runId of runIds) {
      this.logger.warn("agent.service.abort_session", { sessionKey: normalized, runId, reason: options.reason });
      this.runtime.abort(runId, { ...(options.reason !== undefined ? { reason: options.reason } : {}) });
    }
    return { aborted: true, runId: first };
  }

  listConversations(sessionKey: string): ClosedSessionSnapshot[] {
    return this.runtime.listConversations(normalizeStoreSessionKey(sessionKey));
  }

  async resumeConversation(sessionKey: string, sessionId: string): Promise<ResumeConversationResult> {
    return await this.runtime.resumeConversation(normalizeStoreSessionKey(sessionKey), sessionId);
  }
}

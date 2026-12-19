import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import type { SessionStore } from "../../../contracts/sessions/store.js";
import type { AgentServiceLike } from "../../../contracts/runtime.js";
import { parseSessionsListParams, parseSessionsPreviewParams, parseSessionKeyParams, parseSessionsPatchParams, parseSessionsResumeParams } from "../../../contracts/gateway/params.js";
import { RESUME_RESTORE_TURNS } from "../../../core/sessions/conversation-list.js";
import { normalizeStoreSessionKey, type StoreSessionKey } from "../../../core/routing/session-key.js";
import type { MethodContext, MethodHandler } from "../handler-types.js";
import { SESSION_SWITCHED_EVENT, type SessionSwitchedPayload } from "../../../contracts/gateway/session-switched.js";
import type { SessionsPreviewPayload } from "../../../contracts/gateway/payloads.js";
import { invalidRequest } from "./gateway-error.js";
import { toTranscriptLines } from "../transcript-lines.js";
import { errorMessage } from "../../../contracts/errors.js";


export function buildSessionMgmtHandlers(options: {
  sessionStore: SessionStore;
  agentService: AgentServiceLike;
  logger?: StructuredLogger;
  /**
   * Called when a session ends (`reset` or `delete`) to clear everything scoped to it — approvals (spec PM-08
   * "until the session ends"), bypass, the `/context` memo, the persistent shell (`app/agent/session-end.ts`).
   * Does nothing when not injected. It gets the canonical key: the wire key may be spelled differently, and
   * the state it clears is stored under the canonical one. Awaited before the reply, so the next request on
   * the key cannot meet the old shell. It must not reject — the session end owns its failures.
   */
  onSessionEnded?: (sessionKey: StoreSessionKey, reason: "reset" | "delete") => void | Promise<void>;
}): Record<string, MethodHandler> {
  const { sessionStore, agentService, logger } = options;

  // A seat that clears or goes away stops the run it started, so its late answer is not drawn on the cleared
  // screen (T-006). A run another seat started in the same conversation goes on — `/clear` is this seat's
  // alone. A failing abort must not block the reset the user asked for — it is logged, and the run itself
  // writes only into the conversation it was accepted for.
  const abortRunOf = (sessionKey: string, reason: string): void => {
    try {
      const aborted = agentService.abortSession(sessionKey, { reason, startedHere: true });
      if (aborted.aborted) logger?.info("gateway.sessions.run_aborted", { sessionKey, runId: aborted.runId, reason });
    } catch (error) {
      logger?.error("gateway.sessions.abort_failed", {
        sessionKey,
        reason,
        message: errorMessage(error),
      });
    }
  };

  // The session's other windows follow a conversation switch (T-234). Sent only after the switch succeeded,
  // and not to the window that asked: it already applies the switch from its own answer.
  const tellOtherWindows = (context: MethodContext | undefined, payload: SessionSwitchedPayload): void => {
    const connection = context?.connection;
    const delivered = connection?.gateway.pushToSession?.(payload.sessionKey, SESSION_SWITCHED_EVENT, payload, connection.connId);
    if (delivered) logger?.info("gateway.sessions.switch_shared", { sessionKey: payload.sessionKey, kind: payload.kind, windows: delivered });
  };

  return {
    "sessions.list": async (params: unknown) => {
      const parsed = parseSessionsListParams(params);
      if (!parsed.ok) throw invalidRequest(parsed.reason);
      const { filter } = parsed.value;
      const sessions = sessionStore.listSessions(filter);
      logger?.info("gateway.sessions.list", { count: sessions.length });
      return { sessions };
    },

    // Stored lines are copied into wire lines before they leave (T-1305), as `sessions.resume` does.
    "sessions.preview": async (params: unknown): Promise<SessionsPreviewPayload> => {
      const parsed = parseSessionsPreviewParams(params);
      if (!parsed.ok) throw invalidRequest(parsed.reason);
      const p = parsed.value;
      const result = agentService.getChatHistory(p.sessionKey, { limit: p.limit ?? 20 });
      logger?.info("gateway.sessions.preview", { sessionKey: p.sessionKey });
      return { messages: toTranscriptLines(result.messages) };
    },

    "sessions.reset": async (params: unknown, context?: MethodContext) => {
      const parsed = parseSessionKeyParams(params);
      if (!parsed.ok) throw invalidRequest(parsed.reason);
      const p = parsed.value;
      abortRunOf(p.sessionKey, "session-reset");
      // The seat gets a new conversation; memory is kept per conversation, so the new one starts empty and
      // the old one stays intact for any other seat that still shows it (defect 2026-09-28 F-5 cannot recur).
      await sessionStore.resetSession(p.sessionKey);
      await options.onSessionEnded?.(normalizeStoreSessionKey(p.sessionKey), "reset");
      logger?.info("gateway.sessions.reset", { sessionKey: p.sessionKey });
      tellOtherWindows(context, { sessionKey: normalizeStoreSessionKey(p.sessionKey), kind: "cleared" });
      return { ok: true };
    },

    "sessions.history": async (params: unknown) => {
      const parsed = parseSessionKeyParams(params);
      if (!parsed.ok) throw invalidRequest(parsed.reason);
      const p = parsed.value;
      const sessions = agentService.listConversations(p.sessionKey);
      logger?.info("gateway.sessions.history", { sessionKey: p.sessionKey, count: sessions.length });
      return { sessions };
    },

    /**
     * Moves the seat to a conversation it may list. Not a session end: grants and bypass stay with the seat,
     * and nothing is aborted. Refused while a run in the seat's current conversation is unfinished, and for
     * a seat that keeps its own conversation (a topic). The meaning lives in the runtime, shared with the
     * channels' `/resume`.
     */
    "sessions.resume": async (params: unknown, context?: MethodContext) => {
      const parsed = parseSessionsResumeParams(params);
      if (!parsed.ok) throw invalidRequest(parsed.reason);
      const p = parsed.value;
      const resumed = await agentService.resumeConversation(p.sessionKey, p.sessionId);
      if (!resumed.ok) {
        logger?.info("gateway.sessions.resume_refused", { sessionKey: p.sessionKey, reason: resumed.reason });
        return { ok: false, reason: resumed.reason };
      }
      const history = agentService.getChatHistory(p.sessionKey, { includeTools: true, turns: RESUME_RESTORE_TURNS });
      const messages = toTranscriptLines(history.messages);
      // Lines a newer build wrote are in neither these turns nor the model's record; the windows say so (T-1752).
      const newer = history.newerLines > 0 ? { newerLines: history.newerLines } : {};
      logger?.info("gateway.sessions.resume", { sessionKey: p.sessionKey, sessionId: p.sessionId });
      tellOtherWindows(context, { sessionKey: normalizeStoreSessionKey(p.sessionKey), kind: "resumed", messages, ...newer });
      return { ok: true, messages, ...newer };
    },

    "sessions.delete": async (params: unknown) => {
      const parsed = parseSessionKeyParams(params);
      if (!parsed.ok) throw invalidRequest(parsed.reason);
      const p = parsed.value;
      abortRunOf(p.sessionKey, "session-delete");
      await sessionStore.deleteSession(p.sessionKey);
      await options.onSessionEnded?.(normalizeStoreSessionKey(p.sessionKey), "delete");
      logger?.info("gateway.sessions.delete", { sessionKey: p.sessionKey });
      return { ok: true };
    },

    "sessions.patch": async (params: unknown) => {
      const parsed = parseSessionsPatchParams(params);
      if (!parsed.ok) throw invalidRequest(parsed.reason);
      const { sessionKey, patch } = parsed.value;
      const updated = sessionStore.patchSessionMeta(sessionKey, patch);
      // Returning success for a missing session makes the caller believe a change happened when nothing did.
      if (!updated) throw invalidRequest(`unknown sessionKey: ${sessionKey}`);
      logger?.info("gateway.sessions.patch", { sessionKey, keys: Object.keys(patch) });
      return updated;
    },

    "sessions.compact": async (params: unknown) => {
      const parsed = parseSessionKeyParams(params);
      if (!parsed.ok) throw invalidRequest(parsed.reason);
      const p = parsed.value;
      const result = await sessionStore.compactSession(p.sessionKey);
      logger?.info("gateway.sessions.compact", { sessionKey: p.sessionKey, ok: result.ok });
      return result;
    },
  };
}

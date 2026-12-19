/**
 * app/agent/session-end.ts
 *
 * What "a session ended" clears, in one list. A session ends four ways — the seat is reset (`/clear`), the
 * session is deleted, its project is deleted, or the schedule that owned it is removed — and each used to
 * carry its own copy of the cleanup, so state added later (the `/context` memo, the persistent shell on a
 * reset) was missed by some of them. The gateway assembly builds one `SessionEnd` and hands the same instance
 * to every path (`entrypoints/gateway/assembly/gateway-core.ts`); a new piece of session-scoped state is
 * added here once.
 *
 * Cleared per key: outside-path grants, bypass, the executor's state (see `forgetSession` in
 * `app/bootstrap/session-executor.ts` for what it keeps on a reset and when it drops the rest), the persistent
 * shell — so a new conversation does not inherit the old shell's working directory or environment — and the
 * project browser window of the seat. The window is keyed by the seat, not the conversation, and the site it shows
 * is allowed without a grant, so a window left open would let the next conversation on the seat keep reading a site
 * only the ended session was granted (spec PM-26, T-1514). Last, the provider sessions the conversation started outside
 * sponge's data folder — the claudecode CLI keeps each conversation as its own session record — are removed (T-1878).
 * The session file and the transcript are not here: each path owns those (a reset keeps the old
 * conversation for other seats, a deletion moves the folder).
 *
 * It never rejects. Every step runs even when an earlier one throws, and a failure is logged with the step
 * name: the end itself (the reset, the move) has already happened, so reporting it as failed would be untrue.
 */
import type { StoreSessionKey } from "../../core/routing/session-key.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import { errorMessage } from "../../contracts/errors.js";

export type SessionEndReason = "reset" | "delete" | "project-removed" | "job-removed";

export type SessionEnd = (key: StoreSessionKey, reason: SessionEndReason) => Promise<void>;

export type SessionEndPorts = {
  grants: { clearSession(key: StoreSessionKey): void };
  bypass: { clearSession(key: StoreSessionKey): void };
  /** Gets the reason: whether the key comes back decides what the executor may drop (see its `forgetSession`). */
  forgetExecutorSession(key: StoreSessionKey, reason: SessionEndReason): void;
  closeShell(key: StoreSessionKey): Promise<void>;
  /** Closes the seat's browser window and drops its record. Required: a missing step would leave the window open. */
  closeBrowserWindow(key: StoreSessionKey): Promise<void>;
  /**
   * Removes what a provider keeps for the session outside sponge's data folder (the claudecode CLI's session records).
   * Required: a missing step would leave the conversation on disk after it ended.
   */
  endProviderSessions(key: StoreSessionKey, reason: SessionEndReason): Promise<void>;
  logger?: StructuredLogger;
};

export function createSessionEnd(ports: SessionEndPorts): SessionEnd {
  const failed = (step: string, reason: SessionEndReason, error: unknown): void => {
    ports.logger?.warn("session.end.cleanup_failed", { step, reason, error: errorMessage(error) });
  };
  const step = (name: string, reason: SessionEndReason, action: () => void): void => {
    try {
      action();
    } catch (error) {
      failed(name, reason, error);
    }
  };
  return async (key, reason) => {
    step("grants", reason, () => ports.grants.clearSession(key));
    step("bypass", reason, () => ports.bypass.clearSession(key));
    step("executor", reason, () => ports.forgetExecutorSession(key, reason));
    try {
      await ports.closeShell(key);
    } catch (error) {
      failed("shell", reason, error);
    }
    try {
      await ports.closeBrowserWindow(key);
    } catch (error) {
      failed("browser", reason, error);
    }
    try {
      await ports.endProviderSessions(key, reason);
    } catch (error) {
      failed("provider-sessions", reason, error);
    }
  };
}

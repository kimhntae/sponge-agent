/**
 * entrypoints/gateway/crash-notice.ts
 *
 * The last-resort handlers of the Gateway process (WARN-R2). An always-on assistant makes many
 * fire-and-forget void calls, so one missing catch leads straight to a process crash (the Node
 * default). These handlers write a structured log entry and keep the process alive — availability
 * over exiting on each exception — and tell the owner in the display language.
 *
 * Telling is held back per kind (T-1552): a timer whose callback rejects on every tick would otherwise
 * bury the owner's conversation under the same notice. After a notice of one kind, further errors of that
 * kind within `CRASH_NOTICE_COOLDOWN_MS` are only counted; the first one after the window is told with that
 * count appended. The kind is the handler, not the error text — the notice carries no error text, so
 * splitting by it would send the same sentence again and grow an unbounded key set. The window starts when
 * a notice is sent, before delivery, so a failing send still closes it. There is no timer to flush a count
 * left at the end of a window: every error is still logged one by one, and the first notice already points
 * at the log. The state lives in this closure, one per process; a restart starts afresh.
 *
 * They are built here and attached by `index.ts` **after** assembly returns: before that there is
 * neither a channel to notify nor a settled language, so an error during startup is not announced.
 * Kept apart from `index.ts` so the choice of sentence and the notify call can be tested without
 * touching the process.
 */
import type { Locale } from "../../contracts/config/locale.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import { gatewayText } from "./gateway-text.js";
import { errorMessage } from "../../contracts/errors.js";

/**
 * How long one kind of crash notice stays quiet after it was sent. One hour matches the longest wait the
 * failure retry table (`core/system-jobs/backoff.ts`) and the model cooldown (`core/models/backoff.ts`) use.
 */
export const CRASH_NOTICE_COOLDOWN_MS = 60 * 60_000;

export interface CrashHandlers {
  readonly unhandledRejection: (reason: unknown) => void;
  readonly uncaughtException: (error: Error) => void;
}

type CrashKind = "unhandledRejection" | "uncaughtException";

export function createCrashHandlers(deps: {
  readonly logger: Pick<StructuredLogger, "error">;
  readonly notifyOwner: (text: string) => Promise<void>;
  readonly locale: Locale;
  /** Clock for the cooldown; the process clock when omitted. */
  readonly now?: () => number;
}): CrashHandlers {
  const { logger, notifyOwner } = deps;
  const now = deps.now ?? Date.now;
  const text = gatewayText(deps.locale);
  const windows = new Map<CrashKind, { lastSentAtMs: number; heldBack: number }>();

  const notify = (kind: CrashKind): void => {
    const at = now();
    const window = windows.get(kind);
    if (window && at - window.lastSentAtMs < CRASH_NOTICE_COOLDOWN_MS) {
      window.heldBack += 1;
      return;
    }
    const heldBack = window?.heldBack ?? 0;
    windows.set(kind, { lastSentAtMs: at, heldBack: 0 });
    const message = text[kind] + (heldBack > 0 ? text.crashRepeatedSuffix(heldBack) : "");
    void notifyOwner(message).catch((notifyErr: unknown) =>
      logger.error("process.notify_owner_failed", { error: errorMessage(notifyErr) }),
    );
  };
  return {
    unhandledRejection: (reason) => {
      logger.error("process.unhandledRejection", {
        reason: errorMessage(reason),
        ...(reason instanceof Error && reason.stack ? { stack: reason.stack } : {}),
      });
      notify("unhandledRejection");
    },
    uncaughtException: (error) => {
      logger.error("process.uncaughtException", { message: error.message, stack: error.stack });
      notify("uncaughtException");
    },
  };
}

/**
 * The gate for Gateway startup. It writes the pid file and starts the rest (Telegram, maintenance)
 * only after confirming that the port was claimed.
 *
 * If a Gateway that failed to claim its port were left running, its pid file would disagree with
 * the process that holds the port (it would overwrite another Gateway's file), and two processes
 * would poll with the same Telegram token. So failures are logged here and the process exits. They
 * are not passed on to the last-resort handler (`uncaughtException`, which logs and keeps running).
 *
 * The stderr line follows the configured language: `sponge chat` and `sponge gateway start` show it to the
 * user as the boot log tail. The structured `gateway.start_failed` entry stays in English — that is the
 * key for searching logs, so the boot log line need not be.
 */
import type { Locale } from "../../contracts/config/locale.js";
import { errorCode, errorMessage } from "../../contracts/errors.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import { gatewayText } from "./gateway-text.js";

export interface ListenGuardDeps {
  readonly port: number;
  /** Language of the stderr line. */
  readonly locale: Locale;
  /** Waits until binding completes. Rejects if it fails. */
  readonly whenListening: () => Promise<void>;
  /** Writes this process's pid to the pid file. Throws if it fails. */
  readonly writePidFile: () => void;
  readonly logger: Pick<StructuredLogger, "error">;
  readonly stderr: (text: string) => void;
  readonly exit: (code: number) => void;
}

/** The error's `code` for the log and the user line; a missing or empty code reads as `unknown`. */
function codeOrUnknown(error: unknown): string {
  return errorCode(error) || "unknown";
}

/**
 * A one-line cause that the user can read. It is written to the boot log (session mode)
 * or to `daemon.log` (always-on mode).
 */
export function describeListenFailure(locale: Locale, port: number, error: unknown): string {
  const text = gatewayText(locale);
  const code = codeOrUnknown(error);
  if (code === "EADDRINUSE") return text.portInUse(port, code);
  if (code === "EACCES") return text.portNoPermission(port, code);
  return text.portOpenFailed(port, code === "unknown" ? errorMessage(error) : code);
}

/**
 * @returns true if the port was claimed and the pid file was written. If false, `exit(1)` has already
 * been called, and the caller does not proceed further.
 */
export async function claimPortOrExit(deps: ListenGuardDeps): Promise<boolean> {
  try {
    await deps.whenListening();
  } catch (error) {
    deps.logger.error("gateway.start_failed", {
      stage: "listen",
      port: deps.port,
      code: codeOrUnknown(error),
      message: errorMessage(error),
    });
    deps.stderr(`[sponge] ${gatewayText(deps.locale).startFailed(describeListenFailure(deps.locale, deps.port, error))}\n`);
    deps.exit(1);
    return false;
  }
  try {
    deps.writePidFile();
  } catch (error) {
    // A Gateway without a pid file is not seen by anyone as belonging to this data directory, and
    // `gateway stop` cannot stop it.
    deps.logger.error("gateway.start_failed", {
      stage: "pid-file",
      port: deps.port,
      code: codeOrUnknown(error),
      message: errorMessage(error),
    });
    const text = gatewayText(deps.locale);
    deps.stderr(`[sponge] ${text.startFailed(text.pidFileWriteFailed(errorMessage(error)))}\n`);
    deps.exit(1);
    return false;
  }
  return true;
}

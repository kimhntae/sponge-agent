/**
 * platform/gateway/control.ts
 *
 * Stops the gateway process based on gateway.pid. Holds the core logic of `sponge gateway stop`.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { hasErrorCode } from "../../contracts/errors.js";
import { osCommandEnv } from "../config/os-command-env.js";
import { processSearchPath } from "../config/search-path.js";
import { resolveTrustedCommand } from "../process/resolve-command.js";
import { readGatewayPidFile, removeGatewayPidFile } from "./pid-file.js";

export type StopGatewayResult =
  | { ok: true; pid: number }
  | { ok: false; reason: "not-running" };

/** Checks whether a pid belongs to a live process (signal 0, which does not actually kill it). */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: process exists but is owned by another user — still alive.
    return hasErrorCode(error, "EPERM");
  }
}

/**
 * Tells whether a live pid is a Gateway. `unknown` means the command line could not be read (no `ps`).
 */
export type ProcessIdentity = "gateway" | "other" | "unknown";
export type IdentifyProcess = (pid: number) => ProcessIdentity;

/**
 * Entry-point path fragment that always appears in a Gateway command line. Shared by session
 * startup, `bin/sponge.js gateway run` (what a service definition calls), and `pnpm gateway`.
 */
const GATEWAY_COMMAND_MARKER = "entrypoints/gateway/index.";
const PS_TIMEOUT_MS = 2_000;
/**
 * The character set `ps` prints in, fixed here rather than taken from this process. Without a UTF-8 one macOS `ps`
 * escapes every non-ASCII byte (`M-mM^U…`), and a leftover Chrome whose profile path has such a letter is no longer
 * recognised. A Gateway started as a service has no language variable, and a user's `LC_ALL=C` escapes too (T-2335).
 */
const PS_LOCALE = "en_US.UTF-8";

/**
 * Reads the Linux /proc command line (argv separated by NUL). Zombies and kernel threads yield an
 * empty string, and the read still counts as successful.
 */
function readProcCmdline(pid: number): string | undefined {
  try {
    return fs.readFileSync(`/proc/${String(pid)}/cmdline`, "utf-8").split("\0").join(" ").trim();
  } catch {
    // /proc is missing or blocked, or the process exited in the meantime. Returns undefined (unreadable).
    return undefined;
  }
}

/** Told why a command line could not be read, for the caller's log. */
export type OnUnreadableCommand = (detail: string) => void;

/**
 * Command line read via `ps`. Returns undefined when `ps` is missing (Windows, minimal images)
 * or the process exited in the meantime.
 */
function readPsCommand(pid: number, onUnreadable?: OnUnreadableCommand): string | undefined {
  try {
    return execFileSync(resolveTrustedCommand("ps", processSearchPath()), ["-ww", "-p", String(pid), "-o", "command="], {
      cwd: "/",
      env: { ...osCommandEnv([]), LC_ALL: PS_LOCALE },
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: PS_TIMEOUT_MS,
    }).trim();
  } catch (error) {
    onUnreadable?.(error instanceof Error ? error.message : String(error));
    return undefined;
  }
}

/** Command line of a pid. Returns undefined when unreadable, which does not mean the process is gone. */
export function readProcessCommand(pid: number, onUnreadable?: OnUnreadableCommand): string | undefined {
  return (process.platform === "linux" ? readProcCmdline(pid) : undefined) ?? readPsCommand(pid, onUnreadable);
}

/** Checks whether a pid's command line contains the Gateway entry-point marker. */
export function identifyGatewayProcess(
  pid: number,
  readCommand: (pid: number) => string | undefined = readProcessCommand,
): ProcessIdentity {
  const command = readCommand(pid);
  if (command === undefined) return "unknown";
  return command.includes(GATEWAY_COMMAND_MARKER) ? "gateway" : "other";
}

/**
 * Whether the process that the pid file points to is a live **Gateway**.
 *
 * Being alive is not enough. If a Gateway dies without removing its pid file (forced kill, power loss),
 * the pid may be reused by another program. A command line that is not a Gateway means another process.
 * A command line that cannot be read (`unknown`) counts as a Gateway. That beats `gateway stop` never
 * working in environments without a way to check.
 */
function livesAsGateway(pid: number, identify: IdentifyProcess): boolean {
  return isProcessAlive(pid) && identify(pid) !== "other";
}

export type GatewayProcess = { running: true; pid: number } | { running: false };

/**
 * Checks whether the process that gateway.pid points to is a live Gateway. Deletes stale files that
 * point to a dead process or to a pid reused by another program.
 */
export function readGatewayProcess(pidPath: string, identify: IdentifyProcess = identifyGatewayProcess): GatewayProcess {
  const pid = readGatewayPidFile(pidPath);
  if (pid === undefined) return { running: false };
  if (!livesAsGateway(pid, identify)) {
    removeGatewayPidFile(pidPath);
    return { running: false };
  }
  return { running: true, pid };
}

/**
 * Reads gateway.pid and terminates that process with SIGTERM. When the pid file is missing, the
 * process is already dead, or it is **not a Gateway** (reused pid), no signal is sent. Only the
 * stale file is cleaned up, and { ok:false, reason:"not-running" } is returned.
 */
export function stopGateway(pidPath: string, identify: IdentifyProcess = identifyGatewayProcess): StopGatewayResult {
  const pid = readGatewayPidFile(pidPath);
  if (pid === undefined || !livesAsGateway(pid, identify)) {
    removeGatewayPidFile(pidPath);
    return { ok: false, reason: "not-running" };
  }
  process.kill(pid, "SIGTERM");
  removeGatewayPidFile(pidPath);
  return { ok: true, pid };
}

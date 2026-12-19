/**
 * platform/gateway/pid-file.ts
 *
 * gateway.pid file IO — tracks the detached gateway process.
 * Error contract: a missing or corrupt file yields undefined (treated as a normal state);
 * a read the OS refuses (`EPERM`, `EACCES`) throws `GatewayPidFileUnreadableError`; other IO errors
 * throw as they are.
 *
 * Why a refused read gets its own error (T-1949): a session's shell runs under the kernel seal, which
 * denies reads of the whole data folder, `run/` included, and blocks the Gateway port as well
 * (`core/security/sandbox-defaults.ts`). There, nothing can tell whether the Gateway is up. Treating the
 * refusal as "no file" would make `sponge gateway status` report a stopped Gateway from inside a live
 * conversation; the named error lets the `sponge gateway` subcommands and `sponge setup` say they cannot
 * tell, and why (T-1955).
 */
import fs from "node:fs";
import { errorCode } from "../../contracts/errors.js";
import { writeFileAtomic } from "../fs/atomic.js";
import { isNotFound, isReadRefused } from "../fs/errors.js";

/** The pid file exists (or may) but this process is not allowed to read it. */
export class GatewayPidFileUnreadableError extends Error {
  constructor(
    readonly pidPath: string,
    readonly code: string,
  ) {
    super(`gateway pid file is not readable (${code}): ${pidPath}`);
    this.name = "GatewayPidFileUnreadableError";
  }
}

export function writeGatewayPidFile(pidPath: string, pid: number): void {
  // Atomic, and it creates `run/` in the data folder, which does not exist yet on first startup. A torn
  // write would parse as a different pid (a truncated number is still a number).
  writeFileAtomic(pidPath, String(pid));
}

export function readGatewayPidFile(pidPath: string): number | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(pidPath, "utf-8");
  } catch (error) {
    if (isNotFound(error)) return undefined;
    const code = errorCode(error);
    if (code !== undefined && isReadRefused(error)) throw new GatewayPidFileUnreadableError(pidPath, code);
    throw error;
  }
  const pid = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(pid) && pid > 0 ? pid : undefined;
}

export function removeGatewayPidFile(pidPath: string): void {
  try {
    fs.unlinkSync(pidPath);
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
}

/**
 * Removes the file **only when it holds this pid**, so a file written by another Gateway is left alone.
 * If ownership cannot be confirmed (missing, corrupt, or IO error), it leaves the file and returns
 * false. Never throws.
 */
export function removeGatewayPidFileIfOwner(pidPath: string, pid: number): boolean {
  try {
    if (readGatewayPidFile(pidPath) !== pid) return false;
    fs.unlinkSync(pidPath);
    return true;
  } catch {
    // Called on the shutdown path: a cleanup failure must not block exit. The caller reads the return value.
    return false;
  }
}

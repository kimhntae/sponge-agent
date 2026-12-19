/**
 * The real IO that handles the Gateway process — detached startup, the boot log, and port/pid waits.
 * `sponge chat` and `sponge gateway start|restart` share this implementation. Decision logic does not
 * live here (`commands/gateway.ts` and `commands/chat.ts` receive these functions by injection in tests).
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GATEWAY_SERVICE_ENV } from "../../../core/daemon/service-definition.js";
import { GATEWAY_LAUNCHER_PID_ENV } from "../../../core/gateway/first-client-limit.js";
import { GATEWAY_POLL_INTERVAL_MS } from "../../../core/gateway/ensure-policy.js";
import { getDefaultGatewayBootLogPath } from "../../../platform/config/default-paths.js";
import { parseGatewayPort } from "../../../platform/config/gateway-port.js";
import { isProcessAlive } from "../../../platform/gateway/control.js";
import { errorMessage, hasErrorCode } from "../../../contracts/errors.js";

const requireFromHere = createRequire(import.meta.url);
const hereDir = path.dirname(fileURLToPath(import.meta.url));

export function resolveTsxCli(): string {
  return requireFromHere.resolve("tsx/cli");
}

export function gatewayEntryPath(): string {
  return path.resolve(hereDir, "../../gateway/index.ts");
}

/** The Gateway port by the same rule the Gateway itself uses (`parseGatewayPort`). */
export function gatewayPort(env: Readonly<Record<string, string | undefined>> = process.env): number {
  return parseGatewayPort(env["PORT"]).port;
}

/**
 * Env for a session-mode Gateway — passes the shell env through but **strips the service marker**.
 * Even if the marker is set in the shell, a Gateway started directly must not become always-on
 * (only a process started by the OS service is always-on).
 */
export function sessionGatewayEnv(
  env: Readonly<Record<string, string | undefined>>,
  workingDir: string,
  launcherPid?: number,
): Record<string, string | undefined> {
  const { [GATEWAY_SERVICE_ENV]: _service, ...rest } = env;
  // The launching process (T-2083): while it lives, the Gateway holds back its first-client verdict. A value inherited
  // from the shell (a Gateway's own shell child) is replaced, so it never names some earlier launcher.
  const launcher = launcherPid !== undefined ? { [GATEWAY_LAUNCHER_PID_ENV]: String(launcherPid) } : {};
  return { ...rest, SPONGE_WORKING_DIR: workingDir, ...launcher };
}

/** Why the boot log could not be written — the Gateway still starts without a log. */
export type BootLogState =
  | { readonly path: string }
  /**
   * `sealed`: the write failed with `EPERM` — the kernel seal of a conversation's shell, where no Gateway can start
   * either. `EACCES` is plain file permissions and stays an ordinary unavailable log.
   */
  | { readonly unavailable: string; readonly sealed?: true };

/**
 * Handle for the spawned session Gateway. What was spawned is the tsx wrapper — the pid of this
 * process is not the Gateway's pid.
 */
export interface SpawnedGateway {
  /** Whether the wrapper has exited — the wrapper also exits when the Gateway dies after starting. */
  hasExited(): boolean;
  /** Sends SIGTERM if still alive. Does nothing if the process has already exited. */
  kill(): void;
  readonly bootLog: BootLogState;
}

/** Real IO — tests swap this out. */
export interface SpawnGatewayIo {
  readonly spawn: typeof spawn;
  readonly fs: Pick<typeof fs, "mkdirSync" | "openSync" | "fchmodSync" | "closeSync">;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
  readonly execPath: string;
  /** This process's pid, handed to the Gateway as its launcher (T-2083). Unset: `process.pid`. */
  readonly pid?: number;
}

function realSpawnIo(): SpawnGatewayIo {
  return { spawn, fs, env: process.env, cwd: process.cwd(), execPath: process.execPath };
}

/**
 * Opens the boot log **fresh** (only this startup's output is kept). Mode 0600 — config error messages
 * may contain values. Symbolic links are not followed. If it cannot be opened, returns the reason —
 * a log failure must not fail the startup.
 */
function openBootLog(io: SpawnGatewayIo, bootLogPath: string): { fd: number } | Extract<BootLogState, { unavailable: string }> {
  try {
    io.fs.mkdirSync(path.dirname(bootLogPath), { recursive: true });
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW;
    const fd = io.fs.openSync(bootLogPath, flags, 0o600);
    // The mode passed to open does not apply to a file that already existed.
    io.fs.fchmodSync(fd, 0o600);
    return { fd };
  } catch (error) {
    return hasErrorCode(error, "EPERM") ? { unavailable: errorMessage(error), sealed: true } : { unavailable: errorMessage(error) };
  }
}

/**
 * Session-mode startup — detaches from the terminal and sends stdout and stderr to the boot log.
 * Failures before the logger exists (config parsing, imports) and port-conflict causes are recorded there.
 */
export function spawnDetachedGateway(
  bootLogPath: string = getDefaultGatewayBootLogPath(),
  io: SpawnGatewayIo = realSpawnIo(),
): SpawnedGateway {
  const log = openBootLog(io, bootLogPath);
  const out = "fd" in log ? log.fd : "ignore";
  let exited = false;
  let child: ReturnType<typeof spawn>;
  try {
    child = io.spawn(io.execPath, [resolveTsxCli(), gatewayEntryPath()], {
      stdio: ["ignore", out, out],
      detached: true,
      env: sessionGatewayEnv(io.env, io.cwd, io.pid ?? process.pid),
    });
  } finally {
    // The child inherited the fd — close the parent's copy.
    if ("fd" in log) io.fs.closeSync(log.fd);
  }
  child.on("exit", () => {
    exited = true;
  });
  // A spawn failure (executable not found) arrives as `error` — without a listener, this process crashes.
  child.on("error", () => {
    exited = true;
  });
  child.unref();
  return {
    hasExited: () => exited,
    kill: () => {
      if (!exited) child.kill("SIGTERM");
    },
    bootLog: "fd" in log ? { path: bootLogPath } : log,
  };
}

const BOOT_LOG_TAIL_BYTES = 64 * 1024;
const BOOT_LOG_LINE_MAX = 300;
// ANSI escapes (CSI, OSC) and other control characters — log content must not drive the terminal.
const ANSI_PATTERN = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;
const CONTROL_PATTERN = /[\u0000-\u0008\u000b-\u001f\u007f]/g;

/** Real IO — tests swap this out. */
export type BootLogReadFs = Pick<typeof fs, "openSync" | "fstatSync" | "readSync" | "closeSync">;

/**
 * The last lines of the boot log (non-empty lines, at most `maxLines`). Reads only the last 64KB of the file.
 * Returns an empty array if the file is missing or unreadable — a failure report must not fail over it.
 */
export function readBootLogTail(bootLogPath: string, maxLines = 5, fsIo: BootLogReadFs = fs): string[] {
  let fd: number;
  try {
    fd = fsIo.openSync(bootLogPath, "r");
  } catch {
    // Missing and permission-denied both mean there are no lines to show.
    return [];
  }
  try {
    const size = fsIo.fstatSync(fd).size;
    const length = Math.min(size, BOOT_LOG_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    const read = fsIo.readSync(fd, buffer, 0, length, size - length);
    return buffer
      .subarray(0, read)
      .toString("utf-8")
      .split("\n")
      .map((line) => line.replace(ANSI_PATTERN, "").replace(CONTROL_PATTERN, "").trim())
      .filter((line) => line !== "")
      .slice(-maxLines)
      .map((line) => (line.length > BOOT_LOG_LINE_MAX ? `${line.slice(0, BOOT_LOG_LINE_MAX)}…` : line));
  } catch {
    // Failed while reading — same as above.
    return [];
  } finally {
    fsIo.closeSync(fd);
  }
}

export function isPortOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.connect(port, "localhost");
    sock.on("connect", () => {
      sock.destroy();
      resolve(true);
    });
    sock.on("error", () => resolve(false));
  });
}

/** Clock for the wait loops; the same `now`/`sleep` shape as `ClockDeps` in gateway.ts. Tests inject one. */
export type PollClock = {
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
};

async function pollUntil(
  check: () => boolean | Promise<boolean>,
  timeoutMs: number,
  clock: PollClock = {},
): Promise<boolean> {
  const now = clock.now ?? Date.now;
  const sleep = clock.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const deadline = now() + timeoutMs;
  for (;;) {
    if (await check()) return true;
    if (now() >= deadline) return false;
    await sleep(GATEWAY_POLL_INTERVAL_MS);
  }
}

/** Waits until the port opens. Returns true if it opens within the limit. */
export function waitForPort(port: number, timeoutMs: number, clock?: PollClock): Promise<boolean> {
  return pollUntil(() => isPortOpen(port), timeoutMs, clock);
}

/** Waits until the process disappears. Returns true if it disappears within the limit. */
export function waitForProcessExit(pid: number, timeoutMs: number, clock?: PollClock): Promise<boolean> {
  return pollUntil(() => !isProcessAlive(pid), timeoutMs, clock);
}

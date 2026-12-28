/**
 * platform/sandbox/availability.ts
 *
 * Detects whether the environment can enforce OS kernel isolation. Profile generation and argv assembly are
 * pure functions in core; this module only looks at the machine.
 *
 * Detection failures are returned as a `SandboxAvailability` value, not thrown. When the value is
 * `unavailable`, callers must not expose bash, and the reason must reach the log. A naked catch would
 * swallow it, so there would be no way to tell why isolation did not apply.
 *
 * - macOS: `/usr/bin/sandbox-exec` (Seatbelt).
 * - Linux: bubblewrap **and** slirp4netns on the search path, a supported architecture (the seccomp filter
 *   for sessions without network exists only for x86_64 and aarch64), and one real bwrap run that creates
 *   the namespaces. Finding the binary is not enough: Ubuntu 23.10+ can block unprivileged user namespaces
 *   through AppArmor, and then every shell would die on its first command for no visible reason. Without
 *   slirp4netns an owner's shell could not keep the gateway port away while reaching the outside, so the
 *   backend is unavailable rather than silently offline (design D9). `mkfifo` and `socat` are looked up too but
 *   are optional: neither decides availability (`socat` only gates the claudecode provider's settings, T-176).
 * - Anything else (Windows): unavailable.
 */
import { accessSync, constants as fsConstants, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { SANDBOX_EXEC_PATH } from "../../core/security/sandbox-wrap.js";
import { isSeccompArchSupported } from "../../core/security/seccomp-unix.js";
import { BWRAP_DEV_ARGS } from "../../core/security/bwrap-plan.js";
import type { SandboxAvailability } from "../../contracts/security/sandbox.js";
import { errorMessage } from "../../contracts/errors.js";
import { osCommandEnv } from "../config/os-command-env.js";

/** Used when the caller passes no search path. */
const DEFAULT_SEARCH_DIRS = ["/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin"];

/** A stuck probe must not hold the gateway's startup. */
export const BWRAP_PROBE_TIMEOUT_MS = 5_000;

const INSTALL_HINT = "install bubblewrap and slirp4netns (e.g. `sudo apt install bubblewrap slirp4netns`)";
const USERNS_HINT =
  "unprivileged user namespaces look blocked — on Ubuntu 23.10+ allow them for bwrap " +
  "(e.g. `sudo sysctl kernel.apparmor_restrict_unprivileged_userns=0`, or an AppArmor profile for bwrap)";

export type ProbeResult = { readonly ok: true } | { readonly ok: false; readonly reason: string };

export type DetectSandboxOptions = {
  /** For test injection. Uses the real platform when unset. */
  readonly platform?: NodeJS.Platform;
  /** For test injection. Checks the real filesystem when unset. */
  readonly fileExists?: (filePath: string) => boolean;
  /** `process.arch` spelling. For test injection. */
  readonly arch?: string;
  /** The `PATH` value to search (injected by the entrypoint). Standard system folders when unset. */
  readonly searchPath?: string;
  /** Whether a file is an executable. For test injection. */
  readonly isExecutable?: (filePath: string) => boolean;
  /** Runs bwrap once to prove namespaces can be created. For test injection. */
  readonly probe?: (bwrapPath: string) => ProbeResult;
  /** Whether this process may open the tun device slirp4netns needs. For test injection. */
  readonly tunUsable?: () => boolean;
};

export function detectSandboxAvailability(options: DetectSandboxOptions = {}): SandboxAvailability {
  const platform = options.platform ?? process.platform;
  switch (platform) {
    case "darwin":
      return detectSeatbelt(options.fileExists ?? existsSync);
    case "linux":
      return detectBwrap(options);
    default:
      return {
        kind: "unavailable",
        reason: `no sandbox backend for platform "${platform}" (macOS Seatbelt and Linux bubblewrap are implemented)`,
      };
  }
}

function detectSeatbelt(fileExists: (filePath: string) => boolean): SandboxAvailability {
  try {
    if (!fileExists(SANDBOX_EXEC_PATH)) {
      return { kind: "unavailable", reason: `${SANDBOX_EXEC_PATH} not found` };
    }
  } catch (error) {
    return { kind: "unavailable", reason: `sandbox-exec probe failed: ${errorMessage(error)}` };
  }
  return { kind: "available", backend: "macos-seatbelt" };
}

function detectBwrap(options: DetectSandboxOptions): SandboxAvailability {
  const arch = options.arch ?? process.arch;
  if (!isSeccompArchSupported(arch)) {
    return { kind: "unavailable", reason: `linux sandbox: unsupported architecture "${arch}" (x64 and arm64 only)` };
  }
  const isExecutable = options.isExecutable ?? isExecutableFile;
  const dirs =
    options.searchPath === undefined
      ? DEFAULT_SEARCH_DIRS
      : options.searchPath.split(path.delimiter).filter((dir) => path.isAbsolute(dir));
  const find = (name: string): string | undefined => {
    for (const dir of dirs) {
      const candidate = path.join(dir, name);
      if (isExecutable(candidate)) return candidate;
    }
    return undefined;
  };
  const bwrap = find("bwrap");
  const slirp4netns = find("slirp4netns");
  const missing = [...(bwrap === undefined ? ["bwrap"] : []), ...(slirp4netns === undefined ? ["slirp4netns"] : [])];
  if (bwrap === undefined || slirp4netns === undefined) {
    return { kind: "unavailable", reason: `linux sandbox: ${missing.join(" and ")} not found — ${INSTALL_HINT}` };
  }
  if (!(options.tunUsable ?? tunUsable)()) {
    return {
      kind: "unavailable",
      reason: `linux sandbox: ${TUN_DEVICE} is not readable and writable by this user — slirp4netns needs it to give shells a network (it is mode 0666 on common distributions)`,
    };
  }
  const probe = (options.probe ?? probeBwrap)(bwrap);
  if (!probe.ok) {
    return { kind: "unavailable", reason: `linux sandbox: ${bwrap} could not create namespaces (${probe.reason}) — ${USERNS_HINT}` };
  }
  // Optional helpers: found here so no caller searches `PATH` itself, but neither decides availability.
  const mkfifo = find("mkfifo");
  const socat = find("socat");
  return {
    kind: "available",
    backend: "linux-bwrap",
    tools: { bwrap, slirp4netns, ...(mkfifo === undefined ? {} : { mkfifo }), ...(socat === undefined ? {} : { socat }) },
  };
}

const TUN_DEVICE = "/dev/net/tun";

function tunUsable(): boolean {
  try {
    accessSync(TUN_DEVICE, fsConstants.R_OK | fsConstants.W_OK);
    return true;
  } catch {
    // Missing or not permitted — either way slirp4netns could not create its tap device.
    return false;
  }
}

function isExecutableFile(filePath: string): boolean {
  try {
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    // Missing, not executable or unreadable folder — all mean "not here"; the caller tries the next folder.
    return false;
  }
}

/** The same namespace set a real shell gets, running `true` — which bwrap looks up on `PATH`. */
export function probeBwrap(bwrapPath: string): ProbeResult {
  const result = spawnSync(
    bwrapPath,
    [
      "--unshare-all",
      "--die-with-parent",
      "--cap-drop",
      "ALL",
      "--ro-bind",
      "/",
      "/",
      ...BWRAP_DEV_ARGS,
      "--proc",
      "/proc",
      "--",
      "true",
    ],
    {
      cwd: "/",
      env: osCommandEnv(["PATH"]),
      timeout: BWRAP_PROBE_TIMEOUT_MS,
      killSignal: "SIGKILL",
      stdio: ["ignore", "ignore", "pipe"],
      encoding: "utf8",
    },
  );
  if (result.error) return { ok: false, reason: result.error.message };
  if (result.signal) return { ok: false, reason: `killed by ${result.signal} (timeout ${BWRAP_PROBE_TIMEOUT_MS}ms)` };
  if (result.status !== 0) {
    const stderr = (result.stderr ?? "").trim().split("\n").slice(-1)[0] ?? "";
    return { ok: false, reason: stderr || `exit ${String(result.status)}` };
  }
  return { ok: true };
}

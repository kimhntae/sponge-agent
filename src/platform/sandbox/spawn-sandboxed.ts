/**
 * platform/sandbox/spawn-sandboxed.ts
 *
 * Starts a process inside the kernel boundary — the one place that knows how each backend is launched
 * (design D6). The persistent shell and the one-off run (`adapters/tools/bash/`) both come through here, so
 * the multi-step Linux start exists once.
 *
 * - **Seatbelt**: `sandbox-exec -p <profile> <argv>` (`core/security/sandbox-wrap.ts`), started at once. SBPL rules
 *   match missing paths, so nothing is prepared, and nothing is watched: the pinned folders (`denyUnlinkPaths` — the
 *   home and the temporary zone roots) are write roots themselves, so a shell cannot fill one of their paths after
 *   the host moves it. Until T-1608 a pinned folder directly under a write root (the project `skills/`, T-1187·T-1190)
 *   was created before the start and watched for replacement.
 * - **bubblewrap**: carries out `core/security/bwrap-plan.ts`:
 *   1. a private folder for the seccomp program;
 *   2. the plan's empty placeholders (personal layer, skills folder, own shared folder);
 *   3. the seccomp program, handed over as an inherited fd (`--seccomp`);
 *   4. with a network to wire: `--info-fd` gives the sandbox's PID, slirp4netns attaches to its network
 *      namespace with host loopback hidden, and only then `--block-fd` releases the command. The command never
 *      runs before its network exists. slirp4netns gets an exit fd, so it ends with this process even on a crash;
 *   5. inside the sandbox a tiny `/bin/sh` writes one byte on a "started" fd and then `exec`s the command —
 *      so `started` means the boundary is really up, not just that bwrap was forked.
 *   bwrap's own setup can fail for transient reasons (a mount source replaced between plan and mount, or
 *   `loopback: Failed RTM_NEWADDR` under many concurrent namespaces — both measured 2026-10-24). A start that
 *   dies before the "started" byte is retried from a fresh plan, at most `BWRAP_START_ATTEMPTS` times.
 *
 * - **Output pipes** (`outputKind: "pipe"`, bubblewrap): Node's `"pipe"` stdio is a socket pair, and Linux refuses to
 *   reopen a socket through `/proc/self/fd/N` — so `echo x > /dev/stderr` in the command fails with ENXIO. A one-off
 *   run therefore gets real pipes (`platform/process/kernel-pipe.ts`): a FIFO per stream (made with the detected `mkfifo`), the write end passed as the
 *   child's stdio and closed here right after, the read end handed out as `SandboxStarted.output`. Seatbelt is
 *   unchanged (measured only on Linux; T-1035).
 *
 * A plan the backend cannot express (bypass, a missing instruction file) comes back as `SandboxRefusedError`
 * **without starting anything** — never as an unwrapped process. Start failures come back as
 * `SandboxStartError`, logged once (`sandbox.spawn.failed`).
 */
import { spawn as nodeSpawn, type ChildProcess, type StdioOptions } from "node:child_process";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";
import {
  buildBwrapPlan,
  describeBwrapUnsupported,
  type BwrapPlan,
  type BwrapPlanResult,
  type BwrapUnsupported,
  type DirEntry,
  type PathKind,
} from "../../core/security/bwrap-plan.js";
import { wrapShellSpawn } from "../../core/security/sandbox-wrap.js";
import type { KernelSandbox, LinuxSandboxTools } from "../../contracts/security/sandbox.js";
import type { StructuredLogger } from "../observability/structured-logger.js";
import { realTimeTimer, type AwakeTimer } from "../clock/wake-signal.js";
import { errorCode, errorMessage, hasErrorCode } from "../../contracts/errors.js";
import { makeKernelPipe, type KernelPipe } from "../process/kernel-pipe.js";
import { endProcessTree } from "../process/process-tree.js";

/** How long one start (network wiring included) may take before it counts as failed. */
export const SANDBOX_READY_TIMEOUT_MS = 10_000;

/** Starts of one sandbox, the first included, before giving up on transient bwrap setup errors. */
export const BWRAP_START_ATTEMPTS = 3;

/** The backend cannot express this boundary — nothing was started. */
export class SandboxRefusedError extends Error {
  readonly detail: BwrapUnsupported;
  constructor(detail: BwrapUnsupported) {
    super(`sandbox refused: ${describeBwrapUnsupported(detail)}`);
    this.name = "SandboxRefusedError";
    this.detail = detail;
  }
}

/** Starting the sandbox failed — preparing paths, wiring the network, or bwrap itself. */
export class SandboxStartError extends Error {
  readonly stage: "prepare" | "network" | "start";
  constructor(stage: "prepare" | "network" | "start", message: string) {
    super(`sandbox start failed (${stage}): ${message}`);
    this.name = "SandboxStartError";
    this.stage = stage;
  }
}

/** Where the command's stdout and stderr are read from — `null` only for a child that has no such stream. */
export type SandboxOutput = { readonly stdout: Readable | null; readonly stderr: Readable | null };

export type SandboxStarted =
  | {
      readonly ok: true;
      readonly child: ChildProcess;
      /** The child's own streams, or kernel-pipe readers when the start asked for `outputKind: "pipe"`. */
      readonly output: SandboxOutput;
    }
  | { readonly ok: false; readonly error: SandboxRefusedError | SandboxStartError };

export type SandboxedProcess = {
  /** Settles once the command runs inside its boundary — or the start failed for good. Never rejects. */
  readonly started: Promise<SandboxStarted>;
  /**
   * True once the boundary no longer matches the host — bubblewrap: a path the plan watched (missing at start) now
   * exists, or a rebuilt folder's entries were added, removed or replaced (design D12); Seatbelt: never (see the
   * header). The boundary needs a restart.
   */
  readonly isStale: () => boolean;
  /** PIDs of helper processes still running for this sandbox (slirp4netns) — for leak checks. */
  readonly helperPids: () => number[];
  /**
   * Ends the command and everything it started, with SIGKILL. Called before `started` settles, it waits for that
   * first. Resolves once the signals are sent; never rejects. bubblewrap: killing bwrap is enough — the sandbox has
   * its own PID namespace, and the kernel ends the rest with it. Seatbelt has nothing like that, so it takes
   * `ownProcessGroup` to reach more than the command itself (`platform/process/process-tree.ts`, which also says
   * which processes stay out of reach).
   */
  readonly endAll: () => Promise<void>;
};

export type SpawnSandboxedResult =
  | { readonly ok: true; readonly process: SandboxedProcess }
  | { readonly ok: false; readonly error: SandboxRefusedError | SandboxStartError };

export type SpawnSandboxedOptions = {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  /** `pipe` for the persistent shell (commands go through stdin), `ignore` for a one-off command. */
  readonly stdin: "pipe" | "ignore";
  /**
   * What stdout and stderr are. `"socket"` (default) is what Node's `"pipe"` gives — a socket pair, which
   * `open(2)` refuses to reopen through `/dev/stderr`, `/dev/fd/N` (ENXIO), so `echo x > /dev/stderr` fails.
   * `"pipe"` hands the command real kernel pipes (a FIFO per stream), which reopen fine. Honored by bubblewrap
   * only: it is the Linux `/proc/self/fd` reopen that rejects sockets, and Seatbelt is left as it was. The
   * persistent shell keeps `"socket"` — its commands write to files, so it never meets this.
   */
  readonly outputKind?: "socket" | "pipe";
  /**
   * Starts the command as the leader of its own process group, so `endAll` can end its children too (T-2052).
   * Honored by Seatbelt only; bubblewrap does not need it. Only for a command that ends — the persistent shell
   * leaves it off and stays in this process's group. The price: when this process dies without a shutdown, whatever
   * ends its group (launchd, a closing terminal) no longer ends the command.
   */
  readonly ownProcessGroup?: boolean;
  readonly logger?: StructuredLogger;
  /** For test injection. */
  readonly spawnFn?: typeof nodeSpawn;
  /** `process.arch` spelling. For test injection. */
  readonly arch?: string;
  readonly readyTimeoutMs?: number;
  /**
   * What the start time limit counts (T-1639): awake time, since bringing the boundary up is machine work, not
   * someone waiting. Defaults to wall time. On Linux — the only bubblewrap host — the two agree anyway (its
   * timer clock stops during suspend), so this keeps the one rule rather than changing what Linux sees.
   */
  readonly timer?: AwakeTimer;
};

/**
 * Starts `argv` (`[program, ...args]`) inside `kernel`'s boundary. `kernel.spec` must already be normalized
 * (realpaths) — the callers add their own paths and normalize before calling.
 */
export function spawnSandboxed(
  kernel: KernelSandbox,
  argv: readonly [string, ...string[]],
  options: SpawnSandboxedOptions,
): SpawnSandboxedResult {
  const spawnFn = options.spawnFn ?? nodeSpawn;
  switch (kernel.backend) {
    case "macos-seatbelt": {
      const [program, ...args] = argv;
      const [bin, ...wrapped] = wrapShellSpawn(kernel, program, args);
      const child = spawnFn(bin as string, wrapped, {
        cwd: options.cwd,
        env: options.env,
        stdio: [options.stdin, "pipe", "pipe"],
        ...(options.ownProcessGroup ? { detached: true } : {}),
      });
      return {
        ok: true,
        process: {
          started: Promise.resolve({ ok: true, child, output: childOutput(child) }),
          isStale: () => false,
          helperPids: () => [],
          endAll: async () => {
            if (options.ownProcessGroup && child.pid !== undefined) {
              await endProcessTree({ pid: child.pid, ended: hasEnded(child) });
            } else {
              child.kill("SIGKILL");
            }
          },
        },
      };
    }
    case "linux-bwrap":
      return startBwrap(kernel.tools, kernel, argv, options, spawnFn);
    default: {
      const unreachable: never = kernel;
      throw new Error(`unknown sandbox backend ${String(unreachable)}`);
    }
  }
}

function hasEnded(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function childOutput(child: ChildProcess): SandboxOutput {
  return { stdout: child.stdout, stderr: child.stderr };
}

function listDir(dir: string): DirEntry[] {
  return readdirSync(dir).map((name): DirEntry => {
    const full = path.join(dir, name);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) return { name, kind: "symlink", target: readlinkSync(full) };
    if (st.isDirectory()) return { name, kind: "dir" };
    return { name, kind: st.isFile() ? "file" : "other" };
  });
}

/**
 * What a rebuilt folder looked like when its mounts were made: every entry name, and `dev:ino` of the entries that
 * were bound (a replaced one has lost its mount). Entries left out on purpose (`unbound`) count by name only.
 */
function snapshotDir(dir: string, unbound: ReadonlySet<string>): string {
  try {
    return readdirSync(dir)
      .sort()
      .map((name) => {
        const full = path.join(dir, name);
        if (unbound.has(full)) return name;
        const st = lstatSync(full);
        return `${name}\u0000${st.dev}:${st.ino}`;
      })
      .join("\u0001");
  } catch (error) {
    // The folder itself went away or became unreadable — that is a change too.
    return `error:${errorMessage(error)}`;
  }
}

function pathKind(target: string): PathKind {
  try {
    return statSync(target).isDirectory() ? "dir" : "file";
  } catch {
    // Missing, or unreadable to this process — either way there is nothing to mount.
    return "missing";
  }
}

/** One prepared start: a plan whose placeholders exist and whose private folder holds the seccomp program. */
type Prepared = { readonly plan: BwrapPlan; readonly auxDir: string; readonly seccompFd: number | null };

function prepare(
  kernel: KernelSandbox,
  options: SpawnSandboxedOptions,
): { ok: true; prepared: Prepared } | { ok: false; error: SandboxRefusedError | SandboxStartError } {
  let auxDir: string;
  try {
    auxDir = mkdtempSync(path.join(tmpdir(), "sponge-bwrap-"));
  } catch (error) {
    return { ok: false, error: new SandboxStartError("prepare", errorMessage(error)) };
  }
  let planned: BwrapPlanResult;
  try {
    planned = buildBwrapPlan(kernel.spec, { arch: options.arch ?? process.arch, pathKind, listDir, auxDir });
  } catch (error) {
    // Listing a folder to rebuild failed (it vanished, or is unreadable), or the spec pins a file bubblewrap cannot
    // pin (`unlinkDenyOnFiles`) — nothing was started.
    removeQuietly(auxDir, options.logger);
    return { ok: false, error: new SandboxStartError("prepare", errorMessage(error)) };
  }
  if (!planned.ok) {
    removeQuietly(auxDir, options.logger);
    return { ok: false, error: new SandboxRefusedError(planned.error) };
  }
  const plan = planned.plan;
  let seccompFd: number | null = null;
  try {
    for (const entry of plan.create) {
      if (entry.kind === "dir") {
        mkdirSync(entry.path, { recursive: true });
      } else {
        mkdirSync(path.dirname(entry.path), { recursive: true });
        createEmptyFile(entry.path);
      }
    }
    if (plan.seccomp !== null) {
      const seccompFile = path.join(auxDir, "seccomp.bpf");
      writeFileSync(seccompFile, plan.seccomp);
      seccompFd = openSync(seccompFile, "r");
    }
  } catch (error) {
    if (seccompFd !== null) closeSync(seccompFd);
    removeQuietly(auxDir, options.logger);
    return { ok: false, error: new SandboxStartError("prepare", errorMessage(error)) };
  }
  return { ok: true, prepared: { plan, auxDir, seccompFd } };
}

/** The live state of the current attempt, read by `isStale` and `helperPids`. */
type Current = { plan: BwrapPlan; snapshots: Array<{ dir: string; at: string }>; slirp: ChildProcess | null };

function startBwrap(
  tools: LinuxSandboxTools,
  kernel: KernelSandbox,
  argv: readonly [string, ...string[]],
  options: SpawnSandboxedOptions,
  spawnFn: typeof nodeSpawn,
): SpawnSandboxedResult {
  const log = options.logger;
  const first = prepare(kernel, options);
  if (!first.ok) {
    if (first.error instanceof SandboxRefusedError) {
      log?.warn("sandbox.spawn.refused", { backend: "linux-bwrap", reason: first.error.detail.reason });
    } else {
      log?.error("sandbox.spawn.failed", { backend: "linux-bwrap", stage: first.error.stage, message: first.error.message });
    }
    return { ok: false, error: first.error };
  }

  const snapshot = (plan: BwrapPlan): Array<{ dir: string; at: string }> => {
    const unbound = new Set(plan.unbound);
    // Taken after the placeholders exist and before the shell starts: from here on, any change is the host's.
    return plan.rebuilt.map((dir) => ({ dir, at: snapshotDir(dir, unbound) }));
  };
  const current: Current = { plan: first.prepared.plan, snapshots: snapshot(first.prepared.plan), slirp: null };
  const isStale = (): boolean => {
    const unbound = new Set(current.plan.unbound);
    return (
      current.plan.watchMissing.some((target) => existsSync(target)) ||
      current.snapshots.some(({ dir, at }) => snapshotDir(dir, unbound) !== at)
    );
  };
  const helperPids = (): number[] => (current.slirp?.pid === undefined ? [] : [current.slirp.pid]);

  const started = (async (): Promise<SandboxStarted> => {
    let prepared = first.prepared;
    for (let attempt = 1; ; attempt++) {
      const outcome = await attemptStart(tools, prepared, argv, options, spawnFn, current);
      if (outcome.ok) return { ok: true, child: outcome.child, output: outcome.output };
      if (!outcome.retryable || attempt >= BWRAP_START_ATTEMPTS) {
        log?.error("sandbox.spawn.failed", {
          backend: "linux-bwrap",
          stage: outcome.error.stage,
          message: outcome.error.message,
          attempts: attempt,
        });
        return { ok: false, error: outcome.error };
      }
      log?.warn("sandbox.spawn.retry", { backend: "linux-bwrap", attempt, message: outcome.error.message });
      const again = prepare(kernel, options);
      if (!again.ok) {
        if (again.error instanceof SandboxStartError) {
          log?.error("sandbox.spawn.failed", { backend: "linux-bwrap", stage: again.error.stage, message: again.error.message });
        } else {
          log?.warn("sandbox.spawn.refused", { backend: "linux-bwrap", reason: again.error.detail.reason });
        }
        return { ok: false, error: again.error };
      }
      prepared = again.prepared;
      current.plan = prepared.plan;
      current.snapshots = snapshot(prepared.plan);
    }
  })();

  const endAll = async (): Promise<void> => {
    const result = await started;
    if (result.ok) result.child.kill("SIGKILL");
  };
  return { ok: true, process: { started, isStale, helperPids, endAll } };
}

type Attempt =
  | { readonly ok: true; readonly child: ChildProcess; readonly output: SandboxOutput }
  | { readonly ok: false; readonly error: SandboxStartError; readonly retryable: boolean };

/** One kernel pipe for a command's stdout or stderr (`platform/process/kernel-pipe.ts`), as a start failure if it cannot be made. */
function makeOutputPipe(mkfifo: string | undefined, dir: string, name: string): KernelPipe {
  if (mkfifo === undefined) {
    throw new SandboxStartError("prepare", "mkfifo not found — a one-off run needs it for real stdout/stderr pipes (install coreutils)");
  }
  try {
    return makeKernelPipe(mkfifo, dir, name);
  } catch (error) {
    throw new SandboxStartError("prepare", errorMessage(error));
  }
}

/** Resolves once `stream` is closed — at once if it already is (or there is none), so the wait cannot hang on a finished stream. */
export function whenClosed(stream: Readable | null): Promise<void> {
  if (stream === null || stream.closed || stream.destroyed) return Promise.resolve();
  return new Promise((resolve) => stream.once("close", () => resolve()));
}

/**
 * One bwrap start. Resolves when the "started" byte arrives from inside the sandbox, or with the failure. A failed
 * attempt leaves nothing behind: bwrap, the sandboxed process and slirp4netns are killed, the private folder removed.
 */
function attemptStart(
  tools: LinuxSandboxTools,
  prepared: Prepared,
  argv: readonly [string, ...string[]],
  options: SpawnSandboxedOptions,
  spawnFn: typeof nodeSpawn,
  current: Current,
): Promise<Attempt> {
  const { plan, auxDir, seccompFd } = prepared;
  const log = options.logger;
  const wireNetwork = plan.network === "slirp4netns";

  let pipes: { readonly stdout: KernelPipe; readonly stderr: KernelPipe } | null = null;
  if (options.outputKind === "pipe") {
    let stdoutPipe: KernelPipe | null = null;
    try {
      stdoutPipe = makeOutputPipe(tools.mkfifo, auxDir, "stdout");
      pipes = { stdout: stdoutPipe, stderr: makeOutputPipe(tools.mkfifo, auxDir, "stderr") };
    } catch (error) {
      if (stdoutPipe !== null) {
        stdoutPipe.reader.destroy();
        closeSync(stdoutPipe.writeFd);
      }
      if (seccompFd !== null) closeSync(seccompFd);
      removeQuietly(auxDir, log);
      const failure = error instanceof SandboxStartError ? error : new SandboxStartError("prepare", errorMessage(error));
      return Promise.resolve({ ok: false, error: failure, retryable: false });
    }
  }
  const destroyReaders = (): void => {
    pipes?.stdout.reader.destroy();
    pipes?.stderr.reader.destroy();
  };
  const closeWriteEnds = (): void => {
    if (pipes === null) return;
    // The child holds its own copies now; ours would keep the readers from ever seeing EOF.
    closeSync(pipes.stdout.writeFd);
    closeSync(pipes.stderr.writeFd);
  };

  const stdio: StdioOptions = [options.stdin, pipes?.stdout.writeFd ?? "pipe", pipes?.stderr.writeFd ?? "pipe"];
  const fdArgs: string[] = [];
  if (wireNetwork) {
    stdio.push("pipe", "pipe"); // 3: info (bwrap → us), 4: block (us → bwrap)
    fdArgs.push("--info-fd", "3", "--block-fd", "4");
  }
  if (seccompFd !== null) {
    fdArgs.push("--seccomp", String(stdio.length));
    stdio.push(seccompFd);
  }
  const startedFd = stdio.length;
  stdio.push("pipe");
  // Inside the sandbox: report "started", close that fd so the command never inherits it, then become the command.
  const launcher = ["/bin/sh", "-c", `printf R >&${startedFd}; exec ${startedFd}>&-; exec "$@"`, "sh", ...argv];

  let child: ChildProcess;
  try {
    child = spawnFn(tools.bwrap, [...fdArgs, ...plan.args, "--chdir", options.cwd, "--", ...launcher], {
      cwd: options.cwd,
      env: options.env,
      stdio,
    });
  } catch (error) {
    if (seccompFd !== null) closeSync(seccompFd);
    closeWriteEnds();
    destroyReaders();
    removeQuietly(auxDir, log);
    return Promise.resolve({ ok: false, error: new SandboxStartError("start", errorMessage(error)), retryable: false });
  }
  if (seccompFd !== null) closeSync(seccompFd);
  closeWriteEnds();

  // bwrap's own setup errors go to stderr before the command starts — keep a short tail for the error text.
  const stderrStream: Readable | null = pipes?.stderr.reader ?? child.stderr;
  let stderrTail = "";
  const onStderr = (chunk: Buffer): void => {
    if (stderrTail.length < 4096) stderrTail += chunk.toString();
  };
  stderrStream?.on("data", onStderr);

  const stopSlirp = (): void => {
    const s = current.slirp;
    if (s === null) return;
    current.slirp = null;
    (s.stdio[4] as { end?: () => void } | null)?.end?.();
    if (s.exitCode === null && s.signalCode === null) s.kill("SIGTERM");
  };
  child.once("exit", () => {
    stopSlirp();
    removeQuietly(auxDir, log);
  });
  child.once("error", () => {
    stopSlirp();
    removeQuietly(auxDir, log);
  });

  return new Promise<Attempt>((resolve) => {
    let settled = false;
    let sandboxPid: number | null = null;
    const extraFds = (): Array<{ destroy?: () => void } | null> =>
      [3, 4, startedFd].map((fd) => (child.stdio[fd] as { destroy?: () => void } | null | undefined) ?? null);
    const releaseFds = (): void => {
      // Done with the start fds; left open they keep the child's `close` from firing.
      for (const fd of extraFds()) fd?.destroy?.();
    };
    const settle = (result: Attempt): void => {
      if (settled) return;
      settled = true;
      cancelReadyTimer();
      child.removeListener("close", onChildClose);
      if (result.ok) {
        stderrStream?.removeListener("data", onStderr);
        releaseFds();
      } else {
        destroyReaders();
        // bwrap reads EOF on the block fd as "go". So on failure the fds stay open until bwrap is gone: the
        // sandboxed process (if its PID is known) and bwrap are killed first, and the fds close only on exit —
        // by then the inner process has its death signal pending and never returns to run the command.
        if (sandboxPid !== null) killQuietly(sandboxPid);
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
          child.once("exit", releaseFds);
        } else {
          releaseFds();
        }
        stopSlirp();
      }
      resolve(result);
    };
    const timeoutMs = options.readyTimeoutMs ?? SANDBOX_READY_TIMEOUT_MS;
    const cancelReadyTimer = (options.timer ?? realTimeTimer).awakeTimeout(timeoutMs, () =>
      settle({
        ok: false,
        error: new SandboxStartError(wireNetwork ? "network" : "start", `not started after ${timeoutMs}ms`),
        retryable: false,
      }),
    );
    // `close`, not `exit`: only after stdio closes is bwrap's stderr fully read — `exit` can come first.
    const onChildExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      const detail = stderrTail.trim();
      settle({
        ok: false,
        error: new SandboxStartError("start", `bwrap exited (${signal ?? String(code)}) ${detail}`.trim()),
        // Only bwrap's own setup errors are worth a fresh plan; anything else would fail the same way again.
        retryable: detail.startsWith("bwrap:"),
      });
    };
    // Our own pipe readers are not part of the child's `close`: with them the error text is complete only once the
    // stderr reader has drained too.
    const onChildClose = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (pipes === null) {
        onChildExit(code, signal);
        return;
      }
      void whenClosed(pipes.stderr.reader).then(() => onChildExit(code, signal));
    };
    child.once("close", onChildClose);

    const startedStream = child.stdio[startedFd] as NodeJS.ReadableStream | null | undefined;
    if (!startedStream) {
      settle({ ok: false, error: new SandboxStartError("start", "bwrap fds were not created"), retryable: false });
      return;
    }
    startedStream.once("data", () =>
      settle({
        ok: true,
        child,
        output: pipes === null ? childOutput(child) : { stdout: pipes.stdout.reader, stderr: pipes.stderr.reader },
      }),
    );

    if (!wireNetwork) return;

    const info = child.stdio[3] as NodeJS.ReadableStream | null;
    const block = child.stdio[4] as NodeJS.WritableStream | null;
    if (info === null || block === null) {
      settle({ ok: false, error: new SandboxStartError("start", "bwrap fds were not created"), retryable: false });
      return;
    }
    let infoText = "";
    info.on("data", (chunk: Buffer) => {
      if (current.slirp !== null || settled) return;
      infoText += chunk.toString();
      const match = /"child-pid"\s*:\s*(\d+)/.exec(infoText);
      if (match === null) return;
      const pid = match[1] as string;
      sandboxPid = Number(pid);
      let helper: ChildProcess;
      try {
        helper = spawnFn(
          tools.slirp4netns,
          [
            "--configure",
            "--mtu=65520",
            "--disable-host-loopback",
            "--ready-fd=3",
            "--exit-fd=4",
            ...ownUserNamespaceArgs(pid),
            pid,
            "tap0",
          ],
          { stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"] },
        );
      } catch (error) {
        settle({ ok: false, error: new SandboxStartError("network", errorMessage(error)), retryable: false });
        return;
      }
      current.slirp = helper;
      let slirpStderr = "";
      helper.stderr?.on("data", (c: Buffer) => {
        if (slirpStderr.length < 4096) slirpStderr += c.toString();
      });
      helper.once("error", (error) =>
        settle({ ok: false, error: new SandboxStartError("network", errorMessage(error)), retryable: false }),
      );
      helper.once("exit", (code, signal) => {
        if (current.slirp === helper) current.slirp = null;
        settle({
          ok: false,
          error: new SandboxStartError("network", `slirp4netns exited (${signal ?? String(code)}) ${slirpStderr.trim()}`.trim()),
          retryable: false,
        });
      });
      const readyFd = helper.stdio[3] as NodeJS.ReadableStream | null;
      if (readyFd === null) {
        settle({ ok: false, error: new SandboxStartError("network", "slirp4netns ready fd missing"), retryable: false });
        return;
      }
      // Release the command: bwrap waits on the block fd until it can read a byte. `started` follows from inside.
      readyFd.once("data", () => block.write("1"));
    });
  });
}

/**
 * Unprivileged, bwrap gives the sandbox its own user namespace, and slirp4netns may enter the sandbox's network
 * namespace only from inside it — so it is pointed there (measured 2026-10-24 as uid 65534: without it
 * `setns(CLONE_NEWNET): Operation not permitted`). Run as root, bwrap creates no user namespace, and entering the
 * one slirp4netns is already in would fail, so nothing is passed.
 */
function ownUserNamespaceArgs(pid: string): string[] {
  try {
    const theirs = readlinkSync(`/proc/${pid}/ns/user`);
    const ours = readlinkSync("/proc/self/ns/user");
    return theirs === ours ? [] : [`--userns-path=/proc/${pid}/ns/user`];
  } catch {
    // The sandbox already exited — slirp4netns will fail on its own and say so.
    return [];
  }
}

/** An empty file, unless something created it meanwhile (then it is left as it is). */
function createEmptyFile(target: string): void {
  try {
    writeFileSync(target, "", { flag: "wx" });
  } catch (error) {
    if (!hasErrorCode(error, "EEXIST")) throw error;
  }
}

function removeQuietly(dir: string, log: StructuredLogger | undefined): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch (error) {
    log?.warn("sandbox.aux_cleanup_failed", { path: dir, error: errorMessage(error) });
  }
}

/** Returns the errno when the kill failed. Already gone (ESRCH) is the expected race; bwrap's own kill follows. */
function killQuietly(pid: number): string | null {
  try {
    process.kill(pid, "SIGKILL");
    return null;
  } catch (error) {
    return errorCode(error) ?? errorMessage(error);
  }
}

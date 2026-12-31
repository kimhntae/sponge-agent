import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import stripAnsi from "strip-ansi";
import { errorCode, errorMessage } from "../../../contracts/errors.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { realTimeTimer, type AwakeTimer } from "../../../platform/clock/wake-signal.js";
import type { KernelSandbox } from "../../../contracts/security/sandbox.js";
import { pipelessError } from "../../../platform/process/pipeless-child.js";
import { spawnSandboxed, type SandboxedProcess, type SandboxStarted } from "../../../platform/sandbox/spawn-sandboxed.js";
import { assertAllAxesConsumed } from "../../../core/security/sandbox-axes.js";
import { normalizeSandboxSpec } from "../../../platform/sandbox/normalize.js";
import { childProcessEnv, secretNamesToClear } from "../../../platform/config/env.js";
import { directGitScript } from "./direct-git.js";
import type { BashOutput } from "./types.js";
import { MAX_OUTPUT_BYTES, StopUnconfirmedError, truncateHeadTail } from "./shared.js";

/**
 * Starts a process inside a kernel boundary — the shape of `spawnSandboxed`. Injected so tests can run the
 * shell on a machine without a kernel; production always uses the real `spawnSandboxed`.
 */
export type SandboxSpawner = typeof spawnSandboxed;

export type PersistentShellOptions = {
  workingDir: string;
  /**
   * The clock for `lastActivityAt`. Defaults to `Date.now`. The manager passes its own clock so the
   * idle check compares two readings of the same clock.
   */
  nowMs?: () => number;
  /** Counts a command's time limit in awake time, not wall time (T-1278). Defaults to wall time. */
  awakeTimer?: AwakeTimer;
  /**
   * The shell's whole environment. Nothing from this process is layered underneath, so what is passed
   * is exactly what the shell sees. Without it the shell gets this process's env minus sponge's secrets
   * (`childProcessEnv`), so a path that forgot to pass one still keeps the keys out. GIT_EDITOR=true is
   * always injected.
   */
  env?: NodeJS.ProcessEnv;
  /**
   * Env var names to unset inside the shell right after its login profile runs, before any command.
   * The profile (`~/.bash_profile`, `~/.profile`) can export a key again that `env` already left out.
   * Without it, every sponge secret is cleared (`secretNamesToClear()`), the same fail-closed default as
   * `env`. An empty list clears nothing. Names that are not plain shell identifiers are ignored.
   */
  clearSecretsAfterStartup?: readonly string[];
  /**
   * The folder of the real `git`, put before `/usr/bin` in `PATH` after the login profile ran — the profile rebuilds
   * `PATH`, so passing it in `env` would not hold (`direct-git.ts`). Unset: `PATH` stays as the profile left it.
   */
  gitDir?: string;
  /**
   * Variables of `env` that must hold whatever the login profile does: set once more after it ran, so `$TMPDIR` is the
   * folder the bash gate judged with (T-2345). Unset: the profile has the last word.
   */
  exports?: Readonly<Record<string, string>>;
  /** Max bytes captured per stream before head…tail truncation. Default `MAX_OUTPUT_BYTES` (1MB). */
  maxOutputBytes?: number;
  logger?: StructuredLogger;
  /**
   * Kernel boundary. The shell always starts inside it (`platform/sandbox/spawn-sandboxed.ts` — Seatbelt or
   * bubblewrap), so the OS enforces paths for every command it runs. Required: a shell without a kernel
   * cannot be expressed. A boundary the backend cannot express starts **nothing**: every command fails with
   * that refusal.
   */
  kernel: KernelSandbox;
  /** How the shell is started inside `kernel`. Defaults to the real `spawnSandboxed`. */
  spawnSandboxed?: SandboxSpawner;
};

/** Time allowed for the startup step (profile already read, then unset), same as a command's default. */
const STARTUP_TIMEOUT_MS = 30_000;
/**
 * After everything the shell started was signalled, how long to wait to see it gone. The same second the one-shot run
 * gives its output to close. Bounded, because a child of another user (`sudo`) ignores the signal for good.
 */
const END_CONFIRM_MS = 1_000;
const SHELL_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * A single long-lived `/bin/bash -l` process. Commands run sequentially through
 * an internal queue; cwd / env / shell state persist across commands because the
 * same process handles them all. Output boundaries are detected via a per-command
 * UUID sentinel; stdout/stderr/exit-code/cwd are captured through temp files.
 *
 * It stays a login shell so the user's profile setup (PATH, nvm, pyenv, …) works. Because the profile
 * can export sponge's secrets again, the first queued step unsets them before any command runs; a key a
 * profile marks `readonly` cannot be unset and is reported (`bash.env.secret_survived`). A command that
 * sources the profile again brings its keys back — an accepted limit.
 *
 * **The end** (spec PM-34, T-2287): an abort, a command's time limit and `dispose` all go through `end`, which kills
 * everything the shell started — jobs an earlier command left in the background too — and waits to see it gone before
 * the result is given. Signalling the shell alone did not stop anything: bash waits for the running command and then
 * goes on to the next step. There is no grace period, and the shell never survives a stop, so the next command gets a
 * new one. A shell that ends by itself (`exit`, a kill from inside) starts the same close the moment its exit is seen
 * (T-2364), so what it left in the background does not run on until someone looks at the dead shell. A shell whose
 * stdout or stderr can no longer be read takes the same close (T-2417): it would die later of a `SIGPIPE` that says
 * nothing about the cause. A command that would have finished is refused too when only stderr broke — accepted.
 */
export class PersistentShell {
  /** Null when the kernel refused the boundary — then nothing was started (never an unwrapped shell). */
  private process: SandboxedProcess | null = null;
  /** Null until the shell runs. */
  private child: ChildProcessWithoutNullStreams | null = null;
  /** True until the sandboxed shell has started (or failed to) — a starting shell counts as alive. */
  private starting = false;
  /** True once a path the kernel plan watched appeared — the boundary must be rebuilt (bubblewrap only). */
  private readonly staleCheck: () => boolean;
  /** Last bytes the shell process itself wrote to stderr (e.g. bwrap's setup error), for exit errors. */
  private shellStderr = "";
  private readonly tmpDir: string;
  private readonly maxOutputBytes: number;
  private readonly logger: StructuredLogger | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private streamBuffer = "";
  private markerResolver: ((marker: string) => void) | null = null;
  private activeMarker: string | null = null;
  /**
   * Cause of a spawn failure itself (e.g. missing cwd, ENOENT; no file descriptors left, EMFILE). The `error` event
   * fires one tick **after** the spawn call, so commands received before it write to a dead child and the marker never
   * arrives. Fail pending commands with this error immediately.
   */
  private spawnError: Error | null = null;
  private failPending: ((err: Error) => void) | null = null;
  /** Ends the running command by ending the shell; its result comes once the end was seen. */
  private stopPending: ((reason: Error) => void) | null = null;
  private _alive = true;
  private _hasRun = false;
  /** Callers' commands without a result yet: the running one and those queued behind it. */
  private unfinished = 0;
  /** The one end of this shell, shared by everyone who asks for it. */
  private ending: Promise<boolean> | null = null;
  private disposing: Promise<void> | null = null;
  private readonly nowMs: () => number;
  private readonly awakeTimer: AwakeTimer;
  private _lastActivityAt: number;
  private _cwd: string;
  /**
   * Kernel boundary fingerprint at start; the manager respawns the shell when it changes (Phase B D-B7).
   * The kernel profile applies only at process start, so a changed boundary requires respawning the shell.
   */
  readonly kernelFingerprint: string;

  constructor(opts: PersistentShellOptions) {
    this.nowMs = opts.nowMs ?? (() => Date.now());
    this.awakeTimer = opts.awakeTimer ?? realTimeTimer;
    this._lastActivityAt = this.nowMs();
    this.maxOutputBytes = opts.maxOutputBytes ?? MAX_OUTPUT_BYTES;
    this.logger = opts.logger;
    this.tmpDir = mkdtempSync(path.join(tmpdir(), "sponge-shell-"));
    this._cwd = opts.workingDir;
    this.kernelFingerprint = kernelFingerprint(opts.kernel);

    // All command stdout, stderr, exit code, and cwd pass through this temp directory.
    // If writes are blocked, the shell stops working altogether, so add it to the boundary directly;
    // only the shell itself knows this path, so callers cannot pass it in.
    //
    // Normalization is required: macOS `tmpdir()` returns a `/var/folders/…` symlink,
    // but SBPL matches resolved paths, so this allow rule would never match without it;
    // the shell would die on its first command.
    const env = { ...(opts.env ?? childProcessEnv()), GIT_EDITOR: "true" };
    let started: Promise<SandboxStarted | null> = Promise.resolve(null);
    let staleCheck = (): boolean => false;
    const spawner = opts.spawnSandboxed ?? spawnSandboxed;
    const spawned = spawner(
      {
        ...opts.kernel,
        // The spread copies `denyWritePaths` (the personal-layer carve-out) as-is;
        // listing the axes again here would silently drop any new axis that gets added.
        spec: normalizeSandboxSpec({
          ...opts.kernel.spec,
          writePaths: [...opts.kernel.spec.writePaths, this.tmpDir],
        }),
      },
      ["/bin/bash", "-l"],
      // The start limit counts awake time, like each command's limit (T-1639).
      { cwd: opts.workingDir, env, stdin: "pipe", ownProcessGroup: true, timer: this.awakeTimer, ...(this.logger ? { logger: this.logger } : {}) },
    );
    if (spawned.ok) {
      this.process = spawned.process;
      started = spawned.process.started;
      staleCheck = spawned.process.isStale;
      this.starting = true;
    } else {
      this.spawnError = spawned.error;
      this._alive = false;
    }
    this.staleCheck = staleCheck;

    // The first queue step waits until the sandboxed shell runs (bubblewrap wires the network and checks in from
    // inside first); a failed start fails every queued command with that error.
    const names = (opts.clearSecretsAfterStartup ?? secretNamesToClear()).filter((n) => SHELL_IDENTIFIER.test(n));
    this.queue = started.then((result) => {
      this.starting = false;
      if (result !== null) {
        if (!result.ok) {
          this.spawnError = result.error;
          this._alive = false;
          return undefined;
        }
        // Boundary: Node types a spawned child's streams as nullable; stdin/stdout/stderr were all `pipe`.
        const child = result.child as ChildProcessWithoutNullStreams;
        this.listenForError(child, opts.workingDir);
        // At the file descriptor limit there is no shell and no stream to attach to. The queue waits for the reason
        // (the next tick), which `listenForError` has kept by then, so every command fails with it.
        const notStarted = pipelessError(child);
        if (notStarted !== null) return notStarted.then(() => undefined);
        // Attached even when it was disposed while starting (`end` waits for the start and kills it): the output has
        // to be read for the end to be seen.
        this.child = child;
        this.attach(child);
      }
      const kept = Object.entries(opts.exports ?? {});
      const corrected = names.length + kept.length > 0 ? this.correctEnv(names, kept) : Promise.resolve();
      const { gitDir } = opts;
      return gitDir === undefined ? corrected : corrected.then(() => this.putGitFirst(gitDir));
    });
  }

  /** The one place a failed spawn becomes `spawnError`, whatever the cause. */
  private listenForError(child: ChildProcessWithoutNullStreams, workingDir: string): void {
    child.on("error", (err) => {
      this._alive = false;
      // Node reports a missing cwd as `spawn /bin/bash ENOENT`, like a missing bash. Append the cwd,
      // keep errno.
      const code = errorCode(err);
      this.spawnError = Object.assign(new Error(`${err.message} (cwd: ${workingDir})`, { cause: err }), {
        ...(code ? { code } : {}),
      });
      this.logger?.error("bash.shell.error", { message: err.message });
      this.failPending?.(this.spawnError);
    });
  }

  private attach(child: ChildProcessWithoutNullStreams): void {
    // Swallow async stream errors (e.g. EPIPE when the shell has exited) so they
    // never surface as uncaught exceptions; liveness is tracked via exit/error.
    child.stdin.on("error", (err) => {
      this.logger?.info("bash.shell.stdin_error", { message: err.message });
    });
    child.stdout.on("data", (chunk: Buffer) => this.onStdout(chunk.toString()));
    // stderr of the shell process itself (per-command stderr goes to temp files). Only a short tail is kept,
    // so a shell that dies at start (a bwrap setup error) can say why.
    child.stderr.on("data", (chunk: Buffer) => {
      this.shellStderr = (this.shellStderr + chunk.toString()).slice(-2048);
    });
    for (const stream of ["stdout", "stderr"] as const) {
      child[stream].on("error", (err) => {
        this.logger?.warn("bash.shell.output_error", { stream, message: err.message });
        this.closeBecause(new Error(`shell ${stream} read failed: ${err.message}`, { cause: err }));
      });
    }
    child.on("exit", (code, signal) => {
      this._alive = false;
      this.logger?.info("bash.shell.exit", { code });
      const detail = this.shellStderr.trim();
      this.closeBecause(new Error(`shell exited (${signal ?? String(code)})${detail ? `: ${detail}` : ""}`));
    });
  }

  /**
   * Closes a shell that ended or broke without being asked to. A command waiting for its marker would otherwise wait
   * for its timeout. Like a stop, its result comes once the jobs the shell left behind were seen gone. After a stop of
   * ours nothing waits here and the close is shared.
   */
  private closeBecause(reason: Error): void {
    this.stopPending?.(reason);
    void this.dispose();
  }

  /**
   * Startup step, first in the queue: undo what the login profile did to the env. Unset `names` one by one (a
   * `readonly` one fails alone and does not stop the rest) and print the ones still set, then set `kept` once more.
   * One step for both, so they hold or fail together. Its output never reaches a command's result.
   */
  private correctEnv(names: readonly string[], kept: ReadonlyArray<readonly [string, string]>): Promise<void> {
    const list = names.join(" ");
    const script = [
      `for __sponge_n in ${list}; do unset "$__sponge_n" 2>/dev/null; done`,
      `for __sponge_n in ${list}; do if [ -n "\${!__sponge_n+x}" ]; then printf '%s\\n' "$__sponge_n"; fi; done`,
      `unset __sponge_n`,
      ...kept.map(([name, value]) => `export ${name}=${q(value)}`),
    ].join("\n");
    return this.runOne(script, STARTUP_TIMEOUT_MS, new AbortController().signal).then(
      (out) => {
        const survived = out.stdout.split("\n").filter((line) => names.includes(line));
        if (survived.length > 0) this.logger?.warn("bash.env.secret_survived", { names: survived });
      },
      (err: unknown) => {
        // A dead or never-started shell fails every later command too, which is where it surfaces.
        this.logger?.debug("bash.env.clear_failed", { error: errorMessage(err) });
      },
    );
  }

  /** Startup step after `correctEnv`: `git` reaches the real program. A failure leaves `PATH` as it was. */
  private putGitFirst(gitDir: string): Promise<void> {
    return this.runOne(directGitScript(gitDir), STARTUP_TIMEOUT_MS, new AbortController().signal).then(
      () => undefined,
      (err: unknown) => {
        // Like `correctEnv`: a dead shell surfaces with the next command.
        this.logger?.debug("bash.env.git_path_failed", { error: errorMessage(err) });
      },
    );
  }

  get alive(): boolean {
    if (!this._alive) return false;
    return this.child !== null || this.starting;
  }

  /** A caller's command started in this shell, so it may hold a cwd and variables that are lost when it ends. */
  get hasRun(): boolean {
    return this._hasRun;
  }

  /**
   * Alive with a caller's command running or queued: the manager must not close it as unused (T-2372). The startup
   * steps alone do not count, and neither does what a finished command left in the background.
   */
  get busy(): boolean {
    return this.alive && this.unfinished > 0;
  }

  /** The kernel boundary no longer matches the host (`SandboxedProcess.isStale`) — the manager rebuilds the shell. */
  get stale(): boolean {
    return this.staleCheck();
  }

  /** cwd when the last command finished, so a one-off run (Phase B 'once' approval) runs there too. */
  get cwd(): string {
    return this._cwd;
  }

  get lastActivityAt(): number {
    return this._lastActivityAt;
  }

  private onStdout(data: string): void {
    this.streamBuffer += data;
    if (!this.activeMarker || !this.markerResolver) return;
    const needle = `\n${this.activeMarker}\n`;
    if (this.streamBuffer.includes(needle)) {
      const resolve = this.markerResolver;
      const marker = this.activeMarker;
      this.markerResolver = null;
      this.activeMarker = null;
      this.streamBuffer = "";
      resolve(marker);
    }
  }

  /**
   * Run a command and wait for completion. Serialized through the internal queue.
   */
  async execute(command: string, timeoutMs: number, signal: AbortSignal): Promise<BashOutput> {
    this.unfinished += 1;
    const run = this.queue
      .then(() => {
        if (this.alive && !signal.aborted) this._hasRun = true;
        return this.runOne(command, timeoutMs, signal);
      })
      // Part of what the caller awaits, so the shell is no longer busy by the time the result is seen.
      .finally(() => {
        this.unfinished -= 1;
      });
    // Keep the queue chained regardless of this command's outcome.
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private runOne(command: string, timeoutMs: number, signal: AbortSignal): Promise<BashOutput> {
    if (this.spawnError) {
      return Promise.reject(this.spawnError);
    }
    if (!this.alive) {
      // A shell that died at start (e.g. a bwrap setup error) says why in its own stderr — keep that in the error.
      const detail = this.shellStderr.trim();
      return Promise.reject(new Error(`PersistentShell is not alive${detail ? `: ${detail}` : ""}`));
    }
    if (signal.aborted) {
      return Promise.reject(new DOMException("bash execution aborted", "AbortError"));
    }

    const marker = `__SPONGE_${randomUUID().replace(/-/g, "")}__`;
    const outPath = path.join(this.tmpDir, "out");
    const errPath = path.join(this.tmpDir, "err");
    const statusPath = path.join(this.tmpDir, "status");

    // Wrap so the user's command never sees the sentinel, and stdout/stderr are
    // redirected to temp files. exit-code and cwd are recorded into status file.
    const wrapped =
      `{ ${command}\n} > ${q(outPath)} 2> ${q(errPath)}\n` +
      `printf '%s %s\\n' ${q(marker)} "$?" > ${q(statusPath)}\n` +
      `pwd -L >> ${q(statusPath)}\n` +
      `printf '\\n%s\\n' ${q(marker)}\n`;

    return new Promise<BashOutput>((resolve, reject) => {
      // Settled also means "being stopped": from then on only the end of the shell decides the result, so neither a
      // late marker nor the exit we caused replaces the reason.
      let settled = false;
      const cleanup = () => {
        cancelTimer();
        signal.removeEventListener("abort", onAbort);
        this.markerResolver = null;
        this.activeMarker = null;
        this.failPending = null;
        this.stopPending = null;
      };

      const finish = () => {
        if (settled) return;
        settled = true;
        cleanup();
        this._lastActivityAt = this.nowMs();
        try {
          resolve(this.collect(outPath, errPath, statusPath, marker));
        } catch (err) {
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      };

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        this._lastActivityAt = this.nowMs();
        reject(err);
      };

      const stop = (reason: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        void this.end().then((confirmed) => {
          this._lastActivityAt = this.nowMs();
          reject(confirmed ? reason : new StopUnconfirmedError(reason));
        });
      };

      const onAbort = () => stop(new DOMException("bash execution aborted", "AbortError"));

      const cancelTimer = this.awakeTimer.awakeTimeout(timeoutMs, () =>
        stop(new Error(`bash command timed out after ${timeoutMs}ms`)),
      );

      this.activeMarker = marker;
      this.markerResolver = () => finish();
      this.failPending = fail;
      this.stopPending = stop;
      this.streamBuffer = "";
      signal.addEventListener("abort", onAbort, { once: true });

      const child = this.child;
      if (child === null || !child.stdin.writable) {
        fail(this.spawnError ?? new Error("PersistentShell: stdin is not writable"));
        return;
      }
      child.stdin.write(wrapped, (err) => {
        if (err) fail(this.spawnError ?? err);
      });
    });
  }

  private collect(outPath: string, errPath: string, statusPath: string, marker: string): BashOutput {
    // A status read failure propagates with its own error: the command result cannot be known without it.
    const status = readFileSync(statusPath, "utf8");
    const lines = status.split("\n");
    const first = lines[0] ?? "";
    const [statusMarker, codeStr] = first.split(" ");
    if (statusMarker !== marker) {
      throw new Error("PersistentShell: status marker mismatch");
    }
    const exitCode = Number.parseInt(codeStr ?? "1", 10);
    const cwd = (lines[1] ?? "").trim();
    if (cwd) this._cwd = cwd;

    const stdout = truncateHeadTail(stripAnsi(this.readOutput(outPath, "stdout")), this.maxOutputBytes);
    const stderr = truncateHeadTail(stripAnsi(this.readOutput(errPath, "stderr")), this.maxOutputBytes);

    return {
      stdout,
      stderr,
      exitCode: Number.isNaN(exitCode) ? 1 : exitCode,
      cwd: cwd || "",
    };
  }

  /**
   * Reads one captured output stream. The command already ran and its exit code is known, so a read
   * failure does not fail the result; it is logged and marked in place of the stream, because an empty
   * string would falsely say the command printed nothing.
   */
  private readOutput(p: string, stream: "stdout" | "stderr"): string {
    try {
      return readFileSync(p, "utf8");
    } catch (err: unknown) {
      const code = errorCode(err) ?? "UNKNOWN";
      this.logger?.warn("bash.shell.output_unreadable", { stream, code });
      return `[output unreadable: ${code}]`;
    }
  }

  /**
   * Ends the shell and everything it started, once; later callers get the same promise. True when all of it was seen
   * gone. The shell counts as dead from the call on. A shell that already exited is ended too: jobs it left in the
   * background are still in its group.
   */
  private end(): Promise<boolean> {
    this._alive = false;
    this.ending ??= (this.process?.endAllAndConfirm(END_CONFIRM_MS) ?? Promise.resolve(true)).then((confirmed) => {
      if (!confirmed) this.logger?.warn("bash.shell.left_running", { pid: this.child?.pid });
      return confirmed;
    });
    return this.ending;
  }

  /** Closes the shell. A second call waits for the same close. */
  dispose(): Promise<void> {
    this.disposing ??= this.close();
    return this.disposing;
  }

  private async close(): Promise<void> {
    // Every shell starts with the startup step in flight; a shell disposed right away must not keep its
    // timer (and the process) waiting for a marker that will never come.
    this.stopPending?.(new Error("PersistentShell disposed"));
    await this.end();
    this.removeTmpDir();
  }

  private removeTmpDir(): void {
    try {
      rmSync(this.tmpDir, { recursive: true, force: true });
    } catch (err) {
      // Leftover temp dirs accumulate, so they must be visible.
      this.logger?.warn("shell.tmpdir_cleanup_failed", { path: this.tmpDir, error: errorMessage(err) });
    }
  }
}

/** Quote a path/string for safe single-token use inside the bash wrapper. */
function q(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * Kernel boundary fingerprint: each axis is sorted, then the axes are joined, so the same boundary
 * given in a different order does not respawn the shell.
 * The shell's own temp dir (added to the write list by the constructor) is left out: it differs per
 * shell, so the fingerprint would never match.
 */
export function kernelFingerprint(kernel: KernelSandbox): string {
  const {
    writePaths,
    denyWritePaths,
    denyReadPaths,
    allowReadPaths,
    denyOutboundPorts,
    denyOutboundNetwork,
    denyUnlinkPaths,
    denyUnlinkRoots,
    broadWrite,
    narrowRead,
    ...rest
  } = kernel.spec;
  assertAllAxesConsumed(rest);
  const axis = (values: readonly string[]): string => [...values].sort().join("\u0000");
  const broadWriteFingerprint = broadWrite
    ? [
        axis(broadWrite.denyWrite),
        axis(broadWrite.denyWriteSegments.map((s) => `${s.kind}:${s.segment}`)),
      ].join("\u0002")
    : "null";
  return [
    kernel.backend,
    axis(writePaths),
    axis(denyWritePaths),
    axis(denyReadPaths),
    axis(allowReadPaths),
    // A list since T-046: an empty list prints `null` and one port prints the number, as the single-port field did,
    // so a shell started before this change is not respawned for it.
    denyOutboundPorts.length === 0 ? "null" : denyOutboundPorts.join(","),
    String(denyOutboundNetwork),
    broadWriteFingerprint,
    // Appended only when set, so a boundary without zone roots keeps the fingerprint it had before this axis.
    ...(denyUnlinkPaths.length > 0 ? [axis(denyUnlinkPaths)] : []),
    // Same rule for narrowed reads: absent when off, so an owner boundary keeps its fingerprint.
    ...(narrowRead !== null ? [`narrow:${axis(narrowRead.denyRoots)}\u0002${axis(narrowRead.allowRoots)}`] : []),
    // Tagged, so it cannot be read as the untagged zone-root entry above.
    ...(denyUnlinkRoots.length > 0 ? [`critical:${axis(denyUnlinkRoots)}`] : []),
  ].join("\u0001");
}

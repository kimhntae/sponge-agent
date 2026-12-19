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
import { spawnSandboxed, type SandboxStarted } from "../../../platform/sandbox/spawn-sandboxed.js";
import { assertAllAxesConsumed } from "../../../core/security/sandbox-axes.js";
import { normalizeSandboxSpec } from "../../../platform/sandbox/normalize.js";
import { childProcessEnv, secretNamesToClear } from "../../../platform/config/env.js";
import type { BashOutput } from "./types.js";
import { MAX_OUTPUT_BYTES, truncateHeadTail } from "./shared.js";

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
 */
export class PersistentShell {
  /** Null when the kernel refused the boundary — then nothing was started (never an unwrapped shell). */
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
   * Cause of a spawn failure itself (e.g. missing cwd, ENOENT). The `error` event fires one tick **after**
   * the spawn call, so commands received before it write to a dead child and the marker never arrives.
   * Fail pending commands with this error immediately.
   */
  private spawnError: Error | null = null;
  private failPending: ((err: Error) => void) | null = null;
  private _alive = true;
  private _disposed = false;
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
      { cwd: opts.workingDir, env, stdin: "pipe", timer: this.awakeTimer, ...(this.logger ? { logger: this.logger } : {}) },
    );
    if (spawned.ok) {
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
        if (this._disposed) {
          // Disposed while it was starting — the shell must not outlive its owner.
          child.kill("SIGKILL");
          return undefined;
        }
        this.child = child;
        this.attach(child, opts.workingDir);
      }
      return names.length > 0 ? this.clearSecrets(names) : undefined;
    });
  }

  private attach(child: ChildProcessWithoutNullStreams, workingDir: string): void {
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
    child.on("exit", (code, signal) => {
      this._alive = false;
      this.logger?.info("bash.shell.exit", { code });
      // A command waiting for its marker would otherwise wait for its timeout.
      const detail = this.shellStderr.trim();
      this.failPending?.(new Error(`shell exited (${signal ?? String(code)})${detail ? `: ${detail}` : ""}`));
    });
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

  /**
   * Startup step, first in the queue: unset `names` one by one (a `readonly` one fails alone and does not
   * stop the rest), then print the ones still set. Its output never reaches a command's result.
   */
  private clearSecrets(names: readonly string[]): Promise<void> {
    const list = names.join(" ");
    const script =
      `for __sponge_n in ${list}; do unset "$__sponge_n" 2>/dev/null; done\n` +
      `for __sponge_n in ${list}; do if [ -n "\${!__sponge_n+x}" ]; then printf '%s\\n' "$__sponge_n"; fi; done\n` +
      `unset __sponge_n`;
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

  get alive(): boolean {
    if (!this._alive) return false;
    if (this.child === null) return this.starting;
    return !this.child.killed;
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
    const run = this.queue.then(() => this.runOne(command, timeoutMs, signal));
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
      let settled = false;
      const cleanup = () => {
        cancelTimer();
        signal.removeEventListener("abort", onAbort);
        this.markerResolver = null;
        this.activeMarker = null;
        this.failPending = null;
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

      const onAbort = () => {
        // Interrupt the running command; if the shell can't recover, mark dead.
        this.sendInterrupt();
        this._alive = this.alive; // re-evaluate
        fail(new DOMException("bash execution aborted", "AbortError"));
      };

      const cancelTimer = this.awakeTimer.awakeTimeout(timeoutMs, () => {
        this.sendInterrupt();
        this._alive = false; // shell state may be polluted; force recreation
        fail(new Error(`bash command timed out after ${timeoutMs}ms`));
      });

      this.activeMarker = marker;
      this.markerResolver = () => finish();
      this.failPending = fail;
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

  private sendInterrupt(): void {
    try {
      this.child?.kill("SIGINT");
    } catch (err) {
      // Interrupt sent to an already-dead shell. This can happen normally, so log at debug.
      this.logger?.debug("shell.interrupt_failed", { error: errorMessage(err) });
    }
  }

  async dispose(): Promise<void> {
    if (this._disposed) return;
    this._disposed = true;
    this._alive = false;
    // Every shell starts with the startup step in flight; a shell disposed right away must not keep its
    // timer (and the process) waiting for a marker that will never come.
    this.failPending?.(new Error("PersistentShell disposed"));
    // A shell whose spawn failed has no process and emits no `exit`; skip the wait and only remove the
    // temp dir.
    const child = this.child;
    if (this.spawnError || child === null || child.exitCode !== null || child.signalCode !== null) {
      this.removeTmpDir();
      return;
    }
    if (child.stdin.writable) {
      try {
        child.stdin.write("exit\n");
      } catch (err) {
        // stdin already closed; this is normal.
        this.logger?.debug("shell.dispose_exit_failed", { error: errorMessage(err) });
      }
    }
    const killTree = (sig: NodeJS.Signals) => {
      try {
        child.kill(sig);
      } catch (err) {
        this.logger?.debug("shell.dispose_kill_failed", { signal: sig, error: errorMessage(err) });
      }
    };
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        killTree("SIGTERM");
        setTimeout(() => killTree("SIGKILL"), 500);
        resolve();
      }, 200);
      child.once("exit", () => {
        clearTimeout(t);
        resolve();
      });
    });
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

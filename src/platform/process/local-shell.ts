/**
 * platform/process/local-shell.ts
 *
 * Runs one command the user typed in their own shell, outside any sandbox (the CLI's `!command`), and collects
 * its output for one message. stdout and stderr are read here and handed to `onOutput` as they arrive (T-1067).
 * stdin is closed (`ignore`): the terminal belongs to the CLI alone, so `cat` or `read` ends at once instead of
 * fighting it for keys. There is no time limit; the user stops a command through `signal`, which ends the
 * command's whole process group (it is its own group leader), so children of the shell die with it.
 *
 * On Linux stdout and stderr are kernel pipes (`kernel-pipe.ts`), so `echo x > /dev/stderr` works as in a terminal
 * instead of failing with ENXIO on Node's socket pair (T-1047, measured 2026-11-08). Elsewhere they stay Node's
 * `"pipe"`: on macOS `/dev/fd/N` reopens a socket fine whatever the stdio kind (measured for T-1048 — its failure
 * there was the Seatbelt profile, not the socket). When the pipes cannot be made (no `mkfifo`,
 * a failed `mkfifo`), the command still runs on the sockets and `cli.shell.pipe_fallback` is logged — refusing the
 * user's own command would be worse than the one ENXIO case.
 *
 * The result arrives once the command has exited and both streams have closed — a background job that keeps
 * the streams open is waited for, as before. A command that cannot be started (missing `cwd`) is a `failed`
 * result, never a throw.
 */
import { spawn as nodeSpawn, type ChildProcess, type StdioOptions } from "node:child_process";
import { closeSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";
import { errorMessage } from "../../contracts/errors.js";
import type { StructuredLogger } from "../observability/structured-logger.js";
import { makeKernelPipe, type KernelPipe } from "./kernel-pipe.js";
import { pipelessError } from "./pipeless-child.js";

export type LocalShellResult =
  | {
      readonly kind: "exited";
      readonly stdout: string;
      readonly stderr: string;
      /** `null` when the command ended by a signal. */
      readonly code: number | null;
    }
  /** Stopped through `signal`; what was printed before it ended. */
  | { readonly kind: "aborted"; readonly stdout: string; readonly stderr: string }
  | { readonly kind: "failed"; readonly message: string };

export type RunLocalShellOptions = {
  readonly cwd: string;
  /** `process.platform` spelling — kernel pipes are used on `"linux"` only. */
  readonly platform: NodeJS.Platform;
  /** The `mkfifo` program; default `"mkfifo"` from `PATH`, the same `PATH` the command itself is resolved with. */
  readonly mkfifo?: string;
  /** Where the FIFOs are briefly named before they are removed. Default: the OS temp folder. */
  readonly tmpRoot?: string;
  readonly logger?: StructuredLogger;
  /** Each piece of stdout or stderr text, in arrival order. */
  readonly onOutput?: (chunk: string) => void;
  /** Aborting ends the command's process group: SIGTERM, then SIGKILL after `killGraceMs`. */
  readonly signal?: AbortSignal;
  /** Wait between SIGTERM and SIGKILL. Default 2000. */
  readonly killGraceMs?: number;
  /** For test injection. */
  readonly spawnFn?: typeof nodeSpawn;
};

type Pipes = { readonly stdout: KernelPipe; readonly stderr: KernelPipe };

export function runLocalShell(command: string, options: RunLocalShellOptions): Promise<LocalShellResult> {
  const pipes = options.platform === "linux" ? makePipes(options) : null;
  const closeWriteEnds = (): void => {
    if (pipes === null) return;
    // The child holds its own copies now; ours would keep the readers from ever seeing EOF.
    closeSync(pipes.stdout.writeFd);
    closeSync(pipes.stderr.writeFd);
  };
  const stdio: StdioOptions = ["ignore", pipes?.stdout.writeFd ?? "pipe", pipes?.stderr.writeFd ?? "pipe"];

  let child: ChildProcess;
  try {
    child = (options.spawnFn ?? nodeSpawn)(command, [], { cwd: options.cwd, shell: true, stdio, detached: options.platform !== "win32" });
  } catch (error) {
    closeWriteEnds();
    pipes?.stdout.reader.destroy();
    pipes?.stderr.reader.destroy();
    return Promise.resolve({ kind: "failed", message: errorMessage(error) });
  }
  closeWriteEnds();
  const notStarted = pipelessError(child);
  if (notStarted !== null) {
    pipes?.stdout.reader.destroy();
    pipes?.stderr.reader.destroy();
    return notStarted.then((error) => ({ kind: "failed", message: errorMessage(error) }));
  }

  const out = pipes?.stdout.reader ?? child.stdout;
  const err = pipes?.stderr.reader ?? child.stderr;
  return new Promise<LocalShellResult>((resolve) => {
    let settled = false;
    const settle = (result: LocalShellResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const stdout = collect(out, options.onOutput);
    const stderr = collect(err, options.onOutput);
    let aborted = false;
    const stop = (): void => {
      aborted = true;
      endProcessGroup(child, options);
    };
    if (options.signal?.aborted) stop();
    else options.signal?.addEventListener("abort", stop, { once: true });
    const exited = new Promise<number | null>((done) => child.once("exit", (code) => done(code)));
    child.once("error", (error) => {
      // Not started (a missing `cwd`, no shell): no `exit` will come.
      out?.destroy();
      err?.destroy();
      settle({ kind: "failed", message: errorMessage(error) });
    });
    void Promise.all([exited, stdout, stderr]).then(([code, outText, errText]) => {
      options.signal?.removeEventListener("abort", stop);
      settle(aborted ? { kind: "aborted", stdout: outText, stderr: errText } : { kind: "exited", stdout: outText, stderr: errText, code });
    });
  });
}

/** Both pipes, or `null` (logged) when either cannot be made — then the command runs on Node's sockets. */
function makePipes(options: RunLocalShellOptions): Pipes | null {
  let dir: string | null = null;
  let stdoutPipe: KernelPipe | null = null;
  try {
    dir = mkdtempSync(path.join(options.tmpRoot ?? tmpdir(), "sponge-shell-"));
    const mkfifo = options.mkfifo ?? "mkfifo";
    stdoutPipe = makeKernelPipe(mkfifo, dir, "stdout");
    return { stdout: stdoutPipe, stderr: makeKernelPipe(mkfifo, dir, "stderr") };
  } catch (error) {
    if (stdoutPipe !== null) {
      stdoutPipe.reader.destroy();
      closeSync(stdoutPipe.writeFd);
    }
    options.logger?.warn("cli.shell.pipe_fallback", { error: errorMessage(error) });
    return null;
  } finally {
    // The FIFO names are already removed; the folder only held them.
    if (dir !== null) rmSync(dir, { recursive: true, force: true });
  }
}

/** All text of `stream` once it has closed. Subscribed before any data can flow, so no `close` is missed. */
function collect(stream: Readable | null, onOutput?: (chunk: string) => void): Promise<string> {
  if (stream === null) return Promise.resolve("");
  stream.setEncoding("utf8");
  let text = "";
  stream.on("data", (chunk: string) => {
    text += chunk;
    onOutput?.(chunk);
  });
  return new Promise((resolve) => stream.once("close", () => resolve(text)));
}

/** SIGTERM to the whole group, SIGKILL after the grace period if the shell is still there. */
function endProcessGroup(child: ChildProcess, options: RunLocalShellOptions): void {
  const pid = child.pid;
  if (pid === undefined) return;
  const send = (signal: NodeJS.Signals): void => {
    try {
      if (options.platform === "win32") child.kill(signal);
      else process.kill(-pid, signal);
    } catch (error) {
      // The group is already gone (ESRCH): nothing left to end.
      options.logger?.debug("cli.shell.kill_skipped", { error: errorMessage(error) });
    }
  };
  send("SIGTERM");
  const timer = setTimeout(() => send("SIGKILL"), options.killGraceMs ?? 2000);
  timer.unref();
}

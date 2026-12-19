/**
 * adapters/providers/claudecode/cli-process.ts
 *
 * One running `claude` process, as far as its lifetime goes: spawning it, splitting its stdout into lines and handing
 * each line to whoever listens now, its stderr tail, writing to its stdin, killing it, and knowing when it is gone.
 * What a line means (the gate, chunks, tool events, the result) is read by the executor, one turn at a time.
 *
 * **Why the process and the turn are apart** (T-1918). A conversation keeps one process for many turns (`--input-format
 * stream-json`, a user line per turn written to stdin), so the process outlives each turn's reading. Every run reads its
 * turn through the same reader whether its process is used once or kept, so the isolation check and the result rules
 * cannot differ between the two.
 *
 * **One listener at a time.** The executor sets the listener for the turn it runs and clears it when the turn settles.
 * A line or an exit that arrives with no listener goes to `onIdle` instead: a kept process that talks or ends between
 * turns is no longer known to match sponge's record, and its owner discards it.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { Utf8Lines } from "../../../core/text/utf8-lines.js";

/** What the turn being read hears from the process. */
export type CliProcessListener = {
  /** One stdout line, without its newline. Blank lines are not delivered. */
  readonly line: (line: string) => void;
  /** The process closed (`code` null when killed by a signal). Lines written before it have been delivered. */
  readonly close: (code: number | null) => void;
  /** Spawning failed, or the process emitted `error`. */
  readonly error: (err: Error) => void;
  /** Writing to stdin failed (the CLI died before reading it). */
  readonly inputError: (err: Error) => void;
};

/** Why a process with no listener drew attention: it wrote a line, or it ended. */
export type CliIdleEvent = "line" | "exited";

export type CliProcessOptions = {
  readonly args: readonly string[];
  readonly cwd: string | undefined;
  readonly env: NodeJS.ProcessEnv;
};

export class CliProcess {
  private readonly child: ChildProcessWithoutNullStreams;
  private listener: CliProcessListener | undefined;
  private readonly stdoutLines = new Utf8Lines();
  private readonly stderrDecoder = new StringDecoder("utf8");
  private stderrTailValue = "";
  private closed = false;
  /** Set by the owner of a kept process; called at most once per idle event kind. */
  onIdle: ((event: CliIdleEvent) => void) | undefined;
  /** Resolves once the process is gone (closed or failed to spawn). */
  readonly exited: Promise<void>;

  /**
   * Spawns `claude`. The caller sets the first listener in the same synchronous step: the process's events arrive on
   * later ticks, so nothing can be heard before it.
   */
  constructor(options: CliProcessOptions) {
    this.child = spawn("claude", [...options.args], {
      stdio: ["pipe", "pipe", "pipe"],
      env: options.env,
      // If unset (the assembly path does not know the project), the process default applies, not home.
      ...(options.cwd ? { cwd: options.cwd } : {}),
    });
    // A spawn that fails emits `error` and may never emit `close`.
    this.exited = new Promise<void>((done) => {
      this.child.once("close", () => done());
      this.child.once("error", () => done());
    });
    this.child.stdout.on("data", (chunk: Buffer) => this.onStdout(chunk));
    this.child.stderr.on("data", (chunk: Buffer) => {
      // Normal output arrives through the stdout JSON stream; stderr is for diagnostics and errors.
      // Only the last 2KB is kept, and it is exposed to the user on failure.
      this.stderrTailValue = (this.stderrTailValue + this.stderrDecoder.write(chunk)).slice(-2000);
    });
    this.child.on("error", (err) => {
      const listener = this.listener;
      if (listener) listener.error(err);
      else this.onIdle?.("exited");
    });
    this.child.on("close", (code: number | null) => {
      this.closed = true;
      // A last line without a trailing newline has not gone out yet; on a clean exit it goes out before the close,
      // so a final `result` line is not mistaken for a missing one. A failed exit reports the exit, not that line.
      if (code === 0) this.deliver(this.stdoutLines.end());
      const listener = this.listener;
      if (listener) listener.close(code);
      else this.onIdle?.("exited");
    });
    // The CLI can die before the prompt is fully written; the resulting EPIPE is an unhandled `error` event otherwise.
    this.child.stdin.on("error", (err: Error) => {
      this.listener?.inputError(err);
    });
  }

  /** The last part of stderr (2KB). */
  get stderrTail(): string {
    return this.stderrTailValue;
  }

  /** Whether the process has closed. */
  get hasClosed(): boolean {
    return this.closed;
  }

  /** Sets who hears the next lines; `undefined` between turns. */
  listen(listener: CliProcessListener | undefined): void {
    this.listener = listener;
  }

  write(text: string): void {
    this.child.stdin.write(text, "utf8");
  }

  /** Closes stdin: the CLI ends once it has answered what it read. */
  endInput(): void {
    this.child.stdin.end();
  }

  kill(): void {
    this.child.kill();
  }

  private onStdout(chunk: Buffer): void {
    for (const line of this.stdoutLines.push(chunk)) this.deliver(line);
  }

  private deliver(line: string): void {
    if (!line.trim()) return;
    const listener = this.listener;
    if (listener) listener.line(line);
    else this.onIdle?.("line");
  }
}

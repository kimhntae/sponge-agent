/**
 * PlainTextRenderer — non-TUI (plain stdout) CliRenderer implementation.
 *
 * Used when there is no TTY or the TUI cannot be initialized.
 * Implements the same CliRenderer interface as InkRenderer.
 */

import type { CliText } from "./cli-text.js";
import type { CliRenderer, RunEndSummary } from "./renderer.js";

export class PlainTextRenderer implements CliRenderer {
  /** Whether the current attempt of the run wrote any answer text to stdout (reset by a new run or attempt). */
  private wroteThisAttempt = false;

  constructor(private readonly text: CliText) {}

  onRunStart(_runId: string): void {
    // Streaming chunks make output visible; only the per-attempt write tracking starts over.
    this.wroteThisAttempt = false;
  }

  onChunk(delta: string, _fullText: string): void {
    if (delta !== "") this.wroteThisAttempt = true;
    process.stdout.write(delta);
  }

  /**
   * A later attempt (failover) starts. Stdout is append-only, so the earlier attempt's text cannot be taken
   * back: when it wrote any, a line break and one separator line keep the two answers from reading as one.
   */
  onAttemptRestart(_runId: string): void {
    if (!this.wroteThisAttempt) return;
    process.stdout.write(`\n${this.text.repl.attemptRestart}\n`);
    this.wroteThisAttempt = false;
  }

  onToolStart(_runId: string, _toolUseId: string, toolName: string, _args: unknown): void {
    process.stdout.write(`\n[tool: ${toolName}]\n`);
  }

  onToolDone(_runId: string, _toolUseId: string, _result: unknown, isError: boolean): void {
    if (isError) {
      process.stdout.write("[tool error]\n");
    }
  }

  onRunEnd(_runId: string, status: "completed" | "failed" | "aborted", summary?: RunEndSummary, error?: string): void {
    if (status === "failed" || status === "aborted") {
      process.stderr.write(`\n[run ${status}${error ? `: ${error}` : ""}]\n`);
    } else {
      process.stdout.write("\n");
    }
    if (summary) {
      process.stdout.write(`[tokens ↑${summary.sessionTotalInput} ↓${summary.sessionTotalOutput}]\n`);
    }
  }

  showSystemMessage(text: string): void {
    process.stdout.write(`${text}\n`);
  }

  onThinkingChunk(text: string): void {
    process.stdout.write(text);
  }

  onThinkingDone(): void {
    process.stdout.write("\n");
  }

  stop(): void {
    // no-op
  }
}

/**
 * CliRenderer — CLI channel rendering abstraction interface.
 *
 * Implemented by `InkRenderer` (a TTY) and `PlainTextRenderer` (no TTY); `createCliRenderer` picks one.
 * The consumer is the CLI window's assembly, `entrypoints/cli/repl-assembly.ts`.
 */

/**
 * Summary the CLI receives when a run ends: session tokens plus how the run actually executed.
 * Per-run input/output tokens are not in the `run.completed` payload, so they are not here either.
 *
 * `model` and `substituted` are delivered only for completed runs (absent when aborted or failed).
 */
export type RunEndSummary = {
  /** Session-cumulative input tokens */
  sessionTotalInput: number;
  /** Session-cumulative output tokens */
  sessionTotalOutput: number;
  /**
   * Peak context occupancy of this run (input + cache tokens of the last LLM call).
   * The numerator of the context usage warning. Omitted when unavailable.
   */
  contextOccupiedTokens?: number;
  /** Model this run actually used */
  model?: string;
  /** `true` when `model` ran in place of the one the run was meant for; absent otherwise */
  substituted?: boolean;
};

export interface CliRenderer {
  /** A new run has started */
  onRunStart(runId: string): void;
  /**
   * Another window of the same session, or another seat on the same conversation, started a run (T-233,
   * T-950); `input` is the line it sent and `channel` the channel of the seat that started it, when the
   * gateway says. Optional: a renderer without it is told `onRunStart`.
   */
  onForeignRunStart?(runId: string, input: string | undefined, channel?: string): void;
  /**
   * This window stopped watching another seat's run because its own conversation changed (T-950 D6): no
   * more events of that run will come, so the turn stops showing as in progress. Lines already drawn stay.
   */
  onForeignRunLeft?(runId: string): void;
  /** Streaming text delta arrived. delta is the increment; fullText is the accumulation since run start */
  onChunk(delta: string, fullText: string): void;
  /**
   * A later attempt of the run started (failover): the live answer starts over, settled lines stay. Optional.
   * A renderer that cannot take back written output (plain stdout) leaves the earlier text and marks the
   * restart with a separator line instead (T-1288).
   */
  onAttemptRestart?(runId: string): void;
  /** Tool call started */
  onToolStart(runId: string, toolUseId: string, toolName: string, args: unknown): void;
  /** Tool call completed */
  onToolDone(runId: string, toolUseId: string, result: unknown, isError: boolean): void;
  /** Run ended (completed, failed, or aborted). On failure, the error message is passed along */
  onRunEnd(runId: string, status: "completed" | "failed" | "aborted", summary?: RunEndSummary, error?: string): void;
  /**
   * Displays system messages such as slash command output (safe in both TUI and non-TUI). `severity` and the
   * tool-result text are display hints; a renderer without color or folding ignores them. `afterAnswer` asks for the
   * line below the answer still being shown; a renderer that writes text as it arrives is already past it.
   */
  showSystemMessage?(text: string, severity?: "info" | "warning", toolResultText?: string, afterAnswer?: true): void;
  /** Live output of a running `!command` (`null` when it ended); a renderer without a live area ignores it. */
  showShellProgress?(text: string | null): void;
  /** A thinking block delta arrived */
  onThinkingChunk?(text: string): void;
  /** A thinking block completed */
  onThinkingDone?(): void;
  /** Stops the TUI and restores the terminal */
  stop?(): void;
}

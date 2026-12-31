/**
 * app/agent/attempt-controller.ts
 *
 * One attempt of a run: hands it to the executor, normalizes the result, and races it against the run's
 * abort. There is no fallback reply — a run whose executor is not set fails instead of answering on its own.
 */
import type { TurnPdf } from "../../contracts/sessions/turn-pdf.js";
import type { TurnPicture } from "../../contracts/sessions/turn-picture.js";
import type { AttemptExecutor, AttemptOutput, NoticeCallback, PdfUnsentReason, PicturesUnseenReason, RunDate, SentPrompt, ToolResultCallback } from "../../contracts/execution.js";
import type { StoreSessionKey } from "../../contracts/routing/store-session-key.js";
import type { RunRecord } from "./run-store.js";
import type { ToolRegistry } from "../../contracts/tools/registry.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import { errorMessage } from "../../contracts/errors.js";

export type NormalizedAttemptResult = {
  assistantText: string;
  lastTextStart?: AttemptOutput["lastTextStart"];
  usage?: AttemptOutput["usage"];
  cutOff?: AttemptOutput["cutOff"];
};

export async function executeRunAttempt(params: {
  runId: string;
  sessionId: string;
  attempt: number;
  provider: string;
  model: string;
  /** See `AttemptInput.turn`. */
  turn: string;
  pictures?: readonly TurnPicture[];
  onPicturesUnseen?: (reason: PicturesUnseenReason) => void;
  pdf?: TurnPdf;
  pdfFileId?: string;
  onPdfUnseen?: (reason: PdfUnsentReason) => void;
  sessionKey: StoreSessionKey;
  abortSignal: AbortSignal;
  onChunk?: (text: string) => void;
  onToolCall?: (toolUseId: string, toolName: string, args: unknown) => void;
  onToolResult?: ToolResultCallback;
  onThinkingBlock?: (text: string) => void;
  onNotice?: NoticeCallback;
  onPromptSent?: (sent: SentPrompt) => void;
  history: ReadonlyArray<{ role: "user" | "assistant"; content: string }>;
  /** Replaces `history` for this attempt: the overflow compaction retry sends the compacted history. */
  historyOverride?: ReadonlyArray<{ role: "user" | "assistant"; content: string }>;
  toolRegistry?: ToolRegistry;
  runAttempt?: AttemptExecutor;
  runDate?: RunDate;
}): Promise<NormalizedAttemptResult> {
  if (params.runAttempt === undefined) throw new Error("no attempt executor is set");
  const raw = await params.runAttempt({
    runId: params.runId,
    sessionId: params.sessionId,
    attempt: params.attempt,
    provider: params.provider,
    model: params.model,
    turn: params.turn,
    ...(params.pictures !== undefined ? { pictures: params.pictures } : {}),
    ...(params.onPicturesUnseen !== undefined ? { onPicturesUnseen: params.onPicturesUnseen } : {}),
    ...(params.pdf !== undefined ? { pdf: params.pdf } : {}),
    ...(params.pdfFileId !== undefined ? { pdfFileId: params.pdfFileId } : {}),
    ...(params.onPdfUnseen !== undefined ? { onPdfUnseen: params.onPdfUnseen } : {}),
    sessionKey: params.sessionKey,
    abortSignal: params.abortSignal,
    onChunk: params.onChunk,
    onToolCall: params.onToolCall,
    onToolResult: params.onToolResult,
    onThinkingBlock: params.onThinkingBlock,
    // ⚠️ This object copies fields one by one instead of spreading — omitting one here still
    //    compiles, but its events silently stop arriving.
    onNotice: params.onNotice,
    onPromptSent: params.onPromptSent,
    ...(params.runDate !== undefined ? { runDate: params.runDate } : {}),
    history: params.historyOverride ?? params.history,
    toolRegistry: params.toolRegistry,
  });

  return {
    assistantText: typeof raw?.assistantText === "string" ? raw.assistantText : "",
    ...(raw?.lastTextStart !== undefined ? { lastTextStart: raw.lastTextStart } : {}),
    usage: raw?.usage,
    ...(raw?.cutOff ? { cutOff: raw.cutOff } : {}),
  };
}

// ---------------------------------------------------------------------------
// AbortError — private to this module; callers outside it detect it only through isAbortError()
// ---------------------------------------------------------------------------

class AbortError extends Error {
  readonly abortReason: string;

  constructor(reason: string) {
    super(reason === "timeout" ? "run timed out" : "run aborted");
    this.name = "AbortError";
    this.abortReason = reason;
  }
}

export function isAbortError(error: unknown): error is AbortError {
  return error instanceof Error && error.name === "AbortError";
}

// ---------------------------------------------------------------------------
// waitForAbort — pure module-level function (no `this` dependency)
// ---------------------------------------------------------------------------

function waitForAbort(record: RunRecord): Promise<never> {
  const signal = record.abortController.signal;
  if (signal.aborted) {
    return Promise.reject(new AbortError(record.abortReason ?? "aborted"));
  }
  return new Promise<never>((_, reject) => {
    signal.addEventListener("abort", () => {
      reject(new AbortError(record.abortReason ?? "aborted"));
    }, { once: true });
  });
}

// ---------------------------------------------------------------------------
// AttemptController
// ---------------------------------------------------------------------------

export type AttemptControlParams = {
  runId: string;
  sessionId: string;
  attempt: number;
  provider: string;
  model: string;
  /** See `AttemptInput.turn`. */
  turn: string;
  /** See `AttemptInput.pictures`. */
  pictures?: readonly TurnPicture[];
  /** See `AttemptInput.onPicturesUnseen`. */
  onPicturesUnseen?: (reason: PicturesUnseenReason) => void;
  /** See `AttemptInput.pdf`. */
  pdf?: TurnPdf;
  /** See `AttemptInput.pdfFileId`. */
  pdfFileId?: string;
  /** See `AttemptInput.onPdfUnseen`. */
  onPdfUnseen?: (reason: PdfUnsentReason) => void;
  sessionKey: StoreSessionKey;
  runAttempt?: AttemptExecutor;
  /** See `AttemptInput.runDate`. */
  runDate?: RunDate;
  /** The conversation before this turn (`AttemptInput.history`). */
  history: ReadonlyArray<{ role: "user" | "assistant"; content: string }>;
  historyOverride?: ReadonlyArray<{ role: "user" | "assistant"; content: string }>;
  /** Optional streaming callbacks injected by the execution environment (e.g. CLI, gateway). */
  onChunk?: (text: string) => void;
  onToolCall?: (toolUseId: string, toolName: string, args: unknown) => void;
  onToolResult?: ToolResultCallback;
  onThinkingBlock?: (text: string) => void;
  onNotice?: NoticeCallback;
  onPromptSent?: (sent: SentPrompt) => void;
};

export class AttemptController {
  constructor(private readonly options: {
    baseToolRegistry?: ToolRegistry;
    logger?: StructuredLogger;
  }) {}

  async execute(record: RunRecord, params: AttemptControlParams) {
    const attemptPromise = executeRunAttempt({
      ...params,
      abortSignal: record.abortController.signal,
      toolRegistry: this.options.baseToolRegistry,
    });
    // Attach a handler so a rejection that lands after abort won the race isn't an unhandledRejection.
    // The race's own consumer sees the abort; this only records what the attempt itself eventually threw.
    void attemptPromise.catch((err: unknown) => {
      this.options.logger?.debug("agent.attempt.settled_rejection", {
        runId: params.runId,
        aborted: record.abortController.signal.aborted,
        error: errorMessage(err),
      });
    });
    return await Promise.race([attemptPromise, waitForAbort(record)]);
  }
}

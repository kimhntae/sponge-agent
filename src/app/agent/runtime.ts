/**
 * app/agent/runtime.ts
 *
 * The agent runtime: accepts a run for a seat (session key), queues it on the CommandLane of the conversation
 * the seat shows (`sessionId`) so one conversation never runs twice at once — even when two seats (a CLI
 * window and a Telegram chat) show it — drives attempts through the injected executor with model fallback,
 * and keeps the run store, the transcript, and lifecycle events consistent when the run ends. A run writes
 * into the conversation it was accepted for until it ends, even if its seat moves on meanwhile.
 *
 * Who decides what lives elsewhere: the run lifecycle (`run-lifecycle.ts`), one attempt (`attempt-controller.ts`),
 * fallback candidates (the injected profile lister and default-model resolver), compaction (the injected
 * `CompactionManager`). This file is the place they meet, which is why it is long — the invariants in
 * CLAUDE.md "failure conditions" (stable sessionKey, no concurrent run per session, transcript and store in
 * step, runId intact across fallback) are kept here.
 */
import { INJECTED_USER_RUN_ID_PREFIX } from "../../core/sessions/recorded-line.js";
import type { Locale } from "../../contracts/config/locale.js";
import { runtimeText } from "./runtime-text.js";
import { randomUUID } from "node:crypto";
import { AgentRunLifecycle } from "./run-lifecycle.js";
import type { AttemptCutOff, AttemptExecutor, PdfUnsentReason, PicturesUnseenReason, RunDate, ToolCutOff } from "../../contracts/execution.js";
import type { NoticeOptions, SentPrompt } from "../../contracts/execution.js";
import { InMemoryRunStore, isTerminalRunStatus, type RunRecord, type WaitResult, type TranscriptEntry, type TranscriptEntryInput } from "./run-store.js";
import type { RuntimeEvent, RuntimeStream, PayloadFor } from "../../contracts/runtime-events.js";
import { CommandLaneRegistry } from "../../core/concurrency/command-lane.js";
import {
  normalizeStoreSessionKey,
  type StoreSessionKey,
} from "../../core/routing/session-key.js";
import type { SessionSnapshot, SessionStore } from "../../contracts/sessions/store.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import type {
  RuntimeLike,
  AssistantMessageMeta,
  RuntimeRunParams as ContractRuntimeRunParams,
  RuntimeRunResult,
  RuntimeAbortResult,
  ResumeConversationResult,
} from "../../contracts/runtime.js";
import type { ClosedSessionSnapshot } from "../../contracts/sessions/closed-session.js";
import { catchUpLine, unseenTurns } from "../../core/sessions/continuation-notice.js";
import { receivedFileNote } from "../../core/sessions/received-file-note.js";
import { composeTurn, unseenPdfNote, unseenPicturesNote } from "../../core/sessions/turn-input.js";
import type { ReceivedFile, ReceivedFileStore } from "../../contracts/sessions/received-file.js";
import type { TurnPdf } from "../../contracts/sessions/turn-pdf.js";
import type { TurnPicture, TurnPictureRef, TurnPictureStore } from "../../contracts/sessions/turn-picture.js";
import { conversationKindOf } from "../../core/sessions/conversation-kind.js";
import { conversationPreview, isPreviewKnown } from "../../core/sessions/conversation-list.js";
import type { ProfileStore } from "../../platform/models/profile-store.js";
import type { CompactionManager } from "../compaction/compaction-manager.js";
import type { CompactionTrigger, ContextEntry } from "../../core/compaction/types.js";
import type { SessionCompactionOutcome } from "../../contracts/compaction/session-compactor.js";
import { shouldAutoCompact } from "../../core/compaction/trigger.js";
import { CompactionFailureError } from "../../core/compaction/overflow.js";
import type { ToolRegistry } from "../../contracts/tools/registry.js";
import { AttemptController, isAbortError, type AttemptControlParams } from "./attempt-controller.js";
import { authFailureOf } from "../../core/models/auth-failure.js";
import { classifyError, isTimeoutError } from "../../core/models/failover.js";
import { CredentialDetectedError } from "../../contracts/security/monitor.js";
import { decideNextAttempt, shouldFailOverCutOff } from "../../core/models/attempt-policy.js";
import { MAX_CANDIDATES, buildCandidateChain } from "../../core/models/candidate-chain.js";
import { buildExhaustionMessage } from "../../core/models/exhaustion-message.js";
import { buildFailoverCarryoverNotice } from "../../core/models/failover-carryover.js";
import { normalizeModelRef } from "../../core/models/model-ref.js";
import type { HookRegistry } from "../hooks/hook-registry.js";
import {
  realTimeTimer,
  wakeExcusesFailure,
  type AwakeTimer,
  type WakeSignal,
} from "../../platform/clock/wake-signal.js";
import {
  buildContextEntries,
  buildHistoryMessages,
  historyWindowFor,
  toolCallsOfRun,
  keepRecentRecordedLines,
  keepRecentTurns,
  olderToolLinesAsTraces,
  pastToolLinesAsTraces,
  type HistoryLine,
  type HistoryView,
} from "./transcript-history.js";
import { toolNamingFor } from "../../core/mcp/tool-name.js";
import { stableKey } from "../../core/tools/tool-input-key.js";
import { NoopTranscriptWriter, type TranscriptWriter } from "../../platform/transcript/writer.js";
import {
  COMPACTION_SEED_RUN_ID_PREFIX,
  COMPACTION_SEED_USER_TEXT,
  isCompactionSeedRunId,
  sliceFromLastCompactionSeed,
} from "../../core/compaction/compaction-seed.js";
import { errorCode, errorMessage } from "../../contracts/errors.js";

/** Origin channel recorded for a conversation a seat starts with a run that named no channel. */
const UNLABELED_RUN_CHANNEL = "system";

function nowIso(): string {
  return new Date().toISOString();
}

/** Read through a parameter: the run's status changes across the awaits that follow a narrowing check. */
function hasCompleted(record: RunRecord): boolean {
  return record.status === "complete";
}

/**
 * How one attempt's history is rendered: for the seat's channel, and with tools named the way the attempt's
 * model calls them. The MCP bridge provider's model sees sponge tools only under their MCP names (T-1177). A
 * `default` provider is not resolved here — the router picks the first registered route — so it gets the
 * internal names; `resolveDefaultModelId` normally replaces it with a real model before this point.
 */
function historyViewFor(provider: string, ownChannel: string | undefined, toolOutputReadable: boolean): HistoryView {
  return {
    ...(ownChannel !== undefined ? { ownChannel } : {}),
    toolName: toolNamingFor(provider),
    toolOutputReadable,
  };
}

/**
 * The started call a result from sponge's MCP server belongs to (T-1933): the first one still without a result whose
 * tool name and input (keys sorted) are the same. Calls with the same name and input are answered in the order they
 * started; when their results differ, which result lands on which line is not knowable from here.
 */
function firstUnansweredMatch(
  started: ReadonlyMap<string, { readonly toolName: string; readonly args: unknown }>,
  call: { readonly name: string; readonly input: unknown },
): string | undefined {
  const inputKey = stableKey(call.input);
  for (const [id, tool] of started) {
    if (tool.toolName === call.name && stableKey(tool.args) === inputKey) return id;
  }
  return undefined;
}

function isFiniteTimeoutMs(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && (value as number) >= 0;
}

function normalizeAbortReason(reason: unknown): "timeout" | "aborted" {
  return reason === "timeout" ? "timeout" : "aborted";
}

/**
 * Why an attempt that threw left its running tools without a result (T-1275), read the way the attempt's catch
 * reads the same throw: the run's own abort says whether it was the user or the run timeout, a user abort recorded
 * on the run explains whatever the attempt threw after it, a provider timeout is a timeout, and anything else is a
 * failure.
 */
export function toolCutOffOf(error: unknown, abortReason: string | null): ToolCutOff {
  if (isAbortError(error)) return error.abortReason === "timeout" ? "timeout" : "aborted";
  if (abortReason === "aborted") return "aborted";
  if (isTimeoutError(error) || abortReason === "timeout") return "timeout";
  return "error";
}

/**
 * The contract's run params plus `runAttempt`, an in-process executor override (tests and internal callers).
 * It stays out of the contract: a function cannot cross the gateway boundary.
 */
export type RuntimeRunParams = ContractRuntimeRunParams & {
  runAttempt?: AttemptExecutor;
  /** See `PipelineSubmitParams.pastToolLines` — passed through the pipeline by cron, never from the wire. */
  pastToolLines?: "trace";
  /** See `PipelineSubmitParams.pastRunLimit` — the same way in. */
  pastRunLimit?: number;
  /** See `PipelineSubmitParams.pictures` — the same way in. */
  pictures?: readonly TurnPictureRef[];
  /** See `PipelineSubmitParams.receivedFile` — the same way in. */
  receivedFile?: ReceivedFile;
  /** See `PipelineSubmitParams.typed` — the same way in. */
  typed?: true;
  /** See `PipelineSubmitParams.runDate` — the same way in, and the same value for every attempt of the run. */
  runDate?: RunDate;
};

export type { RuntimeAbortResult };

export type RuntimeEventListener = (event: RuntimeEvent) => void;

export class SpongeAgentRuntime implements RuntimeLike {
  private readonly listeners = new Set<RuntimeEventListener>();
  /** Per seat, the run of the last unseen line already recapped (memory only — a restart may recap once more). */
  private readonly catchUpTold = new Map<string, string>();
  /**
   * Per conversation (sessionId), the model whose replacement the user was told of (T-2403), until that model answers
   * again or the conversation's runs are meant for another one. Memory only, like `catchUpTold`: after a restart a
   * conversation still being answered by another model is told once more.
   */
  private readonly substituteTold = new Map<string, string>();
  readonly runStore: InMemoryRunStore;
  readonly commandLanes: CommandLaneRegistry;
  readonly sessionStore: SessionStore;
  private attemptExecutor: AttemptExecutor | undefined;
  private readonly profileStore: ProfileStore | undefined;
  private readonly isSecretStored: ((secret: string) => boolean) | undefined;
  private readonly listModelProfileIds: (() => Promise<string[]>) | undefined;
  private readonly listFallbackProfileIds: (() => Promise<string[]>) | undefined;
  private readonly resolveDefaultModelId: (() => Promise<string | undefined>) | undefined;
  private readonly resolveContextWindow: ((modelRef: string) => number | undefined) | undefined;
  private compactionManager: CompactionManager | undefined;
  private readonly historyLimit: number | undefined;
  private readonly historyStep: number | undefined;
  private readonly wholeToolTurns: number | undefined;
  private readonly toolOutputReadable: boolean;
  private readonly recordedLineLimit: number | undefined;
  private readonly recordedLineStep: number | undefined;
  private readonly attemptController: AttemptController;
  readonly logger: StructuredLogger;
  private readonly lifecycle: AgentRunLifecycle;
  private readonly transcriptWriter: TranscriptWriter;
  private readonly turnPictures: Pick<TurnPictureStore, "read"> | undefined;
  private readonly receivedFiles: Pick<ReceivedFileStore, "read"> | undefined;
  /**
   * The conversations (sessionId) whose jsonl this process has already loaded into memory.
   * Kept apart from "does memory have entries": a run appends its user line before anything reads,
   * so key presence alone would mean the disk record is never loaded (see `ensureTranscriptLoaded`).
   */
  private readonly loadedTranscripts = new Set<string>();
  /**
   * Per conversation (sessionId), how many lines a newer build wrote that its load left out (T-1752). Filled by
   * the same load as `loadedTranscripts`, so the count describes the record memory holds; a conversation with none
   * has no entry.
   */
  private readonly newerLinesByConversation = new Map<string, number>();
  private readonly awakeTimer: AwakeTimer;
  private readonly wake: Pick<WakeSignal, "sleptBetween" | "awakeSinceWakeMs" | "nowMs"> | undefined;
  private readonly locale: Locale;
  private readonly text: ReturnType<typeof runtimeText>;

  constructor(options: {
    runStore?: InMemoryRunStore;
    commandLanes?: CommandLaneRegistry;
    sessionStore: SessionStore;
    attemptExecutor?: AttemptExecutor;
    profileStore?: ProfileStore;
    /** Whether the secret store holds a key of this name: a refused key is then entered again with `sponge secret`. */
    isSecretStored?: (secret: string) => boolean;
    transcriptWriter?: TranscriptWriter;
    /**
     * Registered model profile IDs. Used to build the fallback candidate chain.
     *
     * If not injected, only the model the caller passed becomes a candidate and `maxAttempts`
     * becomes 1, so **fallback never runs at all**. The catalog lives on the adapters side, so it
     * is injected as a function (keeps the layer direction — app does not import adapters).
     */
    listModelProfileIds?: () => Promise<string[]>;
    /**
     * Profile IDs of the config `models.fallbacks`, in declaration order, already limited to listed profiles.
     * They follow the chosen model in the candidate chain, ahead of the rest of the list (T-341). Injected like
     * `listModelProfileIds`; without it the chain is the chosen model plus the list.
     */
    listFallbackProfileIds?: () => Promise<string[]>;
    /**
     * Resolver that replaces the `"default"` sentinel (used when the caller did not pick a model)
     * with the **actual defaultModel id**.
     *
     * Without it, a default session proceeds with no candidate-chain head (`resolveCandidates`
     * gets `preferred: undefined`). Then the defaultModel has no fixed place in the chain, and with
     * 4+ registered models it can fall outside `MAX_CANDIDATES` and never be attempted at all. The catalog lives on the adapters side, so it is injected as a
     * deferred closure, like `listModelProfileIds`.
     */
    resolveDefaultModelId?: () => Promise<string | undefined>;
    /**
     * Context window per model (input token limit). It is the denominator of the auto-compaction
     * threshold check.
     *
     * The catalog lives in platform/adapters, so, like `listModelProfileIds`, it is injected as a
     * function, keeping app from importing that side.
     * If not injected, the window is unknown and auto-compaction never fires (fail-safe).
     */
    resolveContextWindow?: (modelRef: string) => number | undefined;
    compactionManager?: CompactionManager;
    /** Where the pictures of a turn are read back from (T-2229). Without it a run's pictures count as unreadable. */
    turnPictures?: Pick<TurnPictureStore, "read">;
    /** Where a PDF the user sent is read back from (T-2410). Without it a run's PDF counts as unreadable. */
    receivedFiles?: Pick<ReceivedFileStore, "read">;
    baseToolRegistry?: ToolRegistry;
    logger: StructuredLogger;
    /** The display language of what the runtime tells the user directly (compaction, failover, exhaustion). */
    locale: Locale;
    lifecycle?: AgentRunLifecycle;
    hookRegistry?: HookRegistry;
    historyLimit?: number;
    /**
     * How many of the oldest turns the history window drops at once when it passes `historyLimit`
     * (`keepRecentTurns` step, T-1862). Unset drops one at a time.
     */
    historyStep?: number;
    /**
     * How many recent turns, this one included, keep their tool lines as they are; older turns send them as traces
     * (`olderToolLinesAsTraces`, T-2022). Unset sends every turn's tool lines as they are.
     */
    wholeToolTurns?: number;
    /** `false` when no session has `tool_output` (the global tool rules deny it) — see `HistoryView`. */
    toolOutputReadable?: boolean;
    /**
     * How many lines sponge recorded in the conversation (scheduled results, alerts, skill changes) the history keeps,
     * apart from the turn count, and how many of the oldest it drops at once past that (`keepRecentRecordedLines`,
     * T-1934). Unset keeps them all.
     */
    recordedLineLimit?: number;
    recordedLineStep?: number;
    /**
     * Times the run timeout in awake time, so a run frozen by sleep is not killed the instant the machine
     * wakes (T-1236). The gateway passes its wake signal; without one the timeout counts wall time.
     */
    awakeTimer?: AwakeTimer;
    /**
     * Tells whether a failed attempt overlapped a sleep or followed a wake too closely to blame the model, so
     * no cooldown is written for it (T-1279). Without it every failure counts, as before.
     */
    wake?: Pick<WakeSignal, "sleptBetween" | "awakeSinceWakeMs" | "nowMs">;
  }) {
    this.runStore = options.runStore ?? new InMemoryRunStore();
    this.commandLanes = options.commandLanes ?? new CommandLaneRegistry();
    this.sessionStore = options.sessionStore;
    this.transcriptWriter = options.transcriptWriter ?? new NoopTranscriptWriter();
    this.turnPictures = options.turnPictures;
    this.receivedFiles = options.receivedFiles;
    this.attemptExecutor = options.attemptExecutor;
    this.profileStore = options.profileStore;
    this.isSecretStored = options.isSecretStored;
    this.listModelProfileIds = options.listModelProfileIds;
    this.listFallbackProfileIds = options.listFallbackProfileIds;
    this.resolveDefaultModelId = options.resolveDefaultModelId;
    this.resolveContextWindow = options.resolveContextWindow;
    this.compactionManager = options.compactionManager;
    this.historyLimit = options.historyLimit;
    this.historyStep = options.historyStep;
    this.wholeToolTurns = options.wholeToolTurns;
    this.toolOutputReadable = options.toolOutputReadable ?? true;
    this.recordedLineLimit = options.recordedLineLimit;
    this.recordedLineStep = options.recordedLineStep;
    this.awakeTimer = options.awakeTimer ?? realTimeTimer;
    this.wake = options.wake;
    this.logger = options.logger;
    this.locale = options.locale;
    this.text = runtimeText(options.locale);
    this.attemptController = new AttemptController({
      baseToolRegistry: options.baseToolRegistry,
      logger: this.logger,
    });
    this.lifecycle =
      options.lifecycle ??
      new AgentRunLifecycle({
        sessionStore: this.sessionStore,
        logger: this.logger,
        emit: this.emit.bind(this),
        resolveWaiters: this.resolveWaiters.bind(this),
        appendTranscript: (record, entry) => this.appendForRun(record, entry),
        clearTimeout: this.clearRunTimeout.bind(this),
        hookRegistry: options.hookRegistry,
      });
  }

  run(params: RuntimeRunParams): RuntimeRunResult {
    const runId = params.runId ?? randomUUID();
    const sessionKey = normalizeStoreSessionKey(params.sessionKey, params.projectId || undefined);
    // A seat that enters with this run may move to the owner's latest conversation first (Telegram has no
    // other attach step); every other run uses the conversation the seat shows.
    const session = params.seat
      ? this.sessionStore.enterSeat(sessionKey, {
          kind: conversationKindOf(sessionKey, params.seat.trust),
          channel: params.channel ?? UNLABELED_RUN_CHANNEL,
          pinned: params.seat.pinned,
          follow: true,
        }).session
      : this.sessionStore.getOrCreateSession(sessionKey);
    const acceptedAt = nowIso();
    const timeoutMs = isFiniteTimeoutMs(params.timeoutMs) ? params.timeoutMs : null;
    const record = this.runStore.createRun({
      runId,
      sessionId: session.sessionId,
      sessionKey,
      ...(params.channel !== undefined ? { channel: params.channel } : {}),
      message: params.message,
      acceptedAt,
      abortController: new AbortController(),
    });
    this.lifecycle.accepted(record);
    if (timeoutMs !== null) {
      record.timeoutHandle = this.awakeTimer.awakeTimeout(timeoutMs, () => {
        this.abort(runId, { reason: "timeout" });
      });
    }
    queueMicrotask(() => {
      void this.commandLanes
        .enqueue(record.sessionId, async () => {
          if (isTerminalRunStatus(record.status)) {
            return;
          }
          // The conversation it was accepted for is gone (its project was removed): nothing to write into.
          if (this.lifecycle.isStale(record)) {
            await this.lifecycle.aborted(record, { reason: "aborted" });
            return;
          }
          // Read before this run's own line is written: what the seat has not seen is what came before it.
          const catchUp = this.catchUpFor(params, sessionKey, session.sessionId);
          this.appendForRun(record, {
            role: "user",
            text: record.message,
            runId: record.runId,
            ...(params.pictures !== undefined && params.pictures.length > 0
              ? { pictures: params.pictures.map(({ id }) => ({ id })) }
              : {}),
            ...(params.receivedFile !== undefined ? { files: [{ id: params.receivedFile.id }] } : {}),
            ...(params.typed === true ? { typed: true } : {}),
          });
          await this.executeRun(record, {
            ...params,
            sessionId: session.sessionId,
            sessionKey,
            ...(catchUp !== undefined ? { catchUp: catchUp.line } : {}),
          });
          // Told once the run has answered with it: a run that ended without an answer leaves the note for the next.
          if (catchUp !== undefined && hasCompleted(record)) this.catchUpTold.set(sessionKey, catchUp.runId);
        })
        .catch((error) => {
          const message = errorMessage(error);
          // Logged first: the lifecycle ignores a finish of a run that already ended, which would hide this.
          this.logger.error("agent.run.lane_task_failed", {
            runId: record.runId,
            sessionId: record.sessionId,
            status: record.status,
            message,
          });
          void this.lifecycle.failed(record, { message });
        });
    });
    return { runId, acceptedAt, sessionId: session.sessionId, sessionKey };
  }

  /**
   * The recap preference for a seat that cannot redraw other channels' turns, at most once per stretch of
   * unseen turns (kept in memory per seat; the stores have no field for it). Reading it does not use it up:
   * the lane task marks the stretch told once the run completes, so a run that fails keeps it for the next.
   */
  private catchUpFor(
    params: RuntimeRunParams,
    sessionKey: StoreSessionKey,
    sessionId: string,
  ): { line: string; runId: string } | undefined {
    if (params.seat?.redraws !== false || params.channel === undefined) return undefined;
    const unseen = unseenTurns(this.transcriptOfConversation(sessionKey, sessionId), params.channel);
    if (unseen === undefined || this.catchUpTold.get(sessionKey) === unseen.runId) return undefined;
    return { line: catchUpLine(unseen), runId: unseen.runId };
  }

  abort(runId: string, options: { reason?: string } = {}): RuntimeAbortResult {
    const record = this.runStore.getRecord(runId);
    if (!record) {
      return { runId, status: "not_found", aborted: false };
    }
    if (isTerminalRunStatus(record.status)) {
      return {
        runId,
        status: record.status,
        aborted: record.status === "aborted",
        reason: record.abortReason ?? undefined,
      };
    }
    // A run already stopping keeps the reason it was stopped for (T-1809, D215): the signal it was sent carries that
    // reason, so a later `/stop` or the shutdown drain must not rewrite the record to another one. The caller only
    // learns the run is ending, and why.
    if (record.abortReason !== null) {
      return { runId, status: "aborted", aborted: true, reason: record.abortReason };
    }
    const reason = normalizeAbortReason(options.reason);
    record.abortReason = reason;
    record.abortController.abort(reason);
    if (record.status === "accepted") {
      void this.lifecycle.aborted(record, { reason });
    }
    return { runId, status: "aborted", aborted: true, reason };
  }

  /**
   * Aborts every unfinished run and waits, at most `waitMs` per run (in parallel), for each to end as aborted —
   * the Gateway shutdown drain, so a run does not vanish without `run.aborted` and its closing writes.
   * `reason` is the caller's (`"shutdown"`) and goes to the log only: the run itself ends with the regular
   * abort reason, because `run.aborted` carries only `aborted` or `timeout`. A run that has not ended when its
   * wait runs out is counted as `unfinished`; this never waits longer than `waitMs`.
   */
  async abortActiveRuns(reason: string, options: { readonly waitMs: number }): Promise<{ aborted: number; unfinished: number }> {
    const runIds = this.runStore.activeRunIds();
    for (const runId of runIds) this.abort(runId);
    const results = await Promise.all(runIds.map((runId) => this.runStore.waitForRun(runId, { timeoutMs: options.waitMs })));
    const unfinished = results.filter((result) => result.status === "wait_timeout").length;
    this.logger.info("agent.run.abort_all", { reason, aborted: runIds.length, unfinished });
    return { aborted: runIds.length, unfinished };
  }

  getSession(sessionKey: StoreSessionKey): SessionSnapshot | null {
    return this.sessionStore.getSession(sessionKey);
  }

  /** The lines of the conversation the seat shows now. */
  getSessionTranscript(sessionKey: StoreSessionKey): TranscriptEntry[] {
    return this.transcriptOf(sessionKey);
  }

  /**
   * How many lines of the conversation the seat shows were written by a newer build and left out of its record
   * (T-1752) — 0 when none. Reading it loads the conversation like `getSessionTranscript` does.
   */
  getSessionNewerLines(sessionKey: StoreSessionKey): number {
    const session = this.sessionStore.getSession(sessionKey);
    if (!session) return 0;
    this.ensureTranscriptLoaded(sessionKey, session.sessionId);
    return this.newerLinesByConversation.get(session.sessionId) ?? 0;
  }

  /** Forgets the in-memory copy of the conversation the seat shows (the jsonl is untouched). */
  clearSessionTranscript(sessionKey: StoreSessionKey): void {
    const session = this.sessionStore.getSession(sessionKey);
    if (session) this.runStore.clearSessionTranscript(session.sessionId);
  }

  /**
   * What `/resume` offers this seat. A conversation whose picker line is still unknown (one carried over
   * from before the conversation list, or one an older build filled with a project's first-run message) gets
   * it from its record, and the store keeps it.
   */
  listConversations(sessionKey: StoreSessionKey): ClosedSessionSnapshot[] {
    return this.sessionStore.listClosedSessions(sessionKey).map((item) => {
      if (isPreviewKnown(item.preview)) return item;
      const preview = conversationPreview(this.transcriptOfConversation(sessionKey, item.sessionId));
      this.sessionStore.notePreview(sessionKey, item.sessionId, preview);
      return { ...item, preview };
    });
  }

  /**
   * `/resume` for one seat. Refused while a run in the seat's current conversation is unfinished (from any
   * seat): the screen would leave a turn that is still being answered. Grants and bypass stay with the seat.
   */
  async resumeConversation(sessionKey: StoreSessionKey, sessionId: string): Promise<ResumeConversationResult> {
    const current = this.sessionStore.getSession(sessionKey);
    if (current && this.runStore.hasActiveRunForConversation(current.sessionId)) return { ok: false, reason: "busy" };
    const resumed = await this.sessionStore.resumeSession(sessionKey, sessionId);
    return resumed ? { ok: true } : { ok: false, reason: "not_found" };
  }

  /**
   * Compacts the conversation the seat shows into a summary — **in place, on the same conversation** — inside
   * that conversation's lane, so no run of it (from any seat) can interleave with the summary. A run already
   * in the lane runs first; the compaction waits for it.
   */
  async compactSession(key: StoreSessionKey, trigger: CompactionTrigger = "manual"): Promise<SessionCompactionOutcome> {
    if (!this.compactionManager) return { ok: false, reason: this.text.compactionNotConfigured };
    const session = this.sessionStore.getSession(key);
    // A seat with no conversation yet has nothing to compact — a normal state, not a failure.
    if (!session) return { ok: true, compacted: false, reason: this.text.nothingToCompact };
    const sessionId = session.sessionId;
    // Outside the lane, the summary call's wait let a running run write lines that were neither summarized nor
    // kept once memory was replaced. In the lane the run finishes first, and the answer says it waited — the
    // caller's wait grew by that run. It names the conversation the seat shows now: a `/clear` or `/resume`
    // meanwhile moves the seat, not the result, so the summary still lands in the conversation it summarized.
    // Never call this from a lane task of the same conversation: it would wait for itself.
    const waited = this.runStore.hasActiveRunForConversation(sessionId);
    const outcome = await this.commandLanes.enqueue(sessionId, () =>
      this.compactConversation(key, sessionId, trigger),
    );
    return waited ? { ...outcome, notice: this.text.compactWaitedForRun } : outcome;
  }

  /**
   * Compacts one conversation into a summary — **in place, on the same conversation**. Both callers are inside
   * that conversation's lane: the auto path from the run's own lane task, the manual path from a task of its own.
   *
   * It used to branch by creating a new key (`project:<id>:<uuid>`) with `randomUUID()`.
   * That key falls outside the invariant that `project:<projectId>:<rest>` is a deterministic
   * function of project+channel. On reconnect or restart, key resolution pointed back to the
   * original key and returned to the pre-compaction session (the compaction effect vanished).
   * `sessions.json` accumulated one unreachable orphan entry per run.
   *
   * In-place removes that problem. Because the key does not change, the gateway's channel ownership
   * judgment (`claimedByChannel` in `entrypoints/gateway/assembly/approvals.ts`, derived from the key) never
   * loses the session (→ no audience fail-closed demotion).
   *
   * Disk is not cleared: `clearSessionTranscript` only empties memory, while
   * `appendTranscript` writes to both memory and the jsonl. So this combination means memory is
   * replaced and disk is only appended. The summary pair acts as the compaction boundary marker
   * in the jsonl.
   */
  private async compactConversation(
    key: StoreSessionKey,
    sessionId: string,
    trigger: CompactionTrigger,
  ): Promise<SessionCompactionOutcome> {
    if (!this.compactionManager) {
      return { ok: false, reason: this.text.compactionNotConfigured };
    }
    // In the lane, the only run that can still be active is the auto path's own: it has answered, but its
    // assistant line is written only after this returns. The summary keeps its request and tools, and does not
    // mark it as one with unknown outcome.
    const activeRunId = this.runStore.getActiveRunIdForConversation(sessionId);
    const entries = buildContextEntries(
      this.transcriptOfConversation(key, sessionId),
      activeRunId === null ? null : { answered: activeRunId },
      {},
    );
    if (entries.length === 0) {
      // Having no conversation to compact is a normal state — not a failure.
      return { ok: true, compacted: false, reason: this.text.nothingToCompact };
    }
    // A seat moving to another conversation meanwhile (`/clear`, `/resume`) does not matter: the summary
    // belongs to this conversation and is written into it, not into whatever the seat shows now.
    // Only a summary is applied here, so a failed summary call is reported as such rather than as what the
    // fallback pruning found (which this path would discard anyway).
    const result = await this.compactionManager.compact({ sessionId, sessionKey: key }, entries, {
      onSummaryFailure: "fail",
    });

    // Compaction is an LLM call that takes seconds, and the seat that asked can move to another conversation
    // meanwhile (`/clear`, `/resume`, deletion). The result is then dropped rather than applied: the seat no
    // longer shows the conversation, and the request belonged to the seat. No await sits between this check
    // and the transcript writes below, so the two are never split. Discarding rather than cancelling: the LLM
    // call already happened, and discarding is cheaper.
    if (this.sessionStore.getSession(key)?.sessionId !== sessionId) {
      this.logger.info("runtime.compactSession", {
        sessionKey: key,
        trigger,
        ok: false,
        reason: "session changed during compaction",
      });
      return { ok: false, reason: this.text.sessionChangedDuringCompaction };
    }
    if (!result.ok) {
      this.logger.info("runtime.compactSession", {
        sessionKey: key,
        trigger,
        ok: false,
        reason: result.error,
        ...(result.summaryFailure !== undefined ? { summaryFailure: result.summaryFailure } : {}),
      });
      return {
        ok: false,
        reason:
          result.summaryFailure !== undefined ? this.text.compactSummaryFailed(result.summaryFailure) : result.error,
      };
    }
    if (!result.compacted) {
      // The context is already inside the window, so there is nothing to cut. The request was
      // handled normally.
      this.logger.info("runtime.compactSession", {
        sessionKey: key,
        trigger,
        ok: true,
        compacted: false,
        reason: result.reason,
      });
      return { ok: true, compacted: false, reason: this.text.compactSkipped[result.reason] };
    }

    const summary = result.summary;
    // With an empty summary there is nothing to replace with; clearing the existing context would be a
    // net loss.
    if (!summary || !summary.trim()) {
      this.logger.info("runtime.compactSession", {
        sessionKey: key,
        trigger,
        ok: false,
        reason: "empty summary",
      });
      return { ok: false, reason: this.text.compactEmptySummary };
    }

    this.runStore.clearSessionTranscript(sessionId);
    const seedRunId = `${COMPACTION_SEED_RUN_ID_PREFIX}${Date.now()}`;
    // Seeded as a user→assistant pair: the provider requires a user-first, alternating sequence,
    // so a lone assistant summary would make the next turn be rejected.
    this.appendToConversation(key, sessionId, {
      role: "user",
      text: COMPACTION_SEED_USER_TEXT,
      runId: seedRunId,
    });
    this.appendToConversation(key, sessionId, {
      role: "assistant",
      text: summary,
      runId: seedRunId,
    });

    this.logger.info("runtime.compactSession", {
      sessionKey: key,
      trigger,
      ok: true,
      tokensBefore: result.tokensBefore,
      tokensAfter: result.tokensAfter,
      entriesRemoved: result.entriesRemoved,
      compactionCount: result.compactionCount,
    });
    return { ok: true, compacted: true, summary };
  }

  onEvent(listener: RuntimeEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async wait(runId: string, options: { timeoutMs?: number } = {}): Promise<WaitResult> {
    return await this.runStore.waitForRun(runId, options);
  }

  setDefaultExecutor(executor: AttemptExecutor): void {
    this.attemptExecutor = executor;
  }

  /** Post-bind injection (executor must exist before the LLM strategy can be built). */
  setCompactionManager(manager: CompactionManager): void {
    this.compactionManager = manager;
  }

  /**
   * Compacts when context occupancy reaches the threshold (80%), or right after an answer cut off as `context-full`
   * (`shouldAutoCompact`).
   *
   * **The call site is the design.** It is only called right before `lifecycle.complete()` in
   * `executeRun`, because it is the only place where three conditions hold at once:
   *
   * 1. `contextOccupiedTokens` is settled — the input+cache tokens of the previous call are known
   *    only once the run ends.
   * 2. We are still inside the CommandLane task — the next user message is queued by the lane, so
   *    compaction and the next run **structurally** cannot race. No separate lock is needed.
   * 3. `run.completed` has not been emitted yet — on receiving that event, the gateway calls
   *    `unregisterRun`, which marks the run ended; later emits **reach no connection and are dropped**
   *    (formerly a broadcast-to-all-connections fallback). Notifying after completion means the
   *    compaction notice never reaches the user.
   *
   * The user has already received the full response text, so they do not feel the summary delay.
   *
   * A failure does not flip the run — the response was already delivered, so failing the run over a
   * compaction failure would do more harm. But it is not swallowed silently: the reason is logged and the
   * user gets a `compaction.failed` notice worded like a failed manual `/compact` (the same copy key), every
   * time it happens — the context stays full, and only the user can decide what to do about it.
   */
  private async maybeAutoCompact(
    record: RunRecord,
    occupiedTokens: number | undefined,
    model: string | undefined,
    cutOff: AttemptCutOff | undefined,
  ): Promise<void> {
    if (!this.compactionManager) return;
    const windowTokens = model === undefined ? undefined : this.resolveContextWindow?.(model);
    if (!shouldAutoCompact(occupiedTokens, windowTokens, cutOff)) return;

    try {
      const result = await this.compactConversation(record.sessionKey, record.sessionId, "auto");
      // A refusal already carries the sentence the manual path shows for it.
      if (!result.ok) {
        this.notifyAutoCompactFailed(record, result.reason);
        return;
      }
      // Only emit an event when compaction actually happened — "not needed" (ok:true·compacted:false)
      // is normal handling, not a compaction.
      if (!result.compacted) return;
      this.logger.info("runtime.autoCompact", {
        sessionKey: record.sessionKey,
        model,
        occupiedTokens,
        windowTokens,
        ...(cutOff !== undefined ? { cutOff } : {}),
      });
      this.emit(record, "compaction", { trigger: "auto", summary: result.summary });
    } catch (error) {
      this.notifyAutoCompactFailed(record, this.text.compactSummaryFailed(errorMessage(error)), errorMessage(error));
    }
  }

  /** Logs a failed auto-compaction and tells the run's audience; the conversation is left as it was. */
  private notifyAutoCompactFailed(record: RunRecord, message: string, error?: string): void {
    this.logger.warn("runtime.autoCompact.failed", {
      sessionKey: record.sessionKey,
      ...(error !== undefined ? { error } : { reason: message }),
    });
    this.emit(record, "notice", { kind: "compaction.failed", message, severity: "warning" });
  }

  /**
   * Emits an event.
   *
   * The generic enforces the stream/payload pairing at compile time — a typo in a stream name or a
   * payload shape mismatch is caught here. Previously both were `string`/`unknown`, so
   * nothing was caught.
   */
  private emit<S extends RuntimeStream>(record: RunRecord, stream: S, data: PayloadFor<S>): void {
    const event = {
      runId: record.runId,
      sessionId: record.sessionId,
      sessionKey: record.sessionKey,
      stream,
      at: nowIso(),
      data,
    } as RuntimeEvent;
    // One throwing listener must not cut the shared loop: later listeners still get the event and the
    // lifecycle transitions that emit here (complete/aborted/failed) still reach waiters and `after_run`.
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        this.logger.warn("runtime.listener_error", {
          stream,
          runId: record.runId,
          message: errorMessage(error),
        });
      }
    }
  }

  private resolveWaiters(record: RunRecord): void {
    this.runStore.resolveWaiters(record);
  }

  /**
   * The single transcript write choke point — every transcript write (from run-lifecycle.ts
   * and from inside this class) must converge here. `InMemoryRunStore` (pure state storage) and
   * `transcriptWriter` (disk persistence, fire-and-forget) are both updated. The conversation is named
   * explicitly: a run writes into the one it was accepted for, never into what its seat shows by then.
   * The seat key only says which project's folder the jsonl is in.
   */
  private appendToConversation(sessionKey: string, sessionId: string, entry: TranscriptEntryInput): void {
    // Load before the first write: appending first would leave memory holding only the new line.
    this.ensureTranscriptLoaded(sessionKey, sessionId);
    // Stamp the time once: memory and jsonl must hold the same `at`, or a reload differs from what was shown.
    const at = this.runStore.appendTranscript(sessionId, entry);
    this.transcriptWriter.append(sessionKey, sessionId, { ...entry, at } as TranscriptEntry);
    if (entry.role === "user" && !isCompactionSeedRunId(entry.runId)) {
      // Fill an empty picker line from the conversation's first user line, not from this new line: a
      // conversation carried over without a preview would otherwise show whatever was said first afterwards.
      this.sessionStore.notePreview(sessionKey, sessionId, conversationPreview(this.transcriptOfConversation(sessionKey, sessionId)));
    }
  }

  /** A line of a run: into its conversation, stamped with the channel the run came in on. */
  private appendForRun(record: RunRecord, entry: TranscriptEntryInput): void {
    const stamped = record.channel !== undefined && entry.role !== "tool" ? { ...entry, channel: record.channel } : entry;
    this.appendToConversation(record.sessionKey, record.sessionId, stamped);
  }

  /** The single read of the transcript the seat shows — every reader goes through here so none skips the load. */
  private transcriptOf(sessionKey: string): TranscriptEntry[] {
    const session = this.sessionStore.getSession(sessionKey);
    return session ? this.transcriptOfConversation(sessionKey, session.sessionId) : [];
  }

  private transcriptOfConversation(sessionKey: string, sessionId: string): TranscriptEntry[] {
    this.ensureTranscriptLoaded(sessionKey, sessionId);
    return this.runStore.getSessionTranscript(sessionId);
  }

  /**
   * Fills memory from the conversation's jsonl the first time this process touches it (after a Gateway
   * restart, or when a seat first shows a conversation this process has not read).
   *
   * Two loads of one conversation cannot interleave: the check, the synchronous file read, and the fill
   * have no await between them. Compaction is in place on the same id, so only the part from the last
   * compaction seed is kept; the load reaches back into rotated backups when that seed was rotated out. Clearing memory does not reset the loaded mark — compaction clears and then
   * seeds, and must not pull the old record back.
   */
  private ensureTranscriptLoaded(sessionKey: string, sessionId: string): void {
    if (this.loadedTranscripts.has(sessionId)) return;
    const record = this.transcriptWriter.load(sessionKey, sessionId);
    const entries = sliceFromLastCompactionSeed(record.entries);
    this.runStore.replaceSessionTranscript(sessionId, entries);
    if (record.newerLines > 0) this.newerLinesByConversation.set(sessionId, record.newerLines);
    this.loadedTranscripts.add(sessionId);
  }

  /**
   * The conversation's lines a run's attempt renders — the most recent turns, the tool lines of the older ones among
   * them as traces (T-2022), with only the most recent of the lines sponge recorded (T-1934). `pastToolLines: "trace"`
   * (cron, T-2020) makes the tool lines of every other run traces, and `pastRunLimit` (cron, T-2153) narrows the turn
   * window (`historyWindowFor`). The attempt's history and the compaction manager both read this, so the two see the
   * same lines.
   */
  private windowedHistory(
    sessionKey: string,
    sessionId: string,
    run: {
      readonly runId: string;
      readonly pastToolLines: "trace" | undefined;
      readonly pastRunLimit: number | undefined;
    },
  ): readonly HistoryLine[] {
    const window = historyWindowFor({ limit: this.historyLimit, step: this.historyStep }, run.pastRunLimit);
    // The trace boundary counts the conversation's turns, so it is set before the window cuts them.
    const transcript = this.transcriptOfConversation(sessionKey, sessionId);
    const lines = olderToolLinesAsTraces(transcript, this.wholeToolTurns, window);
    const turns = keepRecentTurns(lines, window.limit, window.step);
    const kept = keepRecentRecordedLines(turns, this.recordedLineLimit, this.recordedLineStep);
    return run.pastToolLines === "trace" ? pastToolLinesAsTraces(kept, run.runId) : kept;
  }

  /**
   * A line from outside a run, written **after the work already in its conversation's lane** — a run in
   * progress and the runs queued behind it. Written at once, it would land between a running run's user line
   * and its reply, and that run's tool lines would fold into it (T-229, T-1531).
   *
   * The conversation is the one the seat shows when the line arrives; its lane orders the line after that
   * conversation's runs. No run is created: no events, no lifecycle, no model call. A failed write rejects,
   * and the lane goes on with its next task.
   */
  private appendAfterLaneWork(sessionKey: StoreSessionKey, entry: TranscriptEntryInput): Promise<void> {
    const sessionId = this.sessionStore.getOrCreateSession(sessionKey).sessionId;
    return this.commandLanes.enqueue(sessionId, async () => {
      this.appendToConversation(sessionKey, sessionId, entry);
    });
  }

  /** `chat.inject` (assistant) and the `send` mirror — after the conversation's lane work (`appendAfterLaneWork`). */
  appendAssistantMessage(sessionKey: StoreSessionKey, text: string, meta?: AssistantMessageMeta): Promise<void> {
    const syntheticRunId = meta?.idempotencyKey ?? `gateway-send-${Date.now()}`;
    return this.appendAfterLaneWork(sessionKey, {
      role: "assistant",
      text,
      runId: syntheticRunId,
      model: meta?.model,
    });
  }

  /**
   * Text that reached the conversation from outside a run (a scheduled run's result, T-229), as an assistant
   * line after the conversation's lane work (`appendAfterLaneWork`). A failed write is also logged here.
   */
  appendAfterSessionWork(sessionKey: StoreSessionKey, text: string, runId: string): Promise<void> {
    return this.appendAfterLaneWork(sessionKey, { role: "assistant", text, runId }).catch((error: unknown) => {
      this.logger.warn("runtime.append_after_session_work.failed", {
        sessionKey,
        runId,
        error: errorMessage(error),
      });
      throw error;
    });
  }

  /** `chat.inject` (user) — after the conversation's lane work (`appendAfterLaneWork`). */
  appendUserMessage(sessionKey: StoreSessionKey, text: string): Promise<void> {
    const syntheticRunId = `${INJECTED_USER_RUN_ID_PREFIX}${Date.now()}`;
    return this.appendAfterLaneWork(sessionKey, {
      role: "user",
      text,
      runId: syntheticRunId,
    });
  }

  /**
   * Widens the caller's single model into a fallback candidate chain.
   *
   * Every run path (CLI chat.send · Telegram auto-reply · cron jobs) passes through this point, so
   * it expands once here. If the caller already specified several, that intent is respected.
   */
  private async resolveCandidates(
    models: string[] | undefined,
    configPreferred?: string,
  ): Promise<string[]> {
    const requested = Array.isArray(models) && models.length > 0 ? models : ["default"];
    if (requested.length > 1 || !this.listModelProfileIds) return requested;
    try {
      const available = await this.listModelProfileIds();
      const fallbacks = this.listFallbackProfileIds ? await this.listFallbackProfileIds() : [];
      // "default" is only a sentinel for provider routing (ProviderRouter), not a real model name —
      // passing it literally into the chain would send an invalid model name to the provider executor.
      // If configPreferred (the injected actual defaultModel id) exists, it is placed at the head so it is
      // not pushed out by the top-3 cut. Without it, there is no head (the previous behavior).
      const preferred = requested[0] === "default" ? configPreferred : requested[0];
      return buildCandidateChain(preferred, available, MAX_CANDIDATES, fallbacks);
    } catch (error) {
      // A catalog lookup failure does not block the run — it proceeds with only the requested model.
      this.logger.warn("agent.run.candidate_chain_failed", {
        reason: errorMessage(error),
      });
      return requested;
    }
  }

  /**
   * The bytes of the run's pictures, read once so every attempt sends the same ones. One that cannot be read is left
   * out: the user is told here, and the model through `unread` (`unseenPicturesNote`).
   */
  private async readPictures(
    record: RunRecord,
    refs: readonly TurnPictureRef[],
  ): Promise<{ readonly pictures: readonly TurnPicture[]; readonly unread: number }> {
    if (refs.length === 0) return { pictures: [], unread: 0 };
    const read = await Promise.all(
      refs.map(async (ref): Promise<TurnPicture | undefined> => {
        try {
          const picture = await this.turnPictures?.read(record.sessionKey, ref);
          if (picture !== undefined) return { ...picture, ref };
          this.logger.warn("agent.run.picture_unreadable", { runId: record.runId, pictureId: ref.id, reason: "not_found" });
        } catch (error) {
          this.logger.warn("agent.run.picture_unreadable", {
            runId: record.runId,
            pictureId: ref.id,
            reason: errorMessage(error),
          });
        }
        return undefined;
      }),
    );
    const pictures = read.filter((picture) => picture !== undefined);
    const unread = refs.length - pictures.length;
    if (unread > 0) {
      this.emit(record, "notice", { kind: "pictures.unreadable", message: this.text.picturesUnreadable, severity: "warning" });
    }
    return { pictures, unread };
  }

  /**
   * The PDF that came with the run, read once like the pictures; `undefined` when none came, `"unreadable"` when it could
   * not be read. The user is told of the latter here, the model through `unseenPdfNote`. The log names no file.
   */
  private async readPdf(record: RunRecord, file: ReceivedFile | undefined): Promise<TurnPdf | "unreadable" | undefined> {
    if (file?.pdf === undefined) return undefined;
    let reason = "not_found";
    try {
      const bytes = await this.receivedFiles?.read(record.sessionKey, file.pdf);
      if (bytes !== undefined) return { data: Buffer.from(bytes).toString("base64"), size: bytes.byteLength };
    } catch (error) {
      reason = errorCode(error) ?? "unknown";
    }
    this.logger.warn("agent.run.pdf_unreadable", { runId: record.runId, reason });
    this.emit(record, "notice", { kind: "pdf.unreadable", message: this.text.pdfUnreadable, severity: "warning" });
    return "unreadable";
  }

  /**
   * Tells the conversation once that another model answers in place of `primary` (the model this run was meant for),
   * and once when `primary` answers again (T-2403). Called only for the attempt whose answer the run completes with:
   * a candidate that fails too never answered. A run skips a cooled-down default without trying it, so the reason may
   * come from the failure that started the cooldown instead of this run's own `failures`.
   */
  private announceAnsweringModel(
    record: RunRecord,
    primary: string,
    model: string,
    failures: readonly { model: string; reason: string }[],
  ): void {
    const told = this.substituteTold.get(record.sessionId);
    if (model === primary) {
      this.substituteTold.delete(record.sessionId);
      // Told of another model: the user changed the model since, so nothing came back.
      if (told === primary) {
        this.emit(record, "notice", { kind: "model.restored", message: this.text.modelRestored(model), severity: "info" });
      }
      return;
    }
    if (told === primary) return;
    this.substituteTold.set(record.sessionId, primary);
    const reason =
      failures.find((failure) => failure.model === primary)?.reason ??
      this.profileStore?.getState(primary).lastFailureReason;
    const substituted = this.text.modelSubstituted(primary, model, reason);
    this.emit(record, "notice", {
      kind: "model.substituted",
      message: reason === "auth" ? `${substituted}\n${this.text.authRefused(authFailureOf(primary, this.isSecretStored))}` : substituted,
      severity: "warning",
    });
  }

  /**
   * The run moves on to the next candidate: always logged, and the user is told why. Not told when the conversation
   * already knows this model is being replaced and the attempt put nothing on screen — the same line would come back
   * whenever the cooldown ends, or on every answer for a model picked with `/model` (T-2403). An attempt that did show
   * something is explained every time, since what it wrote disappears.
   */
  private announceFailover(
    record: RunRecord,
    failed: { readonly attempt: number; readonly model: string; readonly reason: string; readonly shown: boolean },
    primary: string | undefined,
  ): void {
    const alreadyTold = primary !== undefined && this.substituteTold.get(record.sessionId) === primary;
    if (failed.shown || !alreadyTold) {
      this.emit(record, "notice", { kind: "failover", message: this.text.failover(failed.model, failed.reason) });
    }
    this.logger.info("agent.run.failover", {
      runId: record.runId,
      fromModel: failed.model,
      reason: failed.reason,
      attempt: failed.attempt,
    });
  }

  private async executeRun(
    record: RunRecord,
    params: RuntimeRunParams & { sessionId: string; sessionKey: string; catchUp?: string },
  ): Promise<void> {
    // Which lines of the conversation every attempt and compaction of this run reads (T-1920).
    const historyRun = {
      runId: record.runId,
      pastToolLines: params.pastToolLines,
      pastRunLimit: params.pastRunLimit,
    };
    // preferred has two kinds:
    //  - explicit: model the caller picked via `/model` → pinned to attempt 1, ignoring cooldown (#169).
    //  - config:   the defaultModel id used when the caller picked none ("default") → pinned to attempt 1,
    //              but yields if that model is in cooldown (pinDuringCooldown: false).
    // failover recomputes candidates every run, so neither kind becomes sticky to the session.
    const explicitPreferred =
      Array.isArray(params.models) && params.models.length > 0 && params.models[0] !== "default"
        ? params.models[0]
        : undefined;
    let configPreferred: string | undefined;
    if (!explicitPreferred && this.resolveDefaultModelId) {
      try {
        configPreferred = await this.resolveDefaultModelId();
      } catch (error) {
        this.logger.warn("agent.run.default_model_resolve_failed", {
          reason: errorMessage(error),
        });
      }
    }

    const rawModels = await this.resolveCandidates(params.models, configPreferred);
    const models = !this.profileStore
      ? rawModels
      : explicitPreferred
        ? this.profileStore.sortByAvailability(rawModels, explicitPreferred)
        : configPreferred
          ? this.profileStore.sortByAvailability(rawModels, configPreferred, { pinDuringCooldown: false })
          : this.profileStore.sortByAvailability(rawModels, undefined);
    const maxAttempts = params.maxAttempts ?? models.length;
    // The one model this run was meant for (T-2403). None when the caller listed several (its own order), or when the
    // chain does not hold the name (the catalog lookup failed and the run goes on as "default").
    const intended = params.models !== undefined && params.models.length > 1 ? undefined : explicitPreferred ?? configPreferred;
    const primary = intended !== undefined && models.includes(intended) ? intended : undefined;
    if (isTerminalRunStatus(record.status)) {
      return;
    }
    try {
    await this.lifecycle.started(record);
    const { pictures, unread: unreadPictures } = await this.readPictures(record, params.pictures ?? []);
    const pdf = await this.readPdf(record, params.receivedFile);

    // Per-candidate failure reasons — used in the terminal message summary when all candidates are exhausted.
    const failures: { model: string; reason: string }[] = [];
    // Tools started in this run, by call id, until their result comes; each is recorded as it ends (T-1208).
    const startedTools = new Map<string, { toolName: string; args: unknown; attempt: number; model: string }>();
    // Tools each attempt started, kept after their result: a cut-off answer moves on to the next candidate only
    // from an attempt that ran none (T-1266). `startedTools` cannot answer that — it forgets a tool once it ends.
    const toolsStartedByAttempt = new Map<number, number>();
    // Every call id this run started, kept after its result: a result under a known id is that call's, however
    // late; only an id never started (the MCP server's, on claudecode) is matched by name and input.
    const toolIdsSeen = new Set<string>();
    // A tool result came for a call this run never saw start: a tool ran, though nothing was counted (T-1974).
    let sawUnknownToolResult = false;
    // Stream calls already recorded from the MCP server's result (T-1933): the CLI stream's own result for them,
    // which follows, is neither recorded nor shown again.
    const answeredFromMcp = new Set<string>();
    // When an attempt ends, its tools still without a result are recorded with an empty one and why the attempt
    // ended (T-1275), so the next turn reads them as cut off rather than as tools that printed nothing. A tool cut
    // off by a timeout or a dead process may already have had its side effect, so it must reach the next turn and
    // the failover carryover. A result arriving after this finds no entry and is not recorded twice.
    const recordUnfinishedTools = (attempt: number, why: ToolCutOff): void => {
      for (const [toolUseId, started] of startedTools) {
        if (started.attempt !== attempt) continue;
        startedTools.delete(toolUseId);
        this.lifecycle.toolResult(record, {
          attempt,
          model: started.model,
          toolCall: { name: started.toolName, input: started.args, result: "" },
          cutOff: why,
        });
      }
    };

    for (let index = 0; index < maxAttempts; index += 1) {
      if (record.abortController.signal.aborted) {
        await this.lifecycle.aborted(record, { reason: normalizeAbortReason(record.abortReason ?? "aborted") });
        return;
      }
      const model = models[Math.min(index, models.length - 1)] ?? "default";
      const attempt = index + 1;
      record.attempts = attempt;
      record.modelTrace.push(model);
      this.lifecycle.attemptStarted(record, { attempt, model });
      // The span a sleep must overlap to excuse this attempt's failure from a cooldown (T-1279).
      const attemptStartMs = this.wake?.nowMs();

      // Preparation (model ref, history read, parameters) is sponge's own work: an exception here is an internal
      // error, not a model failure — it must not reach classifyError/markFailure (no cooldown is written, and the
      // same throw is not repeated on every candidate).
      // Why this attempt's last call did not get the pictures; the user hears of it only if that call answers.
      let picturesUnseen: PicturesUnseenReason | undefined;
      let pdfUnseen: PdfUnsentReason | undefined;
      // Whether this attempt put anything on the user's screen (text, thinking, a tool line).
      let shown = false;
      let view: HistoryView;
      let attemptParams: AttemptControlParams;
      try {
        const { provider } = normalizeModelRef(model);
        // Decided per attempt: failover may move the next attempt to a provider that names tools differently.
        view = historyViewFor(provider, record.channel, this.toolOutputReadable);
        const window = this.windowedHistory(record.sessionKey, record.sessionId, historyRun);
        attemptParams = {
          runId: record.runId,
          sessionId: record.sessionId,
          attempt,
          provider,
          model,
          // The carryover lists what this run's earlier attempts recorded — the record is the one source (T-1208).
          turn: composeTurn({
            said: record.message,
            ...(params.receivedFile !== undefined ? { receivedFile: receivedFileNote(params.receivedFile, view.toolName) } : {}),
            ...(params.catchUp !== undefined ? { catchUp: params.catchUp } : {}),
            carryover: buildFailoverCarryoverNotice(
              toolCallsOfRun(this.transcriptOfConversation(record.sessionKey, record.sessionId), record.runId),
              view.toolName,
            ),
            ...(unreadPictures > 0 ? { unseenPictures: unseenPicturesNote(unreadPictures) } : {}),
            ...(pdf === "unreadable" ? { unseenPdf: unseenPdfNote("unreadable") } : {}),
          }),
          ...(pdf !== undefined && pdf !== "unreadable"
            ? {
                pdf,
                ...(params.receivedFile !== undefined ? { pdfFileId: params.receivedFile.id } : {}),
                onPdfUnseen: (reason: PdfUnsentReason) => {
                  pdfUnseen = reason;
                },
              }
            : {}),
          ...(pictures.length > 0
            ? {
                pictures,
                onPicturesUnseen: (reason: PicturesUnseenReason) => {
                  picturesUnseen = reason;
                },
              }
            : {}),
          sessionKey: record.sessionKey,
          runAttempt: params.runAttempt ?? this.attemptExecutor,
          ...(params.runDate !== undefined ? { runDate: params.runDate } : {}),
          // Ends before this turn: the run's own lines are left out until it answers (T-1224).
          history: buildHistoryMessages(window, record.runId, view),
          // Emit streaming events through the runtime event bus so gateway can broadcast them.
          onChunk: (text: string) => {
            shown = true;
            this.emit(record, "chunk", { delta: text });
          },
          onToolCall: (toolUseId: string, toolName: string, args: unknown) => {
            startedTools.set(toolUseId, { toolName, args, attempt, model });
            toolIdsSeen.add(toolUseId);
            toolsStartedByAttempt.set(attempt, (toolsStartedByAttempt.get(attempt) ?? 0) + 1);
            shown = true;
            this.emit(record, "tool.start", { toolUseId, toolName, args });
          },
          // A tool is recorded the moment it ends, so an attempt that is aborted, times out or throws afterwards
          // still leaves what it executed in the record for the next turn (T-1208).
          // Returns the recorded line's `tool_output` reference, so the tool executor can cut the result for the
          // model (T-1933). On claudecode a sponge tool runs at the MCP server under an id the CLI stream never
          // used; that result is matched to the run's first unanswered stream call with the same name and input
          // (`stableKey`, the cron pre-check's rule for refusals) and recorded under the stream's id, so the line
          // holds the whole result and the reference exists before the model reads the cut one. The stream's own
          // result for that call comes later and is skipped. With no such call the MCP result is left alone
          // (logged): the stream's result is then recorded as before.
          onToolResult: (toolUseId, result, isError, call) => {
            if (answeredFromMcp.delete(toolUseId)) return undefined;
            let id = toolUseId;
            if (!toolIdsSeen.has(toolUseId)) sawUnknownToolResult = true;
            if (!toolIdsSeen.has(toolUseId) && call !== undefined) {
              const matched = firstUnansweredMatch(startedTools, call);
              if (matched === undefined) {
                this.logger.warn("agent.run.tool_result_unmatched", { runId: record.runId, toolName: call.name });
                return undefined;
              }
              id = matched;
              answeredFromMcp.add(id);
            }
            const started = startedTools.get(id);
            let ref: string | undefined;
            if (started) {
              startedTools.delete(id);
              ref = this.lifecycle.toolResult(record, {
                attempt: started.attempt,
                model: started.model,
                toolCall: { name: started.toolName, input: started.args, result },
              });
            }
            this.emit(record, "tool.done", { toolUseId: id, result, isError });
            return ref;
          },
          onThinkingBlock: (text: string) => {
            shown = true;
            this.emit(record, "thinking", { delta: text });
          },
          // Lower layers (session-executor etc.) cannot call emit directly — it is private.
          // Captures record in a closure and passes it down, as the four existing callbacks do.
          onNotice: (kind: string, message: string, options?: NoticeOptions) => {
            this.emit(record, "notice", { kind, message, ...options });
          },
          // The debug line is written from what the provider reports it sent, not from the inputs here:
          // the system context is assembled further down and compaction may replace the history. The writer
          // alone decides whether debug recording is on and drops a line that holds a credential.
          onPromptSent: (sent: SentPrompt) => {
            this.transcriptWriter.appendDebugPrompt(record.sessionKey, record.sessionId, {
              runId: record.runId,
              attempt,
              model,
              provider,
              sent,
              at: nowIso(),
            });
          },
        };
      } catch (error) {
        recordUnfinishedTools(attempt, "error");
        const reason = errorMessage(error);
        this.logger.error("agent.run.internal_error", {
          runId: record.runId,
          sessionKey: record.sessionKey,
          attempt,
          model,
          reason,
        });
        await this.lifecycle.failed(record, { message: `internal: ${reason}`, extra: { attempt, model } });
        return;
      }

      let step;
      try {
        if (this.compactionManager) {
          const getMessages = (): ContextEntry[] =>
            buildContextEntries(this.windowedHistory(record.sessionKey, record.sessionId, historyRun), record.runId, view);
          // The fallback pruning measures against this attempt's model window; unknown leaves the fixed one.
          const contextWindowTokens = this.resolveContextWindow?.(model);
          step = await this.compactionManager.runWithCompaction(
            { sessionId: record.sessionId, sessionKey: record.sessionKey },
            getMessages,
            (messages) => {
              // The compaction retry is a new call: what an earlier one missed does not describe its answer.
              picturesUnseen = undefined;
              pdfUnseen = undefined;
              return this.attemptController.execute(record, {
                ...attemptParams,
                historyOverride: messages.map((m) => ({
                  role: m.role,
                  content: typeof m.content === "string" ? m.content : JSON.stringify(m.content),
                })),
              });
            },
            "overflow",
            // Aborting the run also cuts a summary call in flight; the next attempt then ends as aborted.
            {
              signal: record.abortController.signal,
              ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
            },
          );
        } else {
          step = await this.attemptController.execute(record, attemptParams);
        }
      } catch (error) {
        // Before any finish below: once the run is finished, a tool line is no longer written.
        recordUnfinishedTools(attempt, toolCutOffOf(error, record.abortReason));
        // User-initiated abort (not timeout): terminate immediately without fallback
        if (isAbortError(error) && !isTimeoutError(error)) {
          await this.lifecycle.aborted(record, { reason: normalizeAbortReason(error.abortReason), extra: { attempt, model } });
          return;
        }
        // Once the run was aborted — by the user or by its own timeout — whatever the attempt threw is the abort's
        // consequence, not a failure to fail over from — e.g. an overflow retry whose summary call the abort cut
        // short then finds nothing left to prune and throws a compaction failure instead of reaching the next
        // attempt. The run ends with the reason its signal carried (T-1809).
        if (record.abortReason !== null) {
          await this.lifecycle.aborted(record, { reason: normalizeAbortReason(record.abortReason), extra: { attempt, model } });
          return;
        }
        const message = errorMessage(error);
        const failoverReason = classifyError(error);
        this.lifecycle.attemptErrored(record, { attempt, model, message, reason: failoverReason });
        // A failure that says nothing about the model skips only the cooldown; the failover and the error
        // report below proceed as for any failure. Four cases: a failure around a sleep (T-1279), one that
        // comes from the conversation — a context overflow, or a compaction failure (the summary call failed or
        // could not shrink the history) — a connection that was never made (T-1973), and an answer stopped for text
        // shaped like a key (T-2267: the next message must not quietly go to another model). The cooldown record is per
        // model, so it would divert other projects' chats to the next model meanwhile (T-1300); after a network
        // failure only the first model would carry one, and the next run would skip the default model.
        const excused =
          this.wake !== undefined && attemptStartMs !== undefined ? wakeExcusesFailure(this.wake, attemptStartMs) : null;
        const conversationFault = failoverReason === "context_overflow" || error instanceof CompactionFailureError;
        if (excused !== null) {
          this.logger.info("agent.run.cooldown_skipped", {
            runId: record.runId,
            model,
            reason: failoverReason,
            sleptMs: Math.round(excused.sleptMs),
            awakeSinceWakeMs: Number.isFinite(excused.awakeSinceWakeMs) ? Math.round(excused.awakeSinceWakeMs) : null,
          });
        } else if (conversationFault) {
          this.logger.info("agent.run.cooldown_skipped", {
            runId: record.runId,
            model,
            reason: failoverReason,
            cause: error instanceof CompactionFailureError ? "compaction_failure" : "context_overflow",
          });
        } else if (
          failoverReason === "network" ||
          failoverReason === "credential_in_answer" ||
          failoverReason === "key_unreadable"
        ) {
          this.logger.info("agent.run.cooldown_skipped", {
            runId: record.runId,
            model,
            reason: failoverReason,
            cause: failoverReason,
          });
        } else if (model !== undefined) {
          this.profileStore?.markFailure(model, failoverReason);
        }
        failures.push({ model, reason: failoverReason });
        const decision = decideNextAttempt({
          failoverReason,
          attempt,
          maxAttempts,
          candidateCount: models.length,
          failedProvider: normalizeModelRef(model).provider,
          remainingProviders: models.slice(index + 1).map((m) => normalizeModelRef(m).provider),
        });
        if (decision.action === "finish_error") {
          // Over every attempt of the run: a tool an earlier candidate called has had its effect all the same.
          const toolsUsed = toolIdsSeen.size > 0 || sawUnknownToolResult;
          const extra = { attempt, model, errorKind: failoverReason, toolsUsed };
          // What ended the run is the connection, not the last model: one sentence, whatever failed before it. A refused
          // key or login says what to fix first; how the candidates before it failed may follow. Either way the
          // provider's own message stays in the `agent.run.attempt_error` log. An answer stopped for text shaped like a
          // key names the pattern alone, whatever failed before it.
          const authRefused = failoverReason === "auth" ? this.text.authRefused(authFailureOf(model, this.isSecretStored)) : undefined;
          const credentialStop =
            error instanceof CredentialDetectedError ? this.text.credentialInAnswer(error.patternName) : undefined;
          const failure = authFailureOf(model, this.isSecretStored);
          const keyUnreadable =
            failoverReason === "key_unreadable"
              ? this.text.keyUnreadable(failure.kind === "unknown" ? "API" : failure.provider)
              : undefined;
          const ownMessage =
            failoverReason === "network" ? this.text.networkUnreachable : credentialStop ?? keyUnreadable ?? authRefused;
          if (decision.reason === "attempts_exhausted") {
            // When several candidates died, summarize the attempt history. With a single candidate,
            // buildExhaustionMessage returns "" and the provider's original message is used as is.
            this.logger.warn("agent.run.candidates_exhausted", {
              runId: record.runId,
              trace: record.modelTrace.slice(),
              lastReason: failoverReason,
            });
            const summary = buildExhaustionMessage(failures, this.locale);
            await this.lifecycle.failed(record, {
              message: authRefused !== undefined && summary ? `${authRefused}\n${summary}` : ownMessage ?? (summary || message),
              extra,
            });
          } else {
            await this.lifecycle.failed(record, { message: ownMessage ?? message, extra });
          }
          return;
        }
        // Switch to the next candidate — tell the user in real time why it is being demoted.
        this.announceFailover(record, { attempt, model, reason: failoverReason, shown }, primary);
        continue;
      }
      // An attempt that returned normally has reported every tool it ran; one left over means the executor broke
      // that contract, so the tool is recorded as cut off by an error rather than as one that printed nothing.
      recordUnfinishedTools(attempt, "error");

      // An empty or unfinished answer from an attempt that ran no tool goes to the next candidate (T-1266). It
      // takes the same steps as a thrown failover so every consumer sees one shape of "moved on" with the same
      // runId; unlike it, no cooldown and no markSucceeded — the answer's shape is not the model's health. The cut-off
      // text is not written: the next attempt's answer is this run's answer.
      const cutOff = step.cutOff;
      if (
        cutOff !== undefined &&
        shouldFailOverCutOff({ cutOff, toolsStarted: toolsStartedByAttempt.get(attempt) ?? 0, attempt, maxAttempts })
      ) {
        const reason = cutOff;
        this.lifecycle.attemptErrored(record, { attempt, model, message: `answer cut off: ${reason}`, reason });
        failures.push({ model, reason });
        this.announceFailover(record, { attempt, model, reason, shown }, primary);
        continue;
      }

      if (step.assistantText.trim().length > 0) {
        this.lifecycle.assistantMessage(record, {
          attempt,
          model,
          text: step.assistantText,
          lastTextStart: step.lastTextStart,
        });
      }

      if (model !== undefined) {
        this.profileStore?.markSucceeded(model);
      }
      // An empty answer is no answer: neither model can be said to answer.
      if (primary !== undefined && step.cutOff !== "empty") {
        this.announceAnsweringModel(record, primary, model, failures);
      }
      if (step.cutOff) {
        // The run still completes with what it has; without this line the user would take a cut-off
        // answer for the whole one.
        this.emit(record, "notice", {
          kind: "answer-cut-off",
          message: this.text.answerCutOff[step.cutOff],
          severity: "warning",
        });
      }
      if (picturesUnseen !== undefined) {
        const message = picturesUnseen === "model-takes-none" ? this.text.picturesUnseen(model) : this.text.picturesNotDelivered(model);
        this.emit(record, "notice", { kind: "pictures.unseen", message, severity: "warning" });
      }
      if (pdfUnseen !== undefined) {
        const message =
          pdfUnseen === "left-to-tool" ? this.text.pdfLeftToTool(model)
          : pdfUnseen === "model-takes-none" ? this.text.pdfUnseen(model)
          : this.text.pdfNotRead(model);
        this.emit(record, "notice", { kind: "pdf.unseen", message, severity: "warning" });
      }
      if (step.usage && !this.lifecycle.isStale(record)) {
        // Best-effort usage metering; swallow to prevent a metering failure from failing the run.
        void Promise.resolve(
          this.sessionStore.recordRunUsage(record.sessionKey, record.sessionId, step.usage)
        ).catch((err: unknown) => {
          this.logger.warn("agent.usage_record_failed", {
            runId: record.runId,
            sessionKey: record.sessionKey,
            error: errorMessage(err),
          });
        });
      }
      // Auto-compaction happens here — the assistant response has already been fully streamed,
      // `lifecycle.complete` has not yet fired, and we still hold this session's
      // CommandLane. This is the only point where all three conditions hold at once.
      // See the `maybeAutoCompact` comment for the detailed reasons.
      await this.maybeAutoCompact(record, step.usage?.contextOccupiedTokens, model, step.cutOff);
      await this.lifecycle.complete(record, {
        attempt,
        model,
        text: step.assistantText,
        lastTextStart: step.lastTextStart,
        contextOccupiedTokens: step.usage?.contextOccupiedTokens,
        cutOff: step.cutOff,
        // Also for an empty answer, unlike the notice: this names the model that ran, not one that answered.
        substituted: primary !== undefined && model !== primary,
        // The answering attempt's values, the same source the session totals add (T-1871).
        cacheReadTokens: step.usage?.cacheReadTokens,
        cacheWriteTokens: step.usage?.cacheWriteTokens,
      });
      return;
    }

    await this.lifecycle.failed(record, { message: "max attempts exhausted" });
    } finally {
      // Safety net: guarantee terminal event emission even on unexpected exit.
      // Checked here so a normal end leaves no finish-after-finish warning; the lifecycle would ignore it anyway.
      if (!isTerminalRunStatus(record.status)) {
        void this.lifecycle.failed(record, { message: "run ended without terminal status (safety net)" });
      }
    }
  }

  private clearRunTimeout(record: RunRecord): void {
    if (record.timeoutHandle === null) {
      return;
    }
    record.timeoutHandle();
    record.timeoutHandle = null;
  }
}

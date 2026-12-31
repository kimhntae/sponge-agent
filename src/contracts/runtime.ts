/**
 * Stable interfaces for the runtime and agent service layers.
 *
 * Defined in contracts/ so that adapters (gateway, channels) can depend on
 * these shapes without importing concrete app-layer classes.
 *
 * All types are structural (duck-typed) to keep contracts/ free of imports
 * from app/ — TypeScript's structural typing ensures compatibility.
 */
import type { Static } from "@sinclair/typebox";
import type { StoreSessionKey } from "./routing/store-session-key.js";
import type { TranscriptEntrySchema } from "./sessions/transcript-entry.js";
import type { ClosedSessionSnapshot } from "./sessions/closed-session.js";
import type { SessionTrust } from "./projects/context.js";
import type { RuntimeEvent } from "./runtime-events.js";
import type { ReceivedFile } from "./sessions/received-file.js";
import type { TurnPictureRef } from "./sessions/turn-picture.js";

// ---------------------------------------------------------------------------
// RunStoreLike — minimal surface of InMemoryRunStore that adapters need
// ---------------------------------------------------------------------------

export interface RunStoreLike {
  /** A run the seat started is unfinished (its events reach this seat's windows). */
  hasActiveRunForSession(sessionKey: string): boolean;
  getActiveRunIdForSession(sessionKey: string): string | null;
  /** Every unfinished run this seat started — the one answering and the ones queued behind it. */
  getActiveRunIdsForSession(sessionKey: string): string[];
  /** A run in this conversation is unfinished, from whichever seat started it — what busy and `/stop` mean. */
  hasActiveRunForConversation(sessionId: string): boolean;
  getActiveRunIdForConversation(sessionId: string): string | null;
  /** The channel of the seat that started the run (what `run.started` carries); undefined when unknown or unlabeled. */
  getRunChannel(runId: string): string | undefined;
}

// ---------------------------------------------------------------------------
// RuntimeLike — minimal surface of SpongeAgentRuntime for adapters/gateway
// ---------------------------------------------------------------------------

export type RuntimeRunParams = {
  runId?: string;
  projectId?: string;
  sessionKey?: string;
  message: string;
  /** The channel the message came in on; stamped on the run's transcript lines (`cli`, `telegram`). */
  channel?: string;
  /**
   * The seat enters its conversation with this run (a channel that has no separate attach step, such as
   * Telegram): with the seat's trust it may attach to — or move to — the owner's latest conversation before
   * the run is accepted. A run without it never moves a seat and never starts an owner conversation.
   * `redraws: false` marks a seat that cannot show the turns another channel wrote (Telegram): the run then
   * tells the model to recap them before answering. Absent means the seat redraws history itself.
   */
  seat?: { readonly trust: SessionTrust; readonly pinned: boolean; readonly redraws?: boolean };
  models?: string[];
  maxAttempts?: number;
  timeoutMs?: number;
};

export type RuntimeRunResult = {
  runId: string;
  acceptedAt: string;
  sessionId: string;
  sessionKey: string;
};

/**
 * Result of aborting a run, also the `agent.abort` wire response (`AgentAbortPayload`). A known run answers with
 * its end status: the one it already reached, or `aborted` when this call ended it.
 */
export type RuntimeAbortResult =
  | { runId: string; status: "not_found"; aborted: false }
  | { runId: string; status: TerminalRunStatus; aborted: boolean; reason?: string };

export type SessionUsageShape = {
  totalRuns: number;
  completedRuns: number;
  failedRuns: number;
  toolCalls: number;
  assistantMessages: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheReadTokens: number;
  totalCacheWriteTokens: number;
  lastModel?: string;
};

export type SessionSnapshotShape = {
  sessionId: string;
  key: string;
  createdAt: string;
  updatedAt: string;
  lastRunId: string | null;
  usage: SessionUsageShape;
};

/** Derived from the jsonl line schema, so what the runtime writes and what the loader accepts are one shape. */
export type TranscriptEntryShape = Static<typeof TranscriptEntrySchema>;

/**
 * The status of a run record. `RunRecord` is already `accepted` at creation, so `pending` does
 * not exist; while executing, the status is `streaming`, not `running`. Only `run-lifecycle.ts`
 * causes transitions.
 *
 * ⚠️ **The record status and the outward-facing name differ** — a normal finish is `complete` as
 * `record.status`, `run.completed` as an event name, and `completed` as the `status` of the
 * `after_run` hook. Code that compares end states must first check which place's value it uses.
 */
export type RunStatus = "accepted" | "streaming" | "complete" | "error" | "aborted";

/** The statuses a run cannot leave. A snapshot exists only for these. */
export type TerminalRunStatus = "complete" | "error" | "aborted";

/** Status of a conversation history read, shared by `getChatHistory` and the `chat.history` wire response. */
export type ChatHistoryStatus = "ok" | "not_found";

type RunSnapshotFields = {
  runId: string;
  sessionId: string;
  sessionKey: string;
  acceptedAt: string;
  startedAt: string | null;
  completedAt: string | null;
  attempts: number;
  modelTrace: string[];
  result: { text: string; attempt: number; model: string } | null;
  error: string | null;
  abortReason: string | null;
};

/**
 * A finished run as `wait` reports it. The single source of this shape; `app/agent/run-store.ts`
 * aliases it as `RunSnapshot` (the same arrangement as `TranscriptEntryShape`), so the app and the
 * adapters cannot describe the same object differently. One branch per terminal status: snapshots
 * are only taken of finished runs, and `aborted` cannot disagree with `status`.
 */
export type RunSnapshotShape =
  | (RunSnapshotFields & { status: "complete"; aborted: false })
  | (RunSnapshotFields & { status: "error"; aborted: false })
  | (RunSnapshotFields & { status: "aborted"; aborted: true });

/**
 * The three outcomes of `wait`. **`wait_timeout` does not end the run** — it only means waiting
 * has stopped; the run may still be in progress. A real run timeout arrives as
 * `status:"aborted"` + `abortReason:"timeout"` in `RunSnapshotShape`. Giving both the same name
 * would force callers to tell them apart by checking for another field — an accident, not a contract.
 * Every branch has a literal `status`, so a caller narrows by comparing it instead of asserting.
 */
export type WaitResultShape =
  | RunSnapshotShape
  | { runId: string; status: "not_found" }
  | { runId: string; status: "wait_timeout" };

export interface RuntimeLike {
  run(params: RuntimeRunParams): RuntimeRunResult;
  abort(runId: string, options?: { reason?: string }): RuntimeAbortResult;
  wait(runId: string, options?: { timeoutMs?: number }): Promise<WaitResultShape>;
  onEvent(listener: (event: RuntimeEvent) => void): () => void;
  getSession(sessionKey: StoreSessionKey): SessionSnapshotShape | null;
  getSessionTranscript(sessionKey: StoreSessionKey): TranscriptEntryShape[];
  /** Lines of the seat's conversation a newer build wrote, left out of its record (T-1752); 0 when none. */
  getSessionNewerLines(sessionKey: StoreSessionKey): number;
  readonly runStore: RunStoreLike;
  /**
   * Lines from outside a run (`chat.inject`, the `send` mirror). Written after the work already in the
   * conversation's lane, so a run in progress keeps its lines together; the promise rejects when the write fails.
   */
  appendAssistantMessage(sessionKey: StoreSessionKey, text: string, meta?: AssistantMessageMeta): Promise<void>;
  appendUserMessage(sessionKey: StoreSessionKey, text: string): Promise<void>;
  clearSessionTranscript(sessionKey: StoreSessionKey): void;
  /** What `/resume` offers this seat (`SessionStore.listClosedSessions`, previews filled). */
  listConversations(sessionKey: StoreSessionKey): ClosedSessionSnapshot[];
  /** `/resume` for one seat — the one meaning both the gateway and channels use. */
  resumeConversation(sessionKey: StoreSessionKey, sessionId: string): Promise<ResumeConversationResult>;
}

/** Outcome of `/resume`: the seat moved, or why it did not. */
export type ResumeConversationResult = { readonly ok: true } | { readonly ok: false; readonly reason: "busy" | "not_found" };

// ---------------------------------------------------------------------------
// AutoReplyPipelineLike — the surface of AutoReplyPipeline for channels and cron
// ---------------------------------------------------------------------------

import type { AttemptExecutor, RunDate } from "./execution.js";

export type PipelineSubmitParams = Omit<RuntimeRunParams, "sessionKey"> & {
  sessionKey: string;
  runAttempt?: AttemptExecutor;
  onAccepted?: (runId: string) => void;
  /**
   * If the session has an active run, **give up on the submission** (notify via `onSkipped`) instead of
   * letting it wait behind that run.
   *
   * Meant for submissions that only make sense "at this moment", such as cron: waiting would deliver
   * them long after, slipped behind user conversations. Retrying on the caller's next tick is better.
   */
  skipIfBusy?: boolean;
  /** Called when the submission is given up due to `skipIfBusy`. Mutually exclusive with `onAccepted`. */
  onSkipped?: () => void;
  /**
   * `"trace"` sends the tool lines of the conversation's earlier runs without their results — what was called, how
   * long the result was and the reference that reads it (cron, T-1920·T-2020). Absent sends them as a conversation
   * does. In-process only, like `runAttempt`: the wire `RuntimeRunParams` does not carry it, so the submitter
   * decides — not the shape of the session key.
   */
  pastToolLines?: "trace";
  /**
   * The most earlier runs of the conversation the model is sent, this run not counted (cron, T-2153). A smaller
   * `historyLimit` still wins. Absent sends the conversation's own window. In-process only, like `pastToolLines`.
   */
  pastRunLimit?: number;
  /**
   * The pictures the user attached to this message, already saved (T-2229), in the order they were sent. `message`
   * says how many there are. In-process only, like `pastToolLines`: a reference from the wire is never taken.
   */
  pictures?: readonly TurnPictureRef[];
  /**
   * The file the user sent with this message, already saved (T-2398). The model is told of it in this turn only;
   * `message` holds just the mark. In-process only, like `pictures`: a caller on the wire cannot make one up.
   */
  receivedFile?: ReceivedFile;
  /**
   * The channel knows the sender typed this message rather than forwarding it (T-2289). Recorded on the user line,
   * where it makes the addresses in it ones the user gave (`contracts/sessions/transcript-entry.ts`). In-process only,
   * like `pictures`: a caller on the wire cannot claim it.
   */
  typed?: true;
  /** Where the run's model reads today's date (cron, T-2027). In-process only, like `pastToolLines`. */
  runDate?: RunDate;
};

export interface AutoReplyPipelineLike {
  submit(params: PipelineSubmitParams): void;
}

// ---------------------------------------------------------------------------
// AssistantMessageMeta — metadata for gateway-originated transcript entries
// ---------------------------------------------------------------------------

export type AssistantMessageMeta = {
  provider?: string;
  model?: string;
  idempotencyKey?: string;
};

// ---------------------------------------------------------------------------
// AgentServiceLike — minimal surface of AgentService for adapters/gateway
// ---------------------------------------------------------------------------

export type AgentServiceRunResult = {
  accepted: RuntimeRunResult;
  finalSnapshotPromise: Promise<WaitResultShape>;
};

/**
 * What a gateway handler may submit: the wire's run params plus the pictures it saved itself (T-2394). Kept apart from
 * `RuntimeRunParams`, which is also what the `agent` request parses to: a reference from the wire is never taken.
 */
export type SubmittedRunParams = RuntimeRunParams & {
  /** See `PipelineSubmitParams.pictures`. */
  pictures?: readonly TurnPictureRef[];
};

export interface AgentServiceLike {
  runAgent(params: SubmittedRunParams): RuntimeRunResult;
  startAgentRequest(params: SubmittedRunParams): AgentServiceRunResult;
  waitForRun(runId: string, options?: { timeoutMs?: number }): Promise<WaitResultShape>;
  abortRun(runId: string, options?: { reason?: string }): RuntimeAbortResult;
  getSession(sessionKey: string): SessionSnapshotShape | null;
  /**
   * `turns` keeps the last N user turns and everything after them (tool lines count toward no turn).
   * `newerLines` (T-1752) is how many lines of the conversation a newer build wrote and its record left out —
   * the whole read's count, whatever `limit`/`turns` cut; 0 when there are none.
   */
  getChatHistory(
    sessionKey: string,
    options?: { includeTools?: boolean; limit?: number; turns?: number },
  ): { status: ChatHistoryStatus; sessionKey: string; messages: TranscriptEntryShape[]; newerLines: number };
  /** Written after the work already in the conversation's lane; rejects when the write fails (see `RuntimeLike`). */
  appendAssistantMessage(sessionKey: string, text: string, meta?: AssistantMessageMeta): Promise<void>;
  appendUserMessage(sessionKey: string, text: string): Promise<void>;
  /**
   * Aborts the unfinished run in the conversation the seat shows (from any seat), or with `startedHere`
   * every unfinished run this seat started (the queued ones too). `runId` is the first one aborted.
   */
  abortSession(sessionKey: string, options?: { reason?: string; startedHere?: boolean }): { aborted: boolean; runId: string | null };
  /**
   * True while a run in the conversation the seat shows has not finished (from any seat) — including one
   * that was asked to abort but is still unwinding, which could still write into the conversation.
   */
  hasActiveRun(sessionKey: string): boolean;
  listConversations(sessionKey: string): ClosedSessionSnapshot[];
  resumeConversation(sessionKey: string, sessionId: string): Promise<ResumeConversationResult>;
  /**
   * Clears the conversation history the runtime holds in memory for this session
   * (the on-disk transcript is left untouched). Called when a session is newly started or deleted —
   * if it is not called, the next run's history carries the previous conversation over as is.
   */
  clearSessionTranscript(sessionKey: string): void;
}

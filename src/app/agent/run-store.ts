import type { StoreSessionKey } from "../../core/routing/session-key.js";
import type {
  RunSnapshotShape,
  RunStatus,
  TerminalRunStatus,
  TranscriptEntryShape,
  WaitResultShape,
} from "../../contracts/runtime.js";

function nowIso(): string {
  return new Date().toISOString();
}

function cloneValue<T>(value: T): T {
  return structuredClone(value);
}

export type { RunStatus, TerminalRunStatus } from "../../contracts/runtime.js";

export function isTerminalRunStatus(status: RunStatus): status is TerminalRunStatus {
  return status === "complete" || status === "error" || status === "aborted";
}

export type ToolCall = {
  name: string;
  input?: unknown;
  result?: unknown;
};

/**
 * One transcript line. The single source of the contract is `TranscriptEntryShape` in
 * `contracts/runtime.ts`. Declaring the same shape here separately would drift silently when only
 * one side is edited.
 */
export type TranscriptEntry = TranscriptEntryShape;

/** Distributive omit — properly removes a key from each union member. */
type DistributiveOmit<T, K extends keyof any> = T extends unknown ? Omit<T, K> : never;

export type TranscriptEntryInput = DistributiveOmit<TranscriptEntry, "at">;


export type RunWaiter = {
  resolve: (value: RunSnapshot) => void;
};

export type RunRecord = {
  runId: string;
  /** The conversation the run was accepted for — its lane, and where its lines go even if the seat moves. */
  sessionId: string;
  /** The seat that started the run — where its events and approvals go. */
  sessionKey: StoreSessionKey;
  /** The channel of the seat that started it, stamped on its transcript lines; absent for unlabeled runs. */
  channel?: string;
  message: string;
  status: RunStatus;
  acceptedAt: string;
  startedAt: string | null;
  completedAt: string | null;
  attempts: number;
  modelTrace: string[];
  result: { text: string; attempt: number; model: string } | null;
  error: string | null;
  abortReason: string | null;
  waiters: RunWaiter[];
  abortController: AbortController;
  /** Cancels the run's awake-time timeout (`AwakeTimer`); null once cleared or when the run has none. */
  timeoutHandle: (() => void) | null;
  usage: { toolCalls: number; assistantMessages: number };
};

/**
 * The shape of a finished run. The single source is `RunSnapshotShape` in `contracts/runtime.ts`
 * (same reason as `TranscriptEntry` above); `snapshot()` below is the one place that builds it.
 */
export type RunSnapshot = RunSnapshotShape;

/**
 * The three mean different things:
 * - `RunSnapshot` — the run **actually finished** (ok/error/aborted)
 * - `not_found` — no such run exists
 * - `wait_timeout` — **the wait was abandoned**; the run may still be alive
 *
 * Naming the last one `"timeout"` would overlap with `abortReason:"timeout"` in `RunSnapshot`
 * (a real run timeout), so logs and the protocol would merge two different events into one.
 * The union itself is the contract's `WaitResultShape`; this name is the app's spelling of it.
 */
export type WaitResult = WaitResultShape;

/**
 * How long a finished (complete/error/aborted) run record stays readable, counted from its
 * `completedAt`. Up to and including this age `agent.wait` still returns the result and
 * `agent.abort` still reports the end state; after it the run answers like an unknown runId.
 * The RPC docs promise this window to clients, because on the wire "unknown run" and "wait
 * expired" are the same `timeout` (a client must know when to stop asking).
 *
 * Same number as the `chat.send` wait bound in `AgentService`, but a different fact: that one
 * bounds a single wait, this one keeps a result after the run ended. They are not shared so
 * changing one does not move the other.
 */
export const FINISHED_RUN_RETENTION_MS = 10 * 60_000;

export class InMemoryRunStore {
  /**
   * Finished records are dropped without timers: `createRun` (the only place the map grows)
   * removes expired ones first, and `getRecord` treats an expired record as absent without
   * deleting it, so reads stay side-effect free and the cut-off is exact whenever the sweep ran.
   * A timer per record was rejected because the store is not told when a run ends (the lifecycle
   * mutates the record directly) and a timer must not keep the Gateway process alive.
   */
  private readonly runs = new Map<string, RunRecord>();
  /** sessionId → the conversation's lines in memory (shared by every seat that shows it). */
  private readonly transcripts = new Map<string, TranscriptEntry[]>();
  private readonly now: () => string;

  constructor(options: { now?: () => string } = {}) {
    this.now = options.now ?? nowIso;
  }

  createRun(params: {
    runId: string;
    sessionId: string;
    sessionKey: StoreSessionKey;
    channel?: string;
    message: string;
    acceptedAt: string;
    abortController: AbortController;
  }): RunRecord {
    const record: RunRecord = {
      runId: params.runId,
      sessionId: params.sessionId,
      sessionKey: params.sessionKey,
      ...(params.channel !== undefined ? { channel: params.channel } : {}),
      message: params.message,
      status: "accepted",
      acceptedAt: params.acceptedAt,
      startedAt: null,
      completedAt: null,
      attempts: 0,
      modelTrace: [],
      result: null,
      error: null,
      abortReason: null,
      waiters: [],
      abortController: params.abortController,
      timeoutHandle: null,
      usage: {
        toolCalls: 0,
        assistantMessages: 0,
      },
    };
    this.dropExpiredRecords();
    this.runs.set(record.runId, record);
    return record;
  }

  /** An expired finished record reads as absent (see `FINISHED_RUN_RETENTION_MS`). */
  getRecord(runId: string): RunRecord | null {
    const record = this.runs.get(runId);
    if (!record || this.isExpired(record, Date.parse(this.now()))) return null;
    return record;
  }

  /** The channel the run was started from — the same field `run.started` carries (T-1004). */
  getRunChannel(runId: string): string | undefined {
    return this.getRecord(runId)?.channel;
  }

  /**
   * Expired = finished and more than the retention window past `completedAt`. A record with no
   * readable `completedAt` never expires: keeping a result is safer than silently losing it.
   */
  private isExpired(record: RunRecord, nowMs: number): boolean {
    if (!isTerminalRunStatus(record.status) || record.completedAt === null) return false;
    const completedMs = Date.parse(record.completedAt);
    if (Number.isNaN(completedMs) || Number.isNaN(nowMs)) return false;
    return nowMs - completedMs > FINISHED_RUN_RETENTION_MS;
  }

  private dropExpiredRecords(): void {
    const nowMs = Date.parse(this.now());
    for (const [runId, record] of this.runs) {
      if (this.isExpired(record, nowMs)) this.runs.delete(runId);
    }
  }

  /**
   * The 5-second default is meant for **explicit polling** (the `runs.wait` family, where a
   * caller asks again after a short pause). A one-shot wait that blocks until a single user turn
   * ends, such as `chat.send`, must state its own bound (`CHAT_SEND_WAIT_TIMEOUT_MS` in
   * `AgentService`). Relying on this default records every normal run longer than 5 seconds as a
   * wait timeout.
   */
  waitForRun(runId: string, options: { timeoutMs?: number } = {}): Promise<WaitResult> {
    const timeoutMs = options.timeoutMs ?? 5_000;
    const record = this.getRecord(runId);
    if (!record) {
      return Promise.resolve({ runId, status: "not_found" as const });
    }
    if (isTerminalRunStatus(record.status)) {
      return Promise.resolve(this.snapshot(record, record.status));
    }
    return new Promise<WaitResult>((resolve) => {
      const timer = setTimeout(() => {
        resolve({ runId, status: "wait_timeout" as const });
      }, timeoutMs);
      record.waiters.push({
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
      });
    });
  }

  resolveWaiters(record: RunRecord): void {
    if (record.waiters.length === 0) {
      return;
    }
    // Lifecycle calls this only right after a terminal transition; anything else is a bug that must not
    // hand waiters a snapshot of an unfinished run.
    if (!isTerminalRunStatus(record.status)) {
      throw new Error(`resolveWaiters called on unfinished run ${record.runId} (status ${record.status})`);
    }
    const value = this.snapshot(record, record.status);
    const waiters = record.waiters.slice();
    record.waiters.length = 0;
    for (const waiter of waiters) {
      waiter.resolve(value);
    }
  }

  /** Returns the `at` it stamped, so a second copy of the entry (the jsonl) can reuse the same time. */
  appendTranscript(sessionId: string, entry: TranscriptEntryInput): string {
    const items = this.transcripts.get(sessionId) ?? [];
    const at = this.now();
    items.push({ ...cloneValue(entry), at } as TranscriptEntry);
    this.transcripts.set(sessionId, items);
    return at;
  }

  getSessionTranscript(sessionId: string): TranscriptEntry[] {
    return (this.transcripts.get(sessionId) ?? []).map((entry) => cloneValue(entry));
  }

  /** Empties memory only; the record keeps the lines. */
  clearSessionTranscript(sessionId: string): void {
    this.transcripts.delete(sessionId);
  }

  /** Replaces a conversation's in-memory transcript with entries read back from disk (`at` already set). */
  replaceSessionTranscript(sessionId: string, entries: readonly TranscriptEntry[]): void {
    this.transcripts.set(sessionId, entries.map((entry) => cloneValue(entry)));
  }

  /** `status` is the record's status already narrowed by the caller to a terminal one. */
  snapshot(record: RunRecord, status: TerminalRunStatus): RunSnapshot {
    const fields = {
      runId: record.runId,
      sessionId: record.sessionId,
      sessionKey: record.sessionKey,
      acceptedAt: record.acceptedAt,
      startedAt: record.startedAt,
      completedAt: record.completedAt,
      attempts: record.attempts,
      modelTrace: record.modelTrace.slice(),
      result: cloneValue(record.result),
      error: record.error,
      abortReason: record.abortReason,
    };
    switch (status) {
      case "complete":
        return { ...fields, status, aborted: false };
      case "error":
        return { ...fields, status, aborted: false };
      case "aborted":
        return { ...fields, status, aborted: true };
    }
  }

  /**
   * Count of unfinished runs (accepted, waiting, streaming). The Gateway uses it to decide
   * whether it must stay resident.
   */
  get activeRunCount(): number {
    let count = 0;
    for (const record of this.runs.values()) {
      if (!isTerminalRunStatus(record.status)) count += 1;
    }
    return count;
  }

  /** Every unfinished run (accepted, waiting, streaming) — what a shutdown has to abort. A fresh array. */
  activeRunIds(): string[] {
    const ids: string[] = [];
    for (const record of this.runs.values()) {
      if (!isTerminalRunStatus(record.status)) ids.push(record.runId);
    }
    return ids;
  }

  /** Session keys with an unfinished run — the system job queue holds a project's jobs while one is its own. */
  activeSessionKeys(): string[] {
    const keys = new Set<string>();
    for (const record of this.runs.values()) {
      if (!isTerminalRunStatus(record.status)) keys.add(record.sessionKey);
    }
    return [...keys];
  }

  /** An unfinished run in this conversation, from whichever seat started it — what busy and `/stop` mean. */
  getActiveRunIdForConversation(sessionId: string): string | null {
    for (const record of this.runs.values()) {
      if (record.sessionId === sessionId && !isTerminalRunStatus(record.status)) return record.runId;
    }
    return null;
  }

  hasActiveRunForConversation(sessionId: string): boolean {
    return this.getActiveRunIdForConversation(sessionId) !== null;
  }

  /** An unfinished run this seat started (its events reach this seat's windows). */
  hasActiveRunForSession(sessionKey: string): boolean {
    for (const record of this.runs.values()) {
      if (record.sessionKey === sessionKey && !isTerminalRunStatus(record.status)) {
        return true;
      }
    }
    return false;
  }

  getActiveRunIdsForSession(sessionKey: string): string[] {
    const ids: string[] = [];
    for (const record of this.runs.values()) {
      if (record.sessionKey === sessionKey && !isTerminalRunStatus(record.status)) ids.push(record.runId);
    }
    return ids;
  }

  getActiveRunIdForSession(sessionKey: string): string | null {
    for (const record of this.runs.values()) {
      if (record.sessionKey === sessionKey && !isTerminalRunStatus(record.status)) {
        return record.runId;
      }
    }
    return null;
  }
}

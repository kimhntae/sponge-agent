import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { dataLayout, type DataLayout } from "../../core/config/data-layout.js";
import {
  normalizeProjectId,
  normalizeStoreSessionKey,
  projectSessionKeyPrefix,
  projectIdOfSessionKey,
} from "../../core/routing/session-key.js";
import { listSubdirectories } from "../../platform/fs/list-dirs.js";
import type { MapFileProblemReport, MapFiles } from "../../platform/config/sessions/store.js";
import type { UserStoreProblemListener } from "../../contracts/projects/user-store-problem.js";
import type { SessionEntry } from "../../contracts/sessions/session-store-file.js";
import type { ConversationItem } from "../../contracts/sessions/conversation-list-file.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import type {
  SessionSnapshot,
  SessionStore,
  SessionMetaPatch,
  RunUsageRecord,
  SeatEnterOptions,
  SeatEnterResult,
} from "../../contracts/sessions/store.js";
import type { SessionCompactionOutcome, SessionCompactor } from "../../contracts/compaction/session-compactor.js";
import { FALLBACK_LOCALE, type Locale } from "../../contracts/config/locale.js";
import { runtimeText } from "./runtime-text.js";
import type { ClosedSessionSnapshot } from "../../contracts/sessions/closed-session.js";
import {
  conversationsForSeat,
  decideEnter,
  hasTurns,
  isPreviewKnown,
  leaveConversation,
  newConversation,
  reopened,
  type SeatClass,
} from "../../core/sessions/conversation-list.js";
import { conversationKindOf } from "../../core/sessions/conversation-kind.js";
import { errorMessage } from "../../contracts/errors.js";
import type { WriteFailureCount } from "../../platform/observability/write-failure-count.js";

// ---------------------------------------------------------------------------
// FileBackedSessionStore
//
// Two per-project files (`core/config/data-layout.ts`): `sessions.json` maps each seat (session key) to the
// conversation it shows, and `conversations.json` holds each conversation's own record (stats, name, when it
// was closed, where the daily log is cut). The session key's project picks the files; a key with no known
// project is attributed to the default project (`projectIdOfSessionKey`). The rules — which conversation a
// seat attaches to, when one is closed, what `/resume` lists — are pure functions in
// `core/sessions/conversation-list.ts`; this class applies them and persists the result.
//
// Write-through in-memory caches keep reads in one process consistent before the async file flush lands.
// After a restart they are empty and data is loaded from the files. A project without `conversations.json`
// starts with an empty list; a seat that points at a conversation the list does not have gets its record when
// the seat is next used (`ensureConversation`).
//
// Nothing is written for a project that is not live (`liveProject` answers false — a deleted project), neither
// to the files nor to the caches. The files' writer creates parent folders, so a write under a deleted
// project's key would bring its state folder back at the old name and block creating a project under that
// name; a cached entry would hand the old conversation to a project created again under the name. The check
// sits here, where every write passes, so an RPC that reaches the store is covered without a list of methods.
// ---------------------------------------------------------------------------

/** Channel recorded for a conversation started by a run that named no seat (a scheduled run, a sub-agent). */
const UNLABELED_CHANNEL = "system";

/** The narrow default when assembly gives no classifier: no seat is the owner's, nothing is pinned. */
function narrowSeatClass(seatKey: string): SeatClass {
  return { kind: conversationKindOf(normalizeStoreSessionKey(seatKey), undefined), pinned: false, channel: UNLABELED_CHANNEL };
}

export class FileBackedSessionStore implements SessionStore {
  private readonly seats = new Map<string, SessionEntry>();
  /** projectId → its conversation list, loaded once per process. */
  private readonly conversations = new Map<string, Record<string, ConversationItem>>();
  /** Session files whose keys were already checked for the canonical form (`loadFile`). */
  private readonly checkedFiles = new Set<string>();
  private readonly layout: DataLayout;
  private readonly files: MapFiles<SessionEntry>;
  private readonly conversationFiles: MapFiles<ConversationItem>;
  private readonly classifySeat: (seatKey: string) => SeatClass;
  private readonly now: () => number;
  private readonly liveProject: (projectId: string) => boolean;
  private readonly onConversationListProblem: UserStoreProblemListener | undefined;
  private readonly text: ReturnType<typeof runtimeText>;
  /**
   * Store file writes that failed (T-1544): a disk error, or a write refused because a broken file could not be
   * moved aside. Either way the change lives only in the cache and is gone at restart. The failure is swallowed so
   * a run never waits on it, so the Gateway puts this count in the `status` RPC. A write dropped for a deleted
   * project is not counted — that drop is intended.
   */
  private readonly writeFailures: WriteFailureCount | undefined;

  /** Failed writes counted here when no shared counter was injected (a store used outside the Gateway). */
  private unsharedWriteFailures = 0;

  /** Counts one failed write on the injected counter, or on this store's own count. */
  private recordWriteFailure(): void {
    if (this.writeFailures === undefined) this.unsharedWriteFailures += 1;
    else this.writeFailures.record();
  }

  constructor(
    location: {
      dataDir: string;
      /** The process's one object over the seat files; assembly creates it. */
      files: MapFiles<SessionEntry>;
      /** The process's one object over the conversation-list files. */
      conversationFiles: MapFiles<ConversationItem>;
      /**
       * How a seat is classified: the channel recorded for a
       * conversation a seat starts without saying (assembly knows the channels and the owner). Without it
       * every seat is classified narrowly — none joins the owner's list.
       */
      classifySeat?: (seatKey: string) => SeatClass;
      now?: () => number;
      /** Whether a project may get files written (`app/projects/project-liveness.ts`). Omitted: every project may. */
      liveProject?: (projectId: string) => boolean;
      /**
       * Told when a project's conversation list is moved aside as broken or cannot be read (T-1318). Only the
       * conversation list reports: the seat file is rebuilt by the next run and holds none of the user's data.
       */
      onConversationListProblem?: UserStoreProblemListener;
      /** The language of the sentences this store hands back to the user. Omitted: the fallback locale. */
      locale?: Locale;
      /** Where failed store writes are counted; the Gateway hands the one its status board reads. Absent: its own. */
      writeFailures?: WriteFailureCount;
    },
    private readonly logger?: StructuredLogger,
    /**
     * The compactor. The runtime and this store form a construction-time cycle, so it is
     * received as a lazy factory. Calls happen when the user requests compaction, by which
     * point assembly has finished. When not injected, `compactSession` returns
     * `{ ok: false, reason }` — an explicit refusal, not a silent failure.
     */
    private readonly compactor?: () => SessionCompactor | undefined,
  ) {
    this.layout = dataLayout(location.dataDir);
    this.files = location.files;
    this.text = runtimeText(location.locale ?? FALLBACK_LOCALE);
    this.conversationFiles = location.conversationFiles;
    this.classifySeat = location.classifySeat ?? narrowSeatClass;
    this.now = location.now ?? Date.now;
    this.liveProject = location.liveProject ?? (() => true);
    this.onConversationListProblem = location.onConversationListProblem;
    this.writeFailures = location.writeFailures;
  }

  // ── Seats ────────────────────────────────────────────────────────────────

  getOrCreateSession(sessionKey: string): SessionSnapshot {
    const seat = this.readSeat(sessionKey);
    if (seat) return this.snapshotOf(sessionKey, seat, this.ensureConversation(sessionKey, seat.sessionId));
    // A seat nobody entered (a scheduled run, a sub-agent, an unlabeled request): a new conversation of the
    // key's own kind — never the owner's, so it cannot join the owner's list by accident.
    const cls = this.classifySeat(sessionKey);
    return this.startSeat(sessionKey, {
      kind: conversationKindOf(normalizeStoreSessionKey(sessionKey), undefined),
      channel: cls.channel,
      pinned: cls.pinned,
    });
  }

  enterSeat(sessionKey: string, options: SeatEnterOptions): SeatEnterResult {
    const seat = this.readSeat(sessionKey);
    const list = this.listOf(sessionKey);
    const decision = decideEnter(seat ? { sessionId: seat.sessionId, seenAt: seat.seenAt } : undefined, list, options);
    const now = this.now();
    if (seat === undefined) {
      if (decision.action === "attach") {
        const created: SessionEntry = { sessionId: decision.sessionId, createdAt: now, updatedAt: now, seenAt: now };
        this.writeSeat(sessionKey, created);
        return { session: this.snapshotOf(sessionKey, created, list[decision.sessionId]) };
      }
      return { session: this.startSeat(sessionKey, options) };
    }
    if (decision.action === "attach") {
      const from = seat.sessionId;
      const moved: SessionEntry = { ...seat, sessionId: decision.sessionId, sessionFile: undefined, updatedAt: now, seenAt: now };
      this.writeSeat(sessionKey, moved);
      this.leave(sessionKey, from);
      this.logger?.info("session.seat.followed", { sessionKey, from, to: decision.sessionId });
      return { session: this.snapshotOf(sessionKey, moved, this.listOf(sessionKey)[decision.sessionId]), movedFrom: from };
    }
    const item = this.ensureConversation(sessionKey, seat.sessionId, options);
    const looked: SessionEntry = options.follow ? { ...seat, seenAt: now } : seat;
    if (options.follow) this.writeSeat(sessionKey, looked);
    return { session: this.snapshotOf(sessionKey, looked, item) };
  }

  getSession(sessionKey: string): SessionSnapshot | null {
    const seat = this.readSeat(sessionKey);
    return seat ? this.snapshotOf(sessionKey, seat, this.listOf(sessionKey)[seat.sessionId]) : null;
  }

  getDiagnostics(): { sessionCount: number; sessions: SessionSnapshot[] } {
    const sessions = this.collect(this.projectIdsOnDisk());
    return { sessionCount: sessions.length, sessions };
  }

  listSessions(filter?: { projectId?: string }): SessionSnapshot[] {
    if (!filter?.projectId) return this.getDiagnostics().sessions;
    // Reads only that project's file. Reading creates no state folder; a missing project yields no sessions.
    const projectId = normalizeProjectId(filter.projectId);
    const prefix = projectSessionKeyPrefix(filter.projectId);
    return this.collect([projectId]).filter((s) => s.key.startsWith(prefix));
  }

  async deleteSession(sessionKey: string): Promise<void> {
    if (this.refusesWrite(sessionKey)) {
      this.seats.delete(sessionKey);
      return;
    }
    const seat = this.readSeat(sessionKey);
    if (seat?.sessionFile) {
      rmSync(seat.sessionFile, { force: true });
    }
    this.seats.delete(sessionKey);
    const removed = this.files.update(
      this.seatFileOf(sessionKey),
      (store) => {
        delete store[sessionKey];
      },
      this.logger,
    );
    // The conversation is not deleted: another seat may show it, and its record is the user's.
    if (seat) this.leave(sessionKey, seat.sessionId);
    await removed;
  }

  /**
   * Starts a new conversation for this seat — **the record is not erased**, and no other seat moves.
   *
   * The `sessionKey` is deterministic, so it is kept; only the seat's pointer changes to a new `sessionId`
   * (a new transcript file). The previous conversation stays in the list — closed if no other seat shows it,
   * dropped if it never had a turn. The new conversation carries the time of this `/clear` as its daily-log
   * cut, so the cleared conversation is not revived from the daily log.
   *
   * **The three mean different things** — `reset` starts over (record kept), `deleteSession` removes the
   * seat, and `compactSession` summarizes the same conversation.
   */
  async resetSession(sessionKey: string): Promise<void> {
    const seat = this.readSeat(sessionKey);
    // Does not create a missing seat here — reset is an operation that reverts an existing one.
    if (!seat) return;
    const now = this.now();
    const old = this.listOf(sessionKey)[seat.sessionId];
    const cls = this.classifySeat(sessionKey);
    const ownOrigin = old !== undefined && old.origin.seat === sessionKey;
    const item = newConversation({
      sessionId: randomUUID(),
      seat: sessionKey,
      channel: ownOrigin ? old.origin.channel : cls.channel,
      kind: old?.kind ?? conversationKindOf(normalizeStoreSessionKey(sessionKey), undefined),
      pinned: ownOrigin ? old.origin.pinned === true : cls.pinned,
      now,
      logCutAt: now,
    });
    this.writeConversation(sessionKey, item);
    this.writeSeat(sessionKey, { ...seat, sessionId: item.sessionId, sessionFile: undefined, updatedAt: now, seenAt: now });
    this.leave(sessionKey, seat.sessionId);
  }

  listClosedSessions(sessionKey: string): ClosedSessionSnapshot[] {
    const seat = this.readSeat(sessionKey);
    if (!seat) return [];
    const list = this.listOf(sessionKey);
    const current = list[seat.sessionId];
    const kind = current?.kind ?? conversationKindOf(normalizeStoreSessionKey(sessionKey), undefined);
    return conversationsForSeat(list, { key: sessionKey, kind, currentId: seat.sessionId })
      .filter((item) => item.sessionId === seat.sessionId || hasTurns(item))
      .map((item) => ({
        sessionId: item.sessionId,
        closedAt: new Date(item.closedAt ?? item.updatedAt).toISOString(),
        preview: item.preview,
        channel: item.origin.channel,
        current: item.sessionId === seat.sessionId,
        closed: item.closedAt !== undefined,
      }));
  }

  /**
   * Goes back to a conversation in one write: the chosen id becomes the seat's and the one it showed is left
   * (closed when no other seat shows it). The daily-log cut, grants and bypass are not touched — the resumed
   * conversation continues under today's permissions. A seat that keeps its own conversation (a topic) does
   * not switch.
   */
  async resumeSession(sessionKey: string, sessionId: string): Promise<SessionSnapshot | null> {
    const seat = this.readSeat(sessionKey);
    if (!seat || seat.sessionId === sessionId) return null;
    const list = this.listOf(sessionKey);
    const current = list[seat.sessionId];
    if (current?.origin.pinned === true && current.origin.seat === sessionKey) return null;
    const kind = current?.kind ?? conversationKindOf(normalizeStoreSessionKey(sessionKey), undefined);
    const allowed = conversationsForSeat(list, { key: sessionKey, kind, currentId: seat.sessionId });
    const target = allowed.find((item) => item.sessionId === sessionId);
    if (!target) return null;
    const now = this.now();
    const reopenedTarget = reopened(target);
    if (reopenedTarget !== target) this.writeConversation(sessionKey, reopenedTarget);
    const moved: SessionEntry = { ...seat, sessionId, sessionFile: undefined, updatedAt: now, seenAt: now };
    this.writeSeat(sessionKey, moved);
    this.leave(sessionKey, seat.sessionId);
    return this.snapshotOf(sessionKey, moved, reopenedTarget);
  }

  /** The daily-log cut of the conversation the seat shows; `undefined` when it did not start from `/clear`. */
  getLogCutAt(sessionKey: string): number | undefined {
    const seat = this.readSeat(sessionKey);
    return seat ? this.listOf(sessionKey)[seat.sessionId]?.logCutAt : undefined;
  }

  /**
   * Edits only the editable meta of the seat's conversation. A missing seat returns `null`; returning
   * success for a missing target would leave the caller believing it edited something when nothing happened.
   * Keys absent from `patch` are left untouched.
   */
  patchSessionMeta(sessionKey: string, patch: SessionMetaPatch): SessionSnapshot | null {
    const seat = this.readSeat(sessionKey);
    if (!seat) return null;
    const item = this.ensureConversation(sessionKey, seat.sessionId);
    const updated: ConversationItem = {
      ...item,
      ...(patch.label !== undefined ? { label: patch.label } : {}),
      ...(patch.tags !== undefined ? { tags: [...patch.tags] } : {}),
    };
    this.writeConversation(sessionKey, updated);
    return this.snapshotOf(sessionKey, seat, updated);
  }

  async compactSession(sessionKey: string): Promise<SessionCompactionOutcome> {
    const compactor = this.compactor?.();
    if (!compactor) return { ok: false, reason: this.text.compactionNotConfigured };
    // The key comes from the `sessions.compact` request as written, so it is normalized here, where it
    // enters the store; the compactor and the runtime take only canonical keys.
    return await compactor.compactSession(normalizeStoreSessionKey(sessionKey));
  }

  // ── Conversations (named by the run, not by the seat's current pointer) ──

  hasConversation(sessionKey: string, sessionId: string): boolean {
    return this.listOf(sessionKey)[sessionId] !== undefined;
  }

  markRunAccepted(params: { sessionKey: string; sessionId: string; runId: string; acceptedAt: string }): SessionSnapshot {
    const now = new Date(params.acceptedAt).getTime() || this.now();
    this.touchConversation(params.sessionKey, params.sessionId, now, (item) => ({
      ...item,
      lastRunId: params.runId,
      usage: { ...item.usage, totalRuns: item.usage.totalRuns + 1 },
    }));
    return this.seatSnapshotAfterRun(params.sessionKey, params.sessionId, now);
  }

  markRunFinished(params: {
    sessionKey: string;
    sessionId: string;
    runId: string;
    completedAt: string;
    status: "complete" | "error" | "aborted";
    toolCalls?: number;
    assistantMessages?: number;
  }): SessionSnapshot {
    const now = new Date(params.completedAt).getTime() || this.now();
    this.touchConversation(params.sessionKey, params.sessionId, now, (item) => ({
      ...item,
      lastRunId: params.runId,
      usage: {
        ...item.usage,
        completedRuns: item.usage.completedRuns + (params.status === "complete" ? 1 : 0),
        failedRuns: item.usage.failedRuns + (params.status === "complete" ? 0 : 1),
        toolCalls: item.usage.toolCalls + (params.toolCalls ?? 0),
        assistantMessages: item.usage.assistantMessages + (params.assistantMessages ?? 0),
      },
    }));
    return this.seatSnapshotAfterRun(params.sessionKey, params.sessionId, now);
  }

  recordRunUsage(sessionKey: string, sessionId: string, params: RunUsageRecord): void {
    const item = this.listOf(sessionKey)[sessionId];
    if (!item) {
      // Creating a record here would invent a conversation (formerly a seat with an empty `sessionId`).
      this.logger?.warn("session-store.usage.unknown-conversation", { sessionKey, sessionId });
      return;
    }
    this.writeConversation(sessionKey, {
      ...item,
      usage: {
        ...item.usage,
        totalInputTokens: item.usage.totalInputTokens + params.inputTokens,
        totalOutputTokens: item.usage.totalOutputTokens + params.outputTokens,
        totalCacheReadTokens: item.usage.totalCacheReadTokens + (params.cacheReadTokens ?? 0),
        totalCacheWriteTokens: item.usage.totalCacheWriteTokens + (params.cacheWriteTokens ?? 0),
        ...(params.model ? { lastModel: params.model } : {}),
      },
    });
  }

  notePreview(sessionKey: string, sessionId: string, preview: string): void {
    const item = this.listOf(sessionKey)[sessionId];
    if (!item || isPreviewKnown(item.preview) || preview === "") return;
    if (this.refusesWrite(sessionKey)) return;
    const filled = { ...item, preview };
    this.listOf(sessionKey)[sessionId] = filled;
    // Filled inside the queued update only while still unknown, so a write queued in between is not undone.
    this.queueConversationUpdate(sessionKey, (store) => {
      const onDisk = store[sessionId];
      if (onDisk !== undefined && !isPreviewKnown(onDisk.preview)) store[sessionId] = { ...onDisk, preview };
    });
  }

  // ── Project lifecycle ────────────────────────────────────────────────────

  /**
   * Waits until this project's queued store writes are on disk. Never rejects. Project deletion calls it
   * before moving the state folder (`app/projects/project-removal.ts`).
   */
  async settleProject(projectId: string): Promise<void> {
    const state = this.layout.projectState(normalizeProjectId(projectId));
    await this.files.settle(state.sessionStoreFile);
    await this.conversationFiles.settle(state.conversationListFile);
  }

  /**
   * Waits until every project's queued seat and conversation writes are on disk. Never rejects. The Gateway
   * shutdown drain calls it before the process exits, so a write queued just before shutdown is not dropped.
   */
  async settleAll(): Promise<void> {
    await Promise.all([this.files.settleAll(), this.conversationFiles.settleAll()]);
  }

  /**
   * Forgets one project's seats and conversations **in memory only** — for a project whose state folder was
   * moved to the archive. Session keys are a deterministic function of project and channel, so a project
   * created again under the same name asks for the very same keys; without this it would get the old
   * `sessionId` and counters from the cache. Writes nothing: the files are already in the archive.
   */
  forgetProject(projectId: string): void {
    const target = normalizeProjectId(projectId);
    for (const key of [...this.seats.keys()]) {
      if (projectIdOfSessionKey(key) === target) this.seats.delete(key);
    }
    this.conversations.delete(target);
    const state = this.layout.projectState(target);
    this.files.forget(state.sessionStoreFile);
    this.conversationFiles.forget(state.conversationListFile);
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  private startSeat(sessionKey: string, options: Pick<SeatEnterOptions, "kind" | "channel" | "pinned">): SessionSnapshot {
    const now = this.now();
    const item = newConversation({ sessionId: randomUUID(), seat: sessionKey, ...options, now });
    this.writeConversation(sessionKey, item);
    const seat: SessionEntry = { sessionId: item.sessionId, createdAt: now, updatedAt: now, seenAt: now };
    this.writeSeat(sessionKey, seat);
    return this.snapshotOf(sessionKey, seat, item);
  }

  /**
   * The record of the conversation a seat points at, creating one when the list does not have it (a seat
   * written by a build without the conversation list, or a hand edit). Without a stated kind it is made
   * narrowly, from the key alone.
   */
  private ensureConversation(
    sessionKey: string,
    sessionId: string,
    stated?: Pick<SeatEnterOptions, "kind" | "channel" | "pinned">,
  ): ConversationItem {
    const existing = this.listOf(sessionKey)[sessionId];
    if (existing) return existing;
    const cls = this.classifySeat(sessionKey);
    const item = newConversation({
      sessionId,
      seat: sessionKey,
      kind: stated?.kind ?? conversationKindOf(normalizeStoreSessionKey(sessionKey), undefined),
      channel: stated?.channel ?? cls.channel,
      pinned: stated?.pinned ?? cls.pinned,
      now: this.now(),
    });
    this.writeConversation(sessionKey, item);
    return item;
  }

  /** A run added to a conversation: its stats, its last-turn time, and no longer closed. */
  private touchConversation(
    sessionKey: string,
    sessionId: string,
    now: number,
    change: (item: ConversationItem) => ConversationItem,
  ): void {
    const seat = this.readSeat(sessionKey);
    const item =
      this.listOf(sessionKey)[sessionId] ??
      (seat?.sessionId === sessionId ? this.ensureConversation(sessionKey, sessionId) : undefined);
    if (!item) {
      this.logger?.warn("session-store.usage.unknown-conversation", { sessionKey, sessionId });
      return;
    }
    this.writeConversation(sessionKey, { ...reopened(change(item)), updatedAt: now });
  }

  /** The seat after one of its runs: it looked at the conversation now, if it still shows it. */
  private seatSnapshotAfterRun(sessionKey: string, sessionId: string, now: number): SessionSnapshot {
    const seat = this.readSeat(sessionKey);
    if (!seat) return this.getOrCreateSession(sessionKey);
    const looked = seat.sessionId === sessionId ? { ...seat, updatedAt: now, seenAt: now } : seat;
    if (looked !== seat) this.writeSeat(sessionKey, looked);
    return this.snapshotOf(sessionKey, looked, this.listOf(sessionKey)[looked.sessionId]);
  }

  /** The seat left `sessionId`: close it unless another seat of the project still shows it. */
  private leave(sessionKey: string, sessionId: string): void {
    const projectId = projectIdOfSessionKey(sessionKey);
    const shown = this.seatsOf(projectId).some(([key, entry]) => key !== sessionKey && entry.sessionId === sessionId);
    const before = this.listOf(sessionKey);
    const after = leaveConversation(before, sessionId, shown, this.now());
    const item = after[sessionId];
    if (item === before[sessionId]) return;
    if (item) this.writeConversation(sessionKey, item);
    else this.removeConversation(sessionKey, sessionId);
  }

  /** The project's seats: the file merged with seats not yet flushed. */
  private seatsOf(projectId: string): [string, SessionEntry][] {
    const merged = new Map<string, SessionEntry>(Object.entries(this.loadFile(this.layout.projectState(projectId).sessionStoreFile)));
    for (const [key, entry] of this.seats) {
      if (projectIdOfSessionKey(key) === projectId) merged.set(key, entry);
    }
    return [...merged.entries()];
  }

  /**
   * Reads the per-project files in name order and merges them. Cache entries not yet written
   * to a file override the same keys. The key contains the project, so keys never collide
   * across files.
   */
  private collect(projectIds: readonly string[]): SessionSnapshot[] {
    const snapshots: SessionSnapshot[] = [];
    for (const projectId of projectIds) {
      for (const [key, seat] of this.seatsOf(projectId)) {
        snapshots.push(this.snapshotOf(key, seat, this.listOf(key)[seat.sessionId]));
      }
    }
    return snapshots;
  }

  /** Projects with a state folder plus projects only in the cache (no file yet), in name order. */
  private projectIdsOnDisk(): string[] {
    const ids = new Set<string>(listSubdirectories(this.layout.projectStatesDir));
    for (const key of this.seats.keys()) ids.add(projectIdOfSessionKey(key));
    return [...ids].sort();
  }

  private seatFileOf(sessionKey: string): string {
    return this.layout.projectState(projectIdOfSessionKey(sessionKey)).sessionStoreFile;
  }

  private conversationFileOf(sessionKey: string): string {
    return this.layout.projectState(projectIdOfSessionKey(sessionKey)).conversationListFile;
  }

  /** The project's conversation list in memory — loaded from `conversations.json`, empty when there is no file yet. */
  private listOf(sessionKey: string): Record<string, ConversationItem> {
    const projectId = projectIdOfSessionKey(sessionKey);
    const cached = this.conversations.get(projectId);
    if (cached) return cached;
    const file = this.layout.projectState(projectId).conversationListFile;
    const list = this.conversationFiles.exists(file)
      ? this.conversationFiles.read(file, this.logger, this.conversationReport(projectId))
      : {};
    this.conversations.set(projectId, list);
    return list;
  }

  /** Read from cache first; fall back to the seat file on a cache miss. */
  private readSeat(sessionKey: string): SessionEntry | undefined {
    const cached = this.seats.get(sessionKey);
    if (cached) return cached;
    const entry = this.loadFile(this.seatFileOf(sessionKey))[sessionKey];
    if (entry) this.seats.set(sessionKey, entry);
    return entry;
  }

  /**
   * Loads one sessions.json and, the first time this store reads that file, warns about every map key
   * that is not a fixed point of `normalizeStoreSessionKey`. Such a key cannot be reached by a run, which
   * looks sessions up by the normalized key. The keys are only reported, never rewritten: renaming a
   * persisted key is a migration and could collide with the entry already under the canonical key.
   */
  private loadFile(file: string): Record<string, SessionEntry> {
    const store = this.files.read(file, this.logger);
    if (!this.checkedFiles.has(file)) {
      this.checkedFiles.add(file);
      for (const key of Object.keys(store)) {
        const canonical = normalizeStoreSessionKey(key);
        if (canonical !== key) this.logger?.warn("session-store.non-canonical-key", { file, key, canonical });
      }
    }
    return store;
  }

  /**
   * Write to the cache immediately and queue the file flush. The seat's existing fields are kept as they
   * are — including unknown ones left by older builds.
   */
  private writeSeat(sessionKey: string, entry: SessionEntry): void {
    if (this.refusesWrite(sessionKey)) return;
    this.seats.set(sessionKey, entry);
    this.flush(this.files, this.seatFileOf(sessionKey), (store) => {
      store[sessionKey] = entry;
    });
  }

  private writeConversation(sessionKey: string, item: ConversationItem): void {
    if (this.refusesWrite(sessionKey)) return;
    this.listOf(sessionKey)[item.sessionId] = item;
    this.queueConversationUpdate(sessionKey, (store) => {
      store[item.sessionId] = item;
    });
  }

  private removeConversation(sessionKey: string, sessionId: string): void {
    if (this.refusesWrite(sessionKey)) return;
    delete this.listOf(sessionKey)[sessionId];
    this.queueConversationUpdate(sessionKey, (store) => {
      delete store[sessionId];
    });
  }

  private queueConversationUpdate(sessionKey: string, updater: (store: Record<string, ConversationItem>) => void): void {
    const report = this.conversationReport(projectIdOfSessionKey(sessionKey));
    this.flush(this.conversationFiles, this.conversationFileOf(sessionKey), updater, report);
  }

  /** Binds the project to a conversation-list file problem, so the owner notice can name it (T-1318). */
  private conversationReport(projectId: string): MapFileProblemReport | undefined {
    const listener = this.onConversationListProblem;
    if (!listener) return undefined;
    return (problem) =>
      listener(
        problem.kind === "rejected"
          ? { store: "conversationList", kind: problem.kind, projectId, path: problem.path, count: problem.count }
          : { store: "conversationList", kind: problem.kind, projectId, path: problem.path },
      );
  }

  /** Store file writes that failed since this store was created (see `writeFailures`). */
  getWriteErrorCount(): number {
    return this.writeFailures?.count() ?? this.unsharedWriteFailures;
  }

  /** True — and logged — when the key's project is not live, so the write is dropped (see the class header). */
  private refusesWrite(sessionKey: string): boolean {
    if (this.liveProject(projectIdOfSessionKey(sessionKey))) return false;
    this.logger?.warn("session-store.write.project-gone", { sessionKey });
    return true;
  }

  /** Queues a file write; a failure is logged (the cache already holds the value), never left unhandled. */
  private flush<T>(
    files: MapFiles<T>,
    file: string,
    updater: (store: Record<string, T>) => void,
    report?: MapFileProblemReport,
  ): void {
    files.update(file, updater, this.logger, report).catch((error: unknown) => {
      this.recordWriteFailure();
      this.logger?.warn("session-store.write-failed", { file, reason: errorMessage(error) });
    });
  }

  private snapshotOf(sessionKey: string, seat: SessionEntry, item: ConversationItem | undefined): SessionSnapshot {
    const createdAt = item?.createdAt ?? seat.createdAt ?? seat.updatedAt;
    const updatedAt = Math.max(seat.updatedAt, item?.updatedAt ?? 0);
    const usage = item?.usage;
    return {
      sessionId: seat.sessionId,
      key: sessionKey,
      createdAt: new Date(createdAt).toISOString(),
      updatedAt: new Date(updatedAt).toISOString(),
      lastRunId: item?.lastRunId ?? null,
      ...(item?.label !== undefined ? { label: item.label } : {}),
      ...(item?.tags !== undefined ? { tags: [...item.tags] } : {}),
      usage: {
        totalRuns: usage?.totalRuns ?? 0,
        completedRuns: usage?.completedRuns ?? 0,
        failedRuns: usage?.failedRuns ?? 0,
        toolCalls: usage?.toolCalls ?? 0,
        assistantMessages: usage?.assistantMessages ?? 0,
        totalInputTokens: usage?.totalInputTokens ?? 0,
        totalOutputTokens: usage?.totalOutputTokens ?? 0,
        totalCacheReadTokens: usage?.totalCacheReadTokens ?? 0,
        totalCacheWriteTokens: usage?.totalCacheWriteTokens ?? 0,
        ...(usage?.lastModel !== undefined ? { lastModel: usage.lastModel } : {}),
      },
    };
  }
}

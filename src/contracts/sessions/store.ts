/**
 * contracts/sessions/store.ts
 *
 * Session store contract shared by the app layer (`FileBackedSessionStore`, the one production
 * implementation) and gateway adapters (session/health RPC handlers). Every method is required:
 * a store that could not reset or resume would only exist in tests.
 */
import type { SessionCompactionOutcome } from "../compaction/session-compactor.js";
import type { ClosedSessionSnapshot } from "./closed-session.js";
import type { ConversationKind } from "./conversation-list-file.js";

export type SessionUsage = {
  totalRuns: number;
  completedRuns: number;
  failedRuns: number;
  toolCalls: number;
  assistantMessages: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  /** Cache tokens accumulated apart from `totalInputTokens` (which excludes them). 0 when never reported. */
  totalCacheReadTokens: number;
  totalCacheWriteTokens: number;
  lastModel?: string;
};

/** One run's usage as the store records it; cache fields are absent when the provider did not report them. */
export type RunUsageRecord = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  model?: string;
};

export type SessionSnapshot = Readonly<{
  sessionId: string;
  key: string;
  createdAt: string;
  updatedAt: string;
  lastRunId: string | null;
  usage: SessionUsage;
  /** Name attached by the user. Absent if unset — the display side falls back to sessionKey. */
  label?: string;
  /** Tags attached by the user. */
  tags?: readonly string[];
}>;

/**
 * What `sessions.patch` may change — **only the values people attach**.
 *
 * Derived values such as `usage`, `lastRunId`, and `createdAt` are **impossible to express** with this type.
 * The reason to close this in the type instead of rejecting at runtime: if the rejection list is not
 * updated when editable fields grow, clients would overwrite system stats and silently make them false.
 */
export type SessionMetaPatch = {
  label?: string;
  tags?: string[];
};

/** How a seat enters a conversation (`enterSeat`). */
export type SeatEnterOptions = {
  readonly kind: ConversationKind;
  /** The channel of the seat, recorded as the origin of a conversation it starts. */
  readonly channel: string;
  /** The seat keeps its own conversation (a Telegram topic). */
  readonly pinned: boolean;
  /** An existing seat may move to the owner's newer conversation now. */
  readonly follow: boolean;
};

export type SeatEnterResult = {
  readonly session: SessionSnapshot;
  /** Set when an existing seat moved: the conversation it showed before. */
  readonly movedFrom?: string;
};

/**
 * Seats and conversations. A **seat** is a session key (a CLI window, a Telegram chat or topic); it shows
 * one **conversation** (`sessionId`, one jsonl) at a time, and several seats may show the same one. The
 * seat-keyed methods act on the conversation the seat shows; the run methods name the conversation the run
 * was accepted for, because the seat may have moved on while it ran.
 */
export interface SessionStore {
  /** The seat's snapshot, creating the seat (and a new conversation of the key's own kind) when missing. */
  getOrCreateSession(sessionKey: string): SessionSnapshot;
  /** Attaches the seat to a conversation by the attach rule (`core/sessions/conversation-list.ts`). */
  enterSeat(sessionKey: string, options: SeatEnterOptions): SeatEnterResult;
  markRunAccepted(params: { sessionKey: string; sessionId: string; runId: string; acceptedAt: string }): SessionSnapshot;
  markRunFinished(params: {
    sessionKey: string;
    sessionId: string;
    runId: string;
    completedAt: string;
    status: "complete" | "error" | "aborted";
    toolCalls?: number;
    assistantMessages?: number;
  }): SessionSnapshot;
  getSession(sessionKey: string): SessionSnapshot | null;
  /** Whether the conversation still exists in the seat's project. */
  hasConversation(sessionKey: string, sessionId: string): boolean;
  /** Fills the conversation's picker line once, while it is still unknown (`isPreviewKnown`). */
  notePreview(sessionKey: string, sessionId: string, preview: string): void;
  getDiagnostics(): { sessionCount: number; sessions: SessionSnapshot[] };
  /** Adds one run's usage to that conversation. An unknown conversation is not created (it is logged). */
  recordRunUsage(sessionKey: string, sessionId: string, params: RunUsageRecord): void | Promise<void>;
  listSessions(filter?: { projectId?: string }): SessionSnapshot[];
  /** Removes the seat. Its conversation stays (another seat may show it) and is closed when no one does. */
  deleteSession(sessionKey: string): Promise<void>;
  /**
   * Starts a new conversation for this seat only (`/clear`). The old one is closed when no other seat shows
   * it, or dropped when it had no turns. Other seats that showed it are not moved.
   */
  resetSession(sessionKey: string): Promise<void>;
  /** What `/resume` offers this seat, most recent first. Empty for an unknown key. */
  listClosedSessions(sessionKey: string): ClosedSessionSnapshot[];
  /**
   * Makes `sessionId` (one the seat may list) the seat's conversation. Grants, bypass and the daily-log cut
   * are left as they are. Returns `null` when the key or the id is unknown, the id is outside the seat's
   * list, or the seat keeps its own conversation (a topic) — nothing is changed then.
   */
  resumeSession(sessionKey: string, sessionId: string): Promise<SessionSnapshot | null>;
  compactSession(sessionKey: string): Promise<SessionCompactionOutcome>;
  /** Edits editable metadata of the seat's conversation. Returns `null` if the seat does not exist. */
  patchSessionMeta(sessionKey: string, patch: SessionMetaPatch): SessionSnapshot | null;
}

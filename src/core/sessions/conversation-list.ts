/**
 * core/sessions/conversation-list.ts
 *
 * The rules over a project's conversation list (`conversations.json`) — pure, no IO.
 *
 * A conversation (`sessionId`, one jsonl) belongs to the project; a channel seat (session key) only points
 * at the one it shows. These rules decide:
 * - **which conversation a seat attaches to** (`decideEnter`). An owner seat that is not pinned attaches to
 *   the owner's most recent open conversation with turns, like Claude Code's `--continue`, whatever channel
 *   or seat wrote it. A pinned seat (a Telegram topic) keeps its own conversation: its screen cannot be
 *   redrawn, so switching would leave the messages it shows out of step with the model's context. A topic's
 *   conversation is still a candidate for the other seats — work started in a topic continues in a CLI
 *   window, never the other way round. An existing seat moves only when it is told to follow and a newer
 *   owner conversation was written after the seat last looked — so a conversation the seat picked with
 *   `/resume` stays until another seat writes elsewhere. A seat written before `seenAt` existed has never
 *   looked: the first time it follows it keeps a conversation with turns (and the store records the look),
 *   so an upgrade does not pull it off what it was showing.
 * - **when a conversation is closed** (`leaveConversation`): only when no seat shows it any more and it has
 *   turns; an empty one is dropped. A conversation another seat still shows stays open and attachable.
 * - **what `/resume` lists** (`conversationsForSeat`): every owner conversation for an owner seat, and only
 *   the conversations a seat started itself for any other seat — a group never sees the owner's list.
 *
 * Nothing here is capped: every conversation stays reachable (the jsonl files are never deleted here).
 */
import { isCompactionSeedRunId } from "../compaction/compaction-seed.js";
import { isProjectKickoff } from "../projects/kickoff.js";
import { withoutForwardedMark } from "./forwarded-message.js";
import {
  emptyConversationUsage,
  type ConversationItem,
  type ConversationKind,
} from "../../contracts/sessions/conversation-list-file.js";

/** One display line in the picker. */
export const PREVIEW_MAX_CHARS = 80;
/** User turns redrawn on screen after going back; the model still gets the whole reloaded record. */
export const RESUME_RESTORE_TURNS = 10;

export type ConversationList = Readonly<Record<string, ConversationItem>>;

/** How a seat enters a conversation: what kind of conversation it starts and whether it may move. */
export type SeatEntry = {
  readonly kind: ConversationKind;
  /** The seat keeps its own conversation (a Telegram topic). */
  readonly pinned: boolean;
  /** An existing seat may move to a newer owner conversation now (it is about to draw or answer). */
  readonly follow: boolean;
};

export type EnterDecision =
  | { readonly action: "keep" }
  | { readonly action: "attach"; readonly sessionId: string }
  | { readonly action: "new" };

/** A conversation another seat may be attached to automatically. */
function isAttachable(item: ConversationItem): boolean {
  return item.kind === "owner-direct" && item.closedAt === undefined && hasTurns(item);
}

/** A conversation has turns once a run was accepted in it (the preview may still be unknown). */
export function hasTurns(item: ConversationItem): boolean {
  return item.usage.totalRuns > 0;
}

/** The owner's most recent attachable conversation; ties go to the smaller id so the answer is stable. */
export function latestAttachable(list: ConversationList): ConversationItem | undefined {
  let best: ConversationItem | undefined;
  for (const item of Object.values(list)) {
    if (!isAttachable(item)) continue;
    if (
      best === undefined ||
      item.updatedAt > best.updatedAt ||
      (item.updatedAt === best.updatedAt && item.sessionId < best.sessionId)
    ) {
      best = item;
    }
  }
  return best;
}

export function decideEnter(
  seat: { readonly sessionId: string; readonly seenAt?: number | undefined } | undefined,
  list: ConversationList,
  entry: SeatEntry,
): EnterDecision {
  const followsOwner = entry.kind === "owner-direct" && !entry.pinned;
  const latest = followsOwner ? latestAttachable(list) : undefined;
  if (seat === undefined) return latest ? { action: "attach", sessionId: latest.sessionId } : { action: "new" };
  if (!entry.follow || latest === undefined || latest.sessionId === seat.sessionId) return { action: "keep" };
  if (seat.seenAt === undefined) {
    // Never looked (a seat from before `seenAt`): keep what it shows once; the store records the look.
    const current = list[seat.sessionId];
    if (current !== undefined && hasTurns(current)) return { action: "keep" };
  }
  return latest.updatedAt > (seat.seenAt ?? 0) ? { action: "attach", sessionId: latest.sessionId } : { action: "keep" };
}

/** A new conversation item for the seat that starts it. */
export function newConversation(params: {
  sessionId: string;
  seat: string;
  channel: string;
  kind: ConversationKind;
  pinned: boolean;
  now: number;
  logCutAt?: number;
}): ConversationItem {
  return {
    sessionId: params.sessionId,
    createdAt: params.now,
    updatedAt: params.now,
    origin: { channel: params.channel, seat: params.seat, ...(params.pinned ? { pinned: true } : {}) },
    kind: params.kind,
    preview: "",
    ...(params.logCutAt !== undefined ? { logCutAt: params.logCutAt } : {}),
    usage: emptyConversationUsage(),
  };
}

/**
 * The list after a seat left `sessionId` (`/clear`, a deleted seat). Closed only when no other seat shows
 * it and it has turns; dropped when it has none — an empty conversation is not worth going back to.
 */
export function leaveConversation(
  list: ConversationList,
  sessionId: string,
  shownByAnotherSeat: boolean,
  now: number,
): Record<string, ConversationItem> {
  const next = { ...list };
  const item = next[sessionId];
  if (item === undefined || shownByAnotherSeat) return next;
  if (hasTurns(item)) next[sessionId] = { ...item, closedAt: now };
  else delete next[sessionId];
  return next;
}

/** The item taken up again (`/resume`, a new turn): no longer closed. */
export function reopened(item: ConversationItem): ConversationItem {
  if (item.closedAt === undefined) return item;
  const { closedAt: _closedAt, ...open } = item;
  return open;
}

/**
 * What `/resume` lists for a seat, most recent first: all owner conversations for an owner seat, only the
 * seat's own conversations otherwise (the scope `closedSessions` used to have). The seat's current one is
 * included so the picker can mark it.
 */
export function conversationsForSeat(
  list: ConversationList,
  seat: { readonly key: string; readonly kind: ConversationKind; readonly currentId: string | undefined },
): ConversationItem[] {
  const items = Object.values(list).filter((item) =>
    seat.kind === "owner-direct" ? item.kind === "owner-direct" : item.origin.seat === seat.key || item.sessionId === seat.currentId,
  );
  return items.sort((a, b) => b.updatedAt - a.updatedAt || (a.sessionId < b.sessionId ? -1 : 1));
}

/** How assembly classifies a seat: the kind of conversation it starts and the channel it is recorded under. */
export type SeatClass = { readonly kind: ConversationKind; readonly pinned: boolean; readonly channel: string };

/**
 * The picker line for a conversation: the first line of its first user message, cut to fit.
 * Empty when there is nothing to show.
 */
export function previewOf(firstUserText: string | undefined): string {
  const firstLine = (firstUserText ?? "").split("\n").find((line) => line.trim() !== "")?.trim() ?? "";
  return firstLine.length > PREVIEW_MAX_CHARS ? `${firstLine.slice(0, PREVIEW_MAX_CHARS - 1)}…` : firstLine;
}

type PreviewEntry = { readonly role: string; readonly runId: string; readonly text?: string };

/**
 * The preview of a conversation as the runtime holds it. A compacted conversation starts with a seeded
 * summary pair whose user line is fixed boilerplate, so the first line the user actually typed is
 * preferred; a conversation that is only the summary falls back to the summary itself. A new project's
 * conversation starts with sponge's own first-run message, which is skipped the same way. A forwarded message
 * shows its own first line, not the mark in front of it.
 */
export function conversationPreview(entries: readonly PreviewEntry[]): string {
  const typed = entries.find((entry) => entry.role === "user" && !isCompactionSeedRunId(entry.runId) && !isProjectKickoff(entry.text ?? ""));
  if (typed) return previewOf(withoutForwardedMark(typed.text ?? ""));
  const summary = entries.find((entry) => entry.role === "assistant" && isCompactionSeedRunId(entry.runId));
  return previewOf(summary?.text);
}

/**
 * Whether a stored preview is settled. An empty one is still to be filled, and so is a first-run message:
 * older builds stored it as the preview, and it gives way to the first line the user typed.
 */
export function isPreviewKnown(preview: string): boolean {
  return preview !== "" && !isProjectKickoff(preview);
}

/**
 * contracts/channels/capabilities.ts
 *
 * Optional channel capabilities the gateway assembly plugs in when a channel has them — today only the
 * Telegram adapter does. They stay out of `ChannelAdapter` on purpose: they promise what only some channels
 * have (a project's own topic, a room restored from a session key), and putting them on the base contract would
 * make every channel promise them. A channel declares one by `implements`; the assembly asks with the guard
 * below instead of keeping its own copy of the signature and casting the registry's adapter to it, so a changed
 * signature fails to compile at the adapter rather than drifting apart in each assembly file.
 *
 * The guards check that the method is there; the type they narrow to is the one the channel declared.
 */
import type { ChannelAdapter } from "./adapter.js";
import type { ApprovalAnswer, ApprovalRequest } from "../security/approval.js";
import type { ChannelMessageOps } from "./message-ops.js";
import type { ConversationFileSender, RunFileSender } from "./file-send.js";
import type { ProjectOpenOutcome } from "../projects/project-admin.js";

/** An approval window for a session, its target restored from the session key. */
export interface SessionApprovalSurface {
  /**
   * `undefined` when the key is not this channel's: the router then tries the next surface. `signal` is the
   * router's deadline: when it aborts, the window closes as timed out (the channel keeps no timer of its own).
   */
  requestApprovalForSession(
    sessionKey: string,
    request: ApprovalRequest,
    signal: AbortSignal,
  ): Promise<ApprovalAnswer> | undefined;
}

/**
 * Opening a project the agent just created in a conversation of its own, next to the asking one (T-818) — in
 * Telegram, a new topic of the owner's 1:1 chat when that conversation is a topic. `off` when the asking
 * conversation has no such place. Never throws.
 */
export interface ProjectTopicOpener {
  openProjectTopic(sessionKey: string, project: string, kickoff: string | undefined): Promise<ProjectOpenOutcome>;
}

/**
 * One room of a channel as out-of-band routing sees it, restored by the channel from a stored origin key
 * (`OriginRoomDelivery`). The routing decides what to send where; the room only knows how.
 */
export interface OriginRoom {
  /** The room's project-binding keys, most specific first (a topic's own key, then the room's). */
  readonly bindingKeys: readonly string[];
  /** Sends to the conversation the key names. Rejects when the send fails. */
  send(body: string): Promise<void>;
  /** Into a project's own topic of the room — only for a key with no topic, on a channel that has them. Never throws. */
  toProjectTopic?(projectId: string, body: string): Promise<"sent" | "off" | "failed">;
}

/**
 * Delivering an out-of-band text to the room a stored origin key names (T-1537). The app's routing (`route`) runs
 * against the room; the channel restores the room from the key and recovers what only it can tell — a topic the
 * owner deleted fails the send, so its binding is cleared and the text is routed once more as the room.
 */
export interface OriginRoomDelivery {
  /**
   * `undefined`, synchronously, when the key names no room of this channel. Otherwise resolves to the session key
   * the text itself landed in (`undefined` when only a held notice was sent), or rejects with the send's failure.
   */
  routeToOriginRoom(sessionKey: string, text: string, routing: OriginRouting): Promise<string | undefined> | undefined;
}

/** What the caller of `routeToOriginRoom` brings: its routing, and a hook that hears a reroute before it is sent. */
export interface OriginRouting {
  route(room: OriginRoom): Promise<void>;
  /**
   * Called once, before resending as the room: `result` when the text itself failed (routed again), `notice` when
   * only the held notice did (that notice alone goes to the room — the text is already kept). `projectId` is the
   * origin key's project.
   */
  onRerouted?(resent: "result" | "notice", projectId: string): void;
}

/** Telling the chats a project was bound to that it is gone (T-819). Never throws. */
export interface DeletedProjectNotice {
  /** `bindingKeys` are the channel keys the project was bound to; the channel picks the ones it owns. */
  notifyProjectDeleted(project: string, bindingKeys: readonly string[]): Promise<void>;
}

export function hasDeletedProjectNotice(
  adapter: ChannelAdapter | undefined,
): adapter is ChannelAdapter & DeletedProjectNotice {
  return adapter !== undefined && "notifyProjectDeleted" in adapter && typeof adapter.notifyProjectDeleted === "function";
}

export function hasSessionApprovalSurface(
  adapter: ChannelAdapter | undefined,
): adapter is ChannelAdapter & SessionApprovalSurface {
  return adapter !== undefined && "requestApprovalForSession" in adapter && typeof adapter.requestApprovalForSession === "function";
}

export function hasProjectTopicOpener(
  adapter: ChannelAdapter | undefined,
): adapter is ChannelAdapter & ProjectTopicOpener {
  return adapter !== undefined && "openProjectTopic" in adapter && typeof adapter.openProjectTopic === "function";
}

export function hasOriginRoomDelivery(
  adapter: ChannelAdapter | undefined,
): adapter is ChannelAdapter & OriginRoomDelivery {
  return adapter !== undefined && "routeToOriginRoom" in adapter && typeof adapter.routeToOriginRoom === "function";
}

/** All three message ops must be there: a channel with only some of them would fail at the tool call instead. */
export function hasChannelMessageOps(
  adapter: ChannelAdapter | undefined,
): adapter is ChannelAdapter & ChannelMessageOps {
  return (
    adapter !== undefined &&
    "reactToIncoming" in adapter &&
    typeof adapter.reactToIncoming === "function" &&
    "replaceOwnMessage" in adapter &&
    typeof adapter.replaceOwnMessage === "function" &&
    "deleteOwnMessage" in adapter &&
    typeof adapter.deleteOwnMessage === "function"
  );
}

/** Sending a file into a live run's conversation (T-1863). */
export function hasRunFileSender(adapter: ChannelAdapter | undefined): adapter is ChannelAdapter & RunFileSender {
  return adapter !== undefined && "sendFileForRun" in adapter && typeof adapter.sendFileForRun === "function";
}

/** Sending a file into the conversation a session key names — where a scheduled result landed (T-1863). */
export function hasConversationFileSender(
  adapter: ChannelAdapter | undefined,
): adapter is ChannelAdapter & ConversationFileSender {
  return adapter !== undefined && "sendFileTo" in adapter && typeof adapter.sendFileTo === "function";
}

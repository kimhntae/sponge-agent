/**
 * app/notifications/out-of-band-router.ts
 *
 * Routing rules for out-of-band notifications (cron results, security alerts, notices), one per kind of receiver:
 *  - CLI/WS (`routeOutOfBandToProject`) — **only to windows that have the target session's project open**.
 *    If none can receive it, the notification is queued in the project inbox.
 *  - a room that follows one project at a time, i.e. Telegram (`routeOutOfBandToRoom`) — a cron result of
 *    another project goes to that project's own window when the channel has one (a topic), else it is queued
 *    in the same inbox and the room gets one line instead.
 * Transport and storage implementations are injected (this module does not know the gateway, a channel
 * adapter, or `MissedInbox` directly).
 */
import { projectIdOfSessionKey } from "../../core/routing/session-key.js";
import { NOTICE_KIND_POLICY, missedKindLiveEvent, type MissedNotification } from "../../contracts/gateway/missed-notifications.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import { errorMessage } from "../../contracts/errors.js";

export type OutOfBandRouterDeps = {
  /**
   * Sends to windows with the project open; returns the count (`InMemoryWsGateway.pushToProject`). The event
   * is the kind's live event (`missedKindLiveEvent`), not the kind itself.
   */
  pushToProject: (projectId: string, event: ReturnType<typeof missedKindLiveEvent>, payload: { sessionKey: string; text: string }) => number;
  /** Queues in the inbox. Returns false if it cannot be written (`MissedInbox.append`). */
  appendMissed: (projectId: string, item: MissedNotification) => boolean;
  logger: StructuredLogger;
  now?: () => number;
};

/** True when at least one open window received the text; false when it was queued in the inbox (or dropped). */
export function routeOutOfBandToProject(
  deps: OutOfBandRouterDeps,
  target: { sessionKey: string },
  kind: MissedNotification["kind"],
  text: string,
): boolean {
  const projectId = projectIdOfSessionKey(target.sessionKey);
  const delivered = deps.pushToProject(projectId, missedKindLiveEvent(kind), { sessionKey: target.sessionKey, text });
  if (delivered > 0) return true;
  const queued = deps.appendMissed(projectId, {
    kind,
    sessionKey: target.sessionKey,
    text,
    ts: (deps.now ?? Date.now)(),
  });
  if (queued) {
    deps.logger.info("gateway.oob.queued_missed", { projectId, kind });
  } else {
    deps.logger.warn("gateway.oob.missed_dropped", { projectId, kind, reason: "project_dir_absent" });
  }
  return false;
}

export type OutOfBandRoomDeps = {
  /**
   * The project the receiving room is on now — where a reply typed there would go. Undefined when none can be
   * decided (unreadable registry): the result is then treated as another project's, never sent as this room's.
   */
  roomProject: () => string | undefined;
  /** Sends one text to the room. */
  send: (text: string) => Promise<void>;
  /** Queues in the inbox. Returns false if it cannot be written (`MissedInbox.append`). */
  appendMissed: (projectId: string, item: MissedNotification) => boolean;
  /** The one line that tells the room an item of this kind was kept for `projectId` (`NOTICE_KIND_POLICY.heldCopy`). */
  heldNotice: (projectId: string, kind: MissedNotification["kind"]) => string;
  /**
   * Delivers the body to the project's own window in this channel, if the channel has one right now (a
   * Telegram topic). `off`: no such window, `failed`: it could not be delivered. Absent: the room has none.
   */
  toProjectTopic?: (projectId: string, text: string) => Promise<"sent" | "off" | "failed">;
  logger: StructuredLogger;
  now?: () => number;
};

/**
 * Routing rule for a channel where one room follows one project at a time (Telegram) — **a cron result of
 * another project does not land in the room's conversation.** A reply to it would go to the room's
 * current project, not to the project that produced it. So the body is queued in its project's inbox (the
 * same inbox the CLI reads) and the room gets one line naming the project and the way back.
 *
 * Before holding, the project's own window is tried (`toProjectTopic`): delivered there, a reply goes to the
 * right project, so nothing is held. Only when there is none, or it fails, is the result held.
 *
 * A kind that is not `holdable` (a security alert) is never held: it is urgent, and its audience is the owner,
 * not a project.
 * When the inbox cannot take the result (project folder gone, project unregistered), the body is sent
 * as before instead of being lost, and the loss of the hold is logged.
 */
export async function routeOutOfBandToRoom(
  deps: OutOfBandRoomDeps,
  target: { sessionKey: string },
  kind: MissedNotification["kind"],
  text: string,
): Promise<void> {
  const projectId = projectIdOfSessionKey(target.sessionKey);
  if (!NOTICE_KIND_POLICY[kind].holdable || projectId === deps.roomProject()) {
    await deps.send(text);
    return;
  }
  const topicDelivery = deps.toProjectTopic ? await tryProjectTopic(deps, deps.toProjectTopic, projectId, kind, text) : undefined;
  if (topicDelivery === "sent") {
    deps.logger.info("gateway.oob.sent_to_project_topic", { projectId, kind });
    return;
  }
  const topicField = topicDelivery !== undefined ? { topicDelivery } : {};
  const queued = deps.appendMissed(projectId, {
    kind,
    sessionKey: target.sessionKey,
    text,
    ts: (deps.now ?? Date.now)(),
  });
  if (!queued) {
    deps.logger.warn("gateway.oob.hold_failed", { projectId, kind, reason: "project_dir_absent", ...topicField });
    await deps.send(text);
    return;
  }
  deps.logger.info("gateway.oob.held_for_project", { projectId, kind, ...topicField });
  await deps.send(deps.heldNotice(projectId, kind));
}

/** A throw from the channel counts as `failed`, so the result is still held rather than lost. */
async function tryProjectTopic(
  deps: OutOfBandRoomDeps,
  toProjectTopic: NonNullable<OutOfBandRoomDeps["toProjectTopic"]>,
  projectId: string,
  kind: MissedNotification["kind"],
  text: string,
): Promise<"sent" | "off" | "failed"> {
  try {
    return await toProjectTopic(projectId, text);
  } catch (error) {
    deps.logger.warn("gateway.oob.topic_delivery_error", {
      projectId,
      kind,
      reason: errorMessage(error),
    });
    return "failed";
  }
}

/**
 * adapters/channels/telegram/origin-room.ts
 *
 * Telegram's `OriginRoomDelivery` (T-1537): an out-of-band text for a stored origin key, delivered to the chat (and
 * topic) the key names. The app's routing decides what goes where (`out-of-band-router.ts`, with the room's project
 * from `app/projects/binding.ts`); this file only knows Telegram — how a key names a room, which binding keys the
 * room has, and that a topic the owner deleted shows only as a failed send.
 *
 * A deleted topic: the body that failed is recorded, because what to resend depends on it. When the topic is gone
 * (`forgetDeletedTopic` clears its binding and says so), the text is routed once more as a key with no topic would
 * go. The room send carries no topic, so it cannot fail this way again: a second failure is thrown like any other.
 * If only the held notice failed, the result is already in the inbox, so routing again would keep it twice: the
 * notice alone goes to the room. Any other failure is thrown unchanged.
 *
 * Kept apart from the adapter with its parts injected, so the assembly's tests drive the same path with fakes.
 */
import type { OriginRoom, OriginRouting } from "../../../contracts/channels/capabilities.js";
import { projectIdOfSessionKey } from "../../../core/routing/session-key.js";
import { chatIdToSessionKey, parseTelegramTarget, telegramBindingKey } from "./session-key.js";

export interface TelegramOriginParts {
  /** Sends to the conversation of `sessionKey` (chat and topic restored from it). Rejects when the send fails. */
  readonly sendTo: (sessionKey: string, body: string) => Promise<void>;
  /**
   * Delivers into a project's own topic of the chat, creating the topic when there is none. `onSent` hears the
   * topic the text actually went into. Never throws.
   */
  readonly deliverToProjectTopic?:
    | ((
        chatId: number,
        project: string,
        text: string,
        onSent?: (topicId: number) => void,
      ) => Promise<"sent" | "off" | "failed">)
    | undefined;
  /** After a send to a topic failed: clears the binding of a deleted topic and says true; false otherwise. */
  readonly forgetDeletedTopic?: ((chatId: number, topicId: number, err: unknown) => boolean) | undefined;
}

/**
 * `undefined`, synchronously, when the key names no Telegram chat (its number would be NaN). Otherwise resolves to
 * the key of the conversation the text itself was posted into — never the one of a held notice.
 */
export function routeTelegramOrigin(
  parts: TelegramOriginParts,
  sessionKey: string,
  text: string,
  routing: OriginRouting,
): Promise<string | undefined> | undefined {
  const room = parseTelegramTarget(sessionKey);
  if (!room) return undefined;
  const { chatId } = room;
  let landed: string | undefined;

  const sendTo =
    (key: string) =>
    async (body: string): Promise<void> => {
      await parts.sendTo(key, body);
      if (body === text) landed = key;
    };
  // A topic key's own binding first (each topic of the owner's 1:1 chat in topic mode is one project's window;
  // group topics have no topic binding), then the room's. Only a key with no topic may go to a project topic:
  // a topic key already names its window.
  const roomOf = (topicId: number | undefined, send: (body: string) => Promise<void>): OriginRoom => {
    const topicDelivery = parts.deliverToProjectTopic;
    return {
      bindingKeys: topicId !== undefined ? [telegramBindingKey(chatId, topicId), telegramBindingKey(chatId)] : [telegramBindingKey(chatId)],
      send,
      ...(topicId === undefined && topicDelivery
        ? {
            toProjectTopic: (projectId: string, body: string) =>
              topicDelivery(chatId, projectId, body, (sentTopicId) => {
                if (body === text) landed = chatIdToSessionKey(chatId, projectId, sentTopicId);
              }),
          }
        : {}),
    };
  };

  const deliver = async (): Promise<string | undefined> => {
    const topicId = room.topicId;
    const forget = parts.forgetDeletedTopic;
    if (topicId === undefined || !forget) {
      await routing.route(roomOf(topicId, sendTo(sessionKey)));
      return landed;
    }
    const failed: { body?: string } = {};
    try {
      await routing.route(
        roomOf(topicId, async (body) => {
          try {
            await sendTo(sessionKey)(body);
          } catch (err) {
            failed.body = body;
            throw err;
          }
        }),
      );
      return landed;
    } catch (err) {
      if (failed.body === undefined || !forget(chatId, topicId, err)) throw err;
    }
    const projectId = projectIdOfSessionKey(sessionKey);
    const sendToRoom = sendTo(chatIdToSessionKey(chatId, projectId));
    const resent = failed.body === text ? "result" : "notice";
    routing.onRerouted?.(resent, projectId);
    if (resent === "result") await routing.route(roomOf(undefined, sendToRoom));
    else await sendToRoom(failed.body);
    return landed;
  };
  return deliver();
}

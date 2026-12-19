/**
 * adapters/channels/telegram/destination.ts
 *
 * Where a Telegram message goes: the chat plus an optional forum topic, carried as ONE value. Passing
 * `chatId` and `topicId?` separately let a new call site drop the topic and still compile, so the notice
 * landed in General (T-345, T-350, T-357). `TelegramSender.sendRaw` takes this value, and the topic rule
 * below lives in this one place.
 */
import { TELEGRAM_GENERAL_TOPIC_ID } from "./session-key.js";

export type TgDestination = { readonly chatId: number; readonly topicId?: number };

/** Builds a destination from the loose pair a handler still carries (`topicId` may be absent). */
export function destinationOf(chatId: number, topicId: number | undefined): TgDestination {
  return topicId === undefined ? { chatId } : { chatId, topicId };
}

/**
 * Options that route a send into a forum topic.
 *
 * The General topic (id 1) gets no `message_thread_id` — Telegram rejects a send that carries it.
 * That is not verified against a real forum here; a real forum run checks it (TC-TG-07, which also asks in General).
 * Returns an empty object (never `undefined`) so callers can spread it.
 */
export function threadOptionsOf(dest: TgDestination): { message_thread_id?: number } {
  if (dest.topicId === undefined || dest.topicId === TELEGRAM_GENERAL_TOPIC_ID) return {};
  return { message_thread_id: dest.topicId };
}

/** Whether both land in the same place: the same chat, and the same topic by the rule above. */
export function sameDestination(a: TgDestination, b: TgDestination): boolean {
  return a.chatId === b.chatId && threadOptionsOf(a).message_thread_id === threadOptionsOf(b).message_thread_id;
}

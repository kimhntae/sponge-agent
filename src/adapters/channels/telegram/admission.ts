/**
 * adapters/channels/telegram/admission.ts
 *
 * Admission gate of the Telegram channel: who may reach the bot from which chat, and the one-time notice
 * a refused chat gets. The verdict itself is core's (`core/routing/chat-admission.ts`); this object
 * computes its inputs from the Telegram update and remembers which refused chats were already told.
 *
 * Every inbound handler of the adapter calls `admit` as its **first decision**.
 */
import type { Api } from "grammy";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { resolveChatAdmission } from "../../../core/routing/chat-admission.js";
import type { TelegramText } from "./telegram-text.js";
import { errorMessage } from "../../../contracts/errors.js";

/** Default cap on chats remembered for block notices. The sender count is unbounded, so the set is capped
 * too. */
const DEFAULT_BLOCKED_NOTICE_LIMIT = 10_000;

export type AdmissionVerdict = { admitted: boolean; ownerVerified: boolean; isDirect: boolean };

export type TelegramAdmissionOptions = {
  api: Api;
  logger: StructuredLogger | undefined;
  text: TelegramText;
  ownerId: number | undefined;
  allowedChatIds: readonly number[] | undefined;
  /** Cap on chats remembered for block notices. Past it, chats are blocked silently. Default 10,000. */
  blockedNoticeLimit?: number | undefined;
};

export class TelegramAdmission {
  private readonly api: Api;
  private readonly logger: StructuredLogger | undefined;
  private readonly text: TelegramText;
  private readonly ownerId: number | undefined;
  private readonly allowedChatIds: ReadonlySet<number>;
  private readonly blockedNoticeLimit: number;

  // Chats already sent the block notice. It lives in process memory, so a gateway restart notifies each
  // chat once more. Not merged with the adapter's shared-notice set: that one tracks rooms joined, this one
  // tracks rooms refused, and they change for different reasons.
  private readonly noticedBlockedChats = new Set<number>();

  constructor(options: TelegramAdmissionOptions) {
    this.api = options.api;
    this.logger = options.logger;
    this.text = options.text;
    this.ownerId = options.ownerId;
    this.allowedChatIds = new Set(options.allowedChatIds ?? []);
    this.blockedNoticeLimit = options.blockedNoticeLimit ?? DEFAULT_BLOCKED_NOTICE_LIMIT;
  }

  /**
   * Admission gate: **call it as the first decision in every inbound handler.** When adding a new handler
   * (`bot.on`, `bot.callbackQuery`),
   * omitting this call opens that entry point to chats outside the allowlist.
   *
   * Computes the owner and 1:1 verdicts once here and returns them together. If a handler rewrote the same
   * expression,
   * the gate's values and later permission checks could diverge.
   * Server-side owner check (D16): compares against config ownerId, not a client claim.
   */
  admit(
    source: "message" | "callback",
    chat: { id?: number; type?: string } | undefined,
    fromId: number | undefined,
  ): AdmissionVerdict {
    const ownerVerified = this.ownerId !== undefined && fromId === this.ownerId;
    const isDirect = chat?.type === "private";
    const admission = resolveChatAdmission({
      ownerVerified,
      isDirect,
      chatId: chat?.id,
      allowedChatIds: this.allowedChatIds,
    });
    if (!admission.admitted) {
      // Message body, callback data, and sender are not logged. Only who knocked and where is recorded.
      this.logger?.info("telegram.admission.blocked", {
        chatId: chat?.id ?? null,
        chatType: chat?.type ?? null,
        source,
      });
    }
    return { admitted: admission.admitted, ownerVerified, isDirect };
  }

  /**
   * Sends the block notice **once per chat**. Later messages get nothing.
   *
   * `add` precedes sending to prevent re-notice on every message if sending fails (same as the shared
   * notice). Once the cap is reached, new chats are neither remembered nor notified. It degrades
   * toward silence.
   */
  async noticeBlockedChat(chatId: number | undefined): Promise<void> {
    if (chatId === undefined || this.noticedBlockedChats.has(chatId)) return;
    if (this.noticedBlockedChats.size >= this.blockedNoticeLimit) return;
    this.noticedBlockedChats.add(chatId);
    try {
      await this.api.sendMessage(chatId, this.text.blockedChatNotice(chatId));
    } catch (err: unknown) {
      this.logger?.warn("telegram.admission.notice_failed", {
        chatId,
        error: errorMessage(err),
      });
    }
  }
}

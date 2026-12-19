/**
 * adapters/channels/telegram/resume-picker.ts
 *
 * Telegram's `/resume`: lists the conversations the seat may go back to as buttons (`rsm:<token>`) and moves the
 * seat when one is pressed. What may be listed and when a move is refused (busy, gone) is the runtime's —
 * `RuntimeLike.listConversations`·`resumeConversation`, the same calls as the CLI's `/resume` — so this file
 * only lays the list out and maps a button back to the conversation it stood for.
 *
 * - Owner 1:1 only: a shared chat is not the owner's seat, and a topic keeps its own conversation.
 * - A button carries only a token (`pending-prompts.ts`); the conversation it stands for and the chat and topic
 *   it was shown in stay here. A new list makes the older list's buttons stale, a move spends the list, and a
 *   stale, expired or forged token moves nothing — an old list's button never opens a newer list's item.
 * - Nothing is redrawn after a move (Telegram does not replay history): one line names where the seat is now.
 * - With inline buttons off the list is still shown, with a hint to pick from the CLI.
 */
import { InlineKeyboard, type Api } from "grammy";
import type { RuntimeLike } from "../../../contracts/runtime.js";
import type { ClosedSessionSnapshot } from "../../../contracts/sessions/closed-session.js";
import { normalizeStoreSessionKey } from "../../../core/routing/session-key.js";
import { allowsInlineButtons, type InlineButtonPolicy } from "../../../core/routing/inline-button-policy.js";
import { authorizeOwnerCommand } from "../../../core/security/owner-command-access.js";
import { channelCaller } from "./owner-command-parts.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { errorMessage } from "../../../contracts/errors.js";
import { sendToDestination } from "./telegram-sender.js";
import type { TelegramText } from "./telegram-text.js";
import { PendingPrompts } from "./pending-prompts.js";

export const RESUME_PICK_CALLBACK = /^rsm:([0-9a-f]{16})$/;

/** At most this many conversations are offered, newest first — enough to go back, short enough to read. */
const RESUME_OFFER_MAX = 10;

/** Where `/resume` was asked: the seat and the chat it is shown in. */
export type ResumeOrigin = {
  readonly chatId: number;
  readonly topicId: number | undefined;
  readonly sessionKey: string;
  /** The chat (and topic) the offered list belongs to. */
  readonly convKey: string;
  readonly ownerVerified: boolean;
  readonly isDirect: boolean;
};

export type ResumePickOutcome = "resumed" | "busy" | "expired";

/** What a `/resume` button stands for: the conversation, and where the list was shown. */
type OfferedConversation = {
  readonly sessionId: string;
  readonly chatId: number;
  readonly topicId: number | undefined;
  readonly convKey: string;
};

export class TelegramResumePicker {
  /** Button token → the conversation it offers. */
  private readonly offered: PendingPrompts<OfferedConversation>;

  constructor(
    private readonly options: {
      readonly api: Api;
      readonly runtime: Pick<RuntimeLike, "listConversations" | "resumeConversation">;
      readonly text: TelegramText;
      readonly inlineButtons: InlineButtonPolicy;
      readonly logger?: StructuredLogger | undefined;
      /** The clock of the buttons' lifetime. Defaults to the system clock. */
      readonly nowMs?: (() => number) | undefined;
    },
  ) {
    this.offered = new PendingPrompts<OfferedConversation>({ nowMs: options.nowMs ?? Date.now });
  }

  /** Where a button's list was shown, so the press is resolved there. Undefined for an unknown or expired token. */
  target(token: string): { readonly chatId: number; readonly topicId: number | undefined } | undefined {
    const offer = this.offered.peek(token);
    return offer ? { chatId: offer.chatId, topicId: offer.topicId } : undefined;
  }

  /** Answers `/resume` with the list, or with why it cannot be used here. */
  async show(origin: ResumeOrigin): Promise<void> {
    const { text } = this.options;
    const refusal = this.refusalFor(origin);
    if (refusal !== undefined) {
      await this.send(origin, refusal);
      return;
    }
    const items = this.options.runtime
      .listConversations(normalizeStoreSessionKey(origin.sessionKey))
      .filter((item) => item.current !== true)
      .slice(0, RESUME_OFFER_MAX);
    // A new list makes every earlier button of this chat stale.
    this.offered.dropWhere((offer) => offer.convKey === origin.convKey);
    if (items.length === 0) {
      await this.send(origin, text.resume.empty);
      return;
    }
    const lines = items.map((item, index) => this.lineOf(item, index + 1));
    const buttons = allowsInlineButtons(this.options.inlineButtons);
    const body = [text.resume.title, ...lines, ...(buttons ? [] : [text.resume.buttonsOff])].join("\n");
    const keyboard = buttons
      ? items.reduce((kb, item, index) => {
          const token = this.offered.open({
            sessionId: item.sessionId,
            chatId: origin.chatId,
            topicId: origin.topicId,
            convKey: origin.convKey,
          });
          return kb.text(lines[index] ?? "", `rsm:${token}`).row();
        }, new InlineKeyboard())
      : undefined;
    await this.send(origin, body, keyboard);
  }

  /**
   * A pressed button. The token is looked up among the buttons still live; one that is not (an old list, a spent
   * or expired one, a forged press) or that belongs to another chat moves nothing. `origin` is the seat resolved
   * where the list was shown (`target`). The answer line goes to the chat; the popup is the caller's.
   */
  async pick(origin: ResumeOrigin, token: string): Promise<ResumePickOutcome> {
    if (this.refusalFor(origin) !== undefined) return "expired";
    const offer = this.offered.peek(token);
    if (offer === undefined || offer.convKey !== origin.convKey) return "expired";
    const { sessionId } = offer;
    const result = await this.options.runtime.resumeConversation(normalizeStoreSessionKey(origin.sessionKey), sessionId);
    if (!result.ok) {
      this.options.logger?.info("telegram.resume.refused", { chatId: origin.chatId, reason: result.reason });
      if (result.reason === "busy") {
        await this.send(origin, this.options.text.resume.busy);
        return "busy";
      }
      return "expired";
    }
    this.offered.dropWhere((o) => o.convKey === origin.convKey);
    this.options.logger?.info("telegram.resume.moved", { chatId: origin.chatId, sessionId });
    await this.send(origin, this.options.text.resume.resumed);
    return "resumed";
  }

  /** The access rules decide (`resume`); this only words the refusal. */
  private refusalFor(origin: ResumeOrigin): string | undefined {
    const access = authorizeOwnerCommand(
      "resume",
      channelCaller(origin.ownerVerified, origin.isDirect, origin.sessionKey),
      { forumTopic: origin.topicId !== undefined },
    );
    if (access.ok) return undefined;
    return access.denial === "target-topic" ? this.options.text.resume.topicRefused : this.options.text.resume.ownerOnly;
  }

  private lineOf(item: ClosedSessionSnapshot, n: number): string {
    const { text } = this.options;
    const preview = item.preview.length > 0 ? item.preview : text.resume.untitled;
    return text.resume.item(n, text.channelName(item.channel), preview);
  }

  /** A failed send only logs: the list is a convenience, and the seat has not moved. */
  private async send(origin: ResumeOrigin, body: string, keyboard?: InlineKeyboard): Promise<void> {
    try {
      await sendToDestination(this.options.api, origin, body, {
        ...(keyboard ? { reply_markup: keyboard } : {}),
      });
    } catch (err) {
      this.options.logger?.warn("telegram.resume.send_failed", { chatId: origin.chatId, error: errorMessage(err) });
    }
  }
}

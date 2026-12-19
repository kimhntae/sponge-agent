/**
 * adapters/channels/telegram/skill-draft-buttons.ts
 *
 * The approve and view buttons under a saved skill draft's notice. A press goes to the same service methods as
 * `/skills`, with the trust a message from this chat would get, so a button cannot approve what the command
 * would refuse. The owner commands (`owner-command-handler.ts`) own one of these and forward to it.
 */
import { InlineKeyboard, type Api } from "grammy";
import type { OwnerCommandAdmin } from "../../../contracts/commands/owner-commands.js";
import { allowsInlineButtons, type InlineButtonPolicy } from "../../../core/routing/inline-button-policy.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { buttonCaller, type PromptPlace } from "./owner-command-parts.js";
import { destinationOf } from "./destination.js";
import { PendingPrompts } from "./pending-prompts.js";
import { removeButtons } from "./remove-buttons.js";
import { parseTelegramTarget } from "./session-key.js";
import { splitForTelegram } from "./split.js";
import type { TelegramSender } from "./telegram-sender.js";
import type { TelegramText } from "./telegram-text.js";

/**
 * Buttons under a saved skill draft: `sk:<token>:a` approves, `sk:<token>:s` shows the source. No other
 * notice uses `sk:` tokens (the scheduled run's re-approval notice that also did is gone since T-1179).
 */
export const SKILL_DRAFT_CALLBACK = /^sk:([0-9a-f]{16}):(a|s)$/;

/**
 * How long a skill draft's buttons stay valid: one day. Approving a draft is a judgment made after reading it, so
 * the registry's default (the length of a question-and-answer wait) would expire the button while the owner is
 * still reading. Only the lifetime differs — the cap and "a restart forgets them" are the registry's own rules.
 */
export const SKILL_DRAFT_TTL_MS = 86_400_000;

/** A skill draft button: the draft, the session it was saved in, and where the notice is. */
type SkillDraftButton = PromptPlace & { readonly name: string; readonly sessionKey: string };

/** A press of a skill draft button (`sk:<token>:<a|s>`), after the admission gate let it through. */
export type SkillDraftPress = {
  readonly token: string | undefined;
  readonly action: string | undefined;
  readonly chatId: number | undefined;
  readonly messageId: number | undefined;
  readonly ownerVerified: boolean;
  readonly isDirect: boolean;
  /** Answers the button press with a popup (`undefined`: no popup text). */
  readonly answer: (text: string | undefined) => Promise<unknown>;
};

/** How a skill draft button press ended, for the `telegram.skill_draft.pressed` log. */
type SkillDraftPressOutcome = "shown" | "approved" | "refused" | "forbidden" | "expired" | "unavailable";

/** What a run tells about itself when its notice may carry draft buttons. */
export type SkillDraftRun = { readonly sessionKey: string; readonly showToolArgs: boolean };

export type TelegramSkillDraftButtonsOptions = {
  readonly api: Api;
  readonly sender: TelegramSender;
  readonly logger: StructuredLogger | undefined;
  readonly text: TelegramText;
  readonly service: OwnerCommandAdmin | undefined;
  readonly resolveProject: ((channelKey: string) => string | undefined) | undefined;
  readonly inlineButtons: InlineButtonPolicy;
  readonly nowMs: () => number;
};

export class TelegramSkillDraftButtons {
  private readonly options: TelegramSkillDraftButtonsOptions;
  /** Skill draft button token → the draft (one lifetime rule, `pending-prompts.ts`). */
  private readonly buttons: PendingPrompts<SkillDraftButton>;

  constructor(options: TelegramSkillDraftButtonsOptions) {
    this.options = options;
    this.buttons = new PendingPrompts({ nowMs: options.nowMs, ttlMs: SKILL_DRAFT_TTL_MS });
  }

  /** Drops the buttons of one chat and topic (the topic was deleted). */
  forgetWhere(here: (place: PromptPlace) => boolean): void {
    this.buttons.dropWhere(here);
  }

  /**
   * The approve and view buttons for a saved skill draft, or undefined when the chat gets the sentence
   * alone: only the owner's 1:1 chat (judged when the run started, as for the tool labels), only where the
   * inline button policy allows, and only when this gateway serves `/skills`. A group never sees them.
   */
  skillDraftKeyboard(run: SkillDraftRun, name: string): InlineKeyboard | undefined {
    if (!run.showToolArgs || !allowsInlineButtons(this.options.inlineButtons) || !this.options.service?.available.skills) {
      return undefined;
    }
    // The notice goes to the run's chat and topic, so the buttons answer there.
    const target = parseTelegramTarget(run.sessionKey);
    if (!target) return undefined;
    const token = this.buttons.open({ name, sessionKey: run.sessionKey, chatId: target.chatId, topicId: target.topicId });
    const label = this.options.text.skillDraft;
    return new InlineKeyboard().text(label.approveButton, `sk:${token}:a`).text(label.showButton, `sk:${token}:s`);
  }

  /**
   * A skill draft button. Messages it sends go to the forum topic the buttons sit in; refusals and expiry are a
   * popup only. Every press leaves one `telegram.skill_draft.pressed` log line, so a press that seemed to do
   * nothing can be traced.
   */
  async pressSkillDraft(press: SkillDraftPress): Promise<void> {
    const { api, sender, logger, text } = this.options;
    const { chatId, token } = press;
    const action = press.action === "s" ? "show" : "approve";
    // The notice's own topic, kept with the token: the answers go there. Who may press is the service's call
    // (the presser gets this chat's trust), so a token is not tied to its chat here.
    const draft = token ? this.buttons.peek(token) : undefined;
    const topicId = draft?.topicId;
    const logPress = (outcome: SkillDraftPressOutcome, skill?: string): void => {
      logger?.info("telegram.skill_draft.pressed", {
        chatId,
        topicId,
        action,
        outcome,
        ...(skill === undefined ? {} : { skill }),
      });
    };
    const service = this.options.service;
    if (!service || chatId === undefined) {
      logPress("unavailable");
      await press.answer(text.skillDraft.notPermitted);
      return;
    }
    if (!token || !draft) {
      logPress("expired");
      await press.answer(text.skillDraft.expired);
      return;
    }
    const caller = buttonCaller(this.options.resolveProject, chatId, press.ownerVerified, press.isDirect);
    if (press.action === "s") {
      const shown = await service.showSkill(caller, draft.sessionKey, draft.name);
      const forbidden = !shown.ok && shown.kind === "forbidden";
      logPress(forbidden ? "forbidden" : "shown", draft.name);
      await press.answer(forbidden ? text.skillDraft.notPermitted : undefined);
      if (!forbidden) for (const part of splitForTelegram(shown.text)) await sender.replyToCommand(destinationOf(chatId, topicId), part);
      return;
    }
    const result = await service.approveSkill(caller, draft.sessionKey, draft.name);
    if (!result.ok && result.kind === "forbidden") {
      logPress("forbidden", draft.name);
      await press.answer(text.skillDraft.notPermitted);
      return;
    }
    logPress(result.ok ? "approved" : "refused", draft.name);
    await press.answer(result.ok ? text.skillDraft.approvedPopup : text.skillDraft.failedPopup);
    // A refused approval keeps the buttons: the owner can fix the draft and press again.
    if (result.ok) {
      this.buttons.spend(token);
      if (press.messageId !== undefined) {
        await removeButtons(api, chatId, press.messageId, logger, "telegram.skill_draft.buttons_close_failed");
      }
    }
    await sender.replyToCommand(destinationOf(chatId, topicId), result.text);
  }
}

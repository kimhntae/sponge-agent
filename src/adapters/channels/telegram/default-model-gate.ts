/**
 * adapters/channels/telegram/default-model-gate.ts
 *
 * Holds back a session's first message when the saved default model is no longer among the profiles, asks
 * the user to pick one, and runs the held message once they do (the mismatch is the profile accessor's
 * `defaultModelMismatch`; the first-message rule is core's `blockOnFirstMessage`).
 *
 * **No waiting inside the handler.** `blocks` holds the message (shared holder, reason `model-reselect`),
 * sends the question and returns at once. The answer is a later update: a button press (`pick`) or a text
 * reply (`answerText`). Awaiting the answer in the handler would keep that answer from being dispatched,
 * since grammY handles updates one at a time.
 *
 * **How the question ends.** Only the owner opens and answers it: the pick saves the global default model.
 * A non-owner's button, number, text or command leaves the question and the held message untouched, and a
 * non-owner's first message is not asked at all (it runs on the fallback model, like a second message).
 * - A pick (button, or the number as text, also in a room with buttons): the model is saved, the buttons
 *   are removed, and the held message runs through `resume` as if it had just arrived.
 * - A number outside the list: the question closes and nothing runs (the user starts over).
 * - Any other text: the question closes, the held message is dropped (the user is told), and the caller
 *   handles that text as an ordinary message. The saved model is still gone, so it is asked again.
 * - A forwarded message, whatever it says, never reaches the question: it runs and the question stays (T-2255).
 * - `/stop` or another command: `cancel` closes it with a notice; the caller then handles the command.
 * - Time: the question and the held message live `PROMPT_TTL_MS` (`pending-prompts.ts`); after that the buttons
 *   answer as expired and the next message is handled afresh (and asked again).
 * One question per conversation. Its buttons carry the question's token (`mdl:pick:<token>:<n>`), so a press is
 * answered in the chat and topic the question was asked in, never in one read back from the pressed message.
 *
 * **A question that could not be sent** is taken back at once: the held message is released and `blocks` says
 * false, so the caller runs the message as usual (on the fallback model) instead of losing it.
 */
import { InlineKeyboard, type Api } from "grammy";
import type { Locale } from "../../../contracts/config/locale.js";
import type { RuntimeLike } from "../../../contracts/runtime.js";
import { blockOnFirstMessage } from "../../../core/models/detect-default-model-mismatch.js";
import { allowsInlineButtons, type InlineButtonPolicy } from "../../../core/routing/inline-button-policy.js";
import type { StoreSessionKey } from "../../../core/routing/session-key.js";
import { authorizeOwnerCommand } from "../../../core/security/owner-command-access.js";
import { changeDefaultModel } from "../../../platform/config/model-config.js";
import { channelCaller } from "./owner-command-parts.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import type { ProfilesAccessor } from "../../../contracts/models/profiles-accessor.js";
import type { TelegramApprovals } from "./approvals.js";
import type { HeldTurn, TelegramHeldTurns } from "./held-turns.js";
import { PendingPrompts } from "./pending-prompts.js";
import { removeButtons } from "./remove-buttons.js";
import { errorMessage } from "../../../contracts/errors.js";
import { sendToDestination } from "./telegram-sender.js";
import type { TelegramText } from "./telegram-text.js";

/** Callback data of a model button: `mdl:pick:<question token>:<1-based position in the offered list>`. */
export const MODEL_PICK_CALLBACK = /^mdl:pick:([0-9a-f]{16}):(\d+)$/;

/** Where the held message came from: enough for the adapter to run it as if it had just arrived. */
export type ReselectOrigin = {
  readonly chatId: number;
  readonly topicId: number | undefined;
  readonly convKey: string;
  /** Built by `chatIdToSessionKey`; `RuntimeLike` takes only canonical keys, so it is kept branded. */
  readonly sessionKey: StoreSessionKey;
  readonly ownerVerified: boolean;
  readonly isDirect: boolean;
};

/** How a text reply to an open question was taken. `none`: no question here, handle the text as usual. */
export type ReselectTextOutcome = "picked" | "consumed" | "closed" | "none";

/** How a button press ended. `expired`: no open question (already answered, or the gateway restarted). */
export type ReselectPickOutcome = "picked" | "failed" | "expired";

export type DefaultModelGateOptions = {
  api: Pick<Api, "sendMessage" | "editMessageReplyMarkup">;
  logger: StructuredLogger | undefined;
  text: TelegramText;
  /** Display language of a refused config write. */
  locale: Locale;
  runtime: Pick<RuntimeLike, "getSessionTranscript">;
  approvals: Pick<TelegramApprovals, "isPending">;
  held: TelegramHeldTurns;
  inlineButtons: InlineButtonPolicy;
  profilesAccessor: ProfilesAccessor | undefined;
  configPath: string | undefined;
  /**
   * Runs a released message from where the gate stopped it (after the gate, which it does not re-check).
   * Awaited inside the update that picked the model, so a failure surfaces there instead of vanishing.
   */
  resume: (origin: ReselectOrigin, turn: HeldTurn) => Promise<void>;
  /** The clock of the question's lifetime. Defaults to the system clock. */
  nowMs?: (() => number) | undefined;
};

/**
 * Whether this sender may change the global default model here — open, answer or press the model question.
 * The access rules decide (`model.default`); the gate and the adapter only ask.
 */
export function mayChangeDefaultModel(from: { readonly ownerVerified: boolean; readonly isDirect: boolean; readonly sessionKey: string }): boolean {
  return authorizeOwnerCommand("model.default", channelCaller(from.ownerVerified, from.isDirect, from.sessionKey), {}).ok;
}

/** What the gate keeps for an open question besides the held message itself. */
type OpenQuestion = {
  readonly origin: ReselectOrigin;
  readonly offered: readonly string[];
  /** Set once the question with buttons is sent: the message whose buttons are removed when it closes. */
  questionMessageId: number | undefined;
};

export class DefaultModelGate {
  /** The open questions, one per conversation; a question's token is in its buttons' data. */
  private readonly open: PendingPrompts<OpenQuestion>;

  constructor(private readonly options: DefaultModelGateOptions) {
    this.open = new PendingPrompts<OpenQuestion>({ nowMs: options.nowMs ?? Date.now });
  }

  /** Whether this conversation has an open model question. */
  isPending(convKey: string): boolean {
    return this.options.held.heldReason(convKey) === "model-reselect";
  }

  /**
   * When the saved default model is missing from the profile list and this is the session's first message,
   * holds the message, asks for a model and returns true (the caller stops there). Returns at once: the
   * answer comes as a later update. A non-owner's message is never held: only the owner could answer.
   */
  async blocks(origin: ReselectOrigin, turn: HeldTurn): Promise<boolean> {
    if (!mayChangeDefaultModel(origin)) return false;
    const { api, logger, text, profilesAccessor, configPath, held } = this.options;
    if (!profilesAccessor || !configPath) return false;
    if (held.heldReason(origin.convKey) !== undefined || this.options.approvals.isPending(origin.sessionKey)) return false;
    const transcript = this.options.runtime.getSessionTranscript(origin.sessionKey);
    // The accessor's decision is the only one: the same one models.list and the run's default use (T-346).
    const { profiles, defaultModelMismatch } = await profilesAccessor.getProfiles();
    const check = blockOnFirstMessage(defaultModelMismatch, transcript.length === 0);
    if (!check.blocked) return false;
    if (!held.hold(origin.convKey, "model-reselect", turn)) return false;

    logger?.warn("chat.default-model-mismatch-blocked", {
      sessionKey: origin.sessionKey,
      savedProfileId: check.mismatch.savedProfileId,
      fallbackProfileId: check.mismatch.fallbackProfileId,
    });

    const offered = profilesAccessor.pickerProfiles(profiles).map((p) => p.profileId);
    const list = offered.map((id, i) => `${i + 1}. ${id}`).join("\n");
    // Registered before sending, so a reply racing the send still finds the question.
    const question: OpenQuestion = { origin, offered, questionMessageId: undefined };
    this.open.dropWhere((q) => q.origin.convKey === origin.convKey);
    const token = this.open.open(question);
    const keyboard = allowsInlineButtons(this.options.inlineButtons)
      ? offered.reduce((kb, id, i) => kb.text(id, `mdl:pick:${token}:${i + 1}`).row(), new InlineKeyboard())
      : undefined;
    let sent: { message_id: number };
    try {
      sent = await sendToDestination(api, origin, text.model.reselect(check.mismatch.savedProfileId, list), {
        ...(keyboard ? { reply_markup: keyboard } : {}),
      });
    } catch (err) {
      // Nobody saw the question, so nobody can answer it: take it back and let the message run as usual.
      this.open.dropWhere((q) => q === question);
      held.drop(origin.convKey, "model-reselect");
      logger?.warn("chat.default-model-mismatch-send_failed", { sessionKey: origin.sessionKey, error: errorMessage(err) });
      return false;
    }
    // Only a question with buttons has anything to remove later.
    if (keyboard) question.questionMessageId = sent.message_id;
    return true;
  }

  /** A text reply in a conversation that may have an open question. See the header for each outcome. */
  async answerText(convKey: string, reply: string): Promise<ReselectTextOutcome> {
    const question = this.openQuestion(convKey);
    if (!question) return "none";
    const trimmed = reply.trim();
    if (/^\d+$/.test(trimmed)) {
      const index = Number(trimmed);
      if (index >= 1 && index <= question.offered.length) {
        return (await this.choose(convKey, question, index)) === "picked" ? "picked" : "consumed";
      }
      await this.close(convKey, question);
      await this.say(question.origin, this.options.text.model.notRecognized);
      return "consumed";
    }
    await this.closeByMessage(convKey);
    return "closed";
  }

  /** Closes the open question because an ordinary message came that is no answer to it (a photo, whatever its caption). */
  async closeByMessage(convKey: string): Promise<void> {
    const question = this.openQuestion(convKey);
    if (!question) return;
    await this.close(convKey, question);
    await this.say(question.origin, this.options.text.model.closedByMessage);
  }

  /**
   * A model button press: the question's token and the 1-based position in its offered list. A token that is
   * unknown, spent, expired or of another chat answers as expired.
   */
  async pick(token: string, position: number, chatId: number): Promise<ReselectPickOutcome> {
    const found = this.open.peek(token);
    if (!found || found.origin.chatId !== chatId) return "expired";
    const question = this.openQuestion(found.origin.convKey);
    if (question !== found || position < 1 || position > question.offered.length) return "expired";
    return this.choose(found.origin.convKey, question, position);
  }

  /** Closes the open question with a notice (`/stop`, another command). False when none was open. */
  async cancel(convKey: string): Promise<boolean> {
    const question = this.openQuestion(convKey);
    if (!question) return false;
    await this.close(convKey, question);
    await this.say(question.origin, this.options.text.model.cancelled);
    return true;
  }

  /** The open question of this conversation, dropping a stale record whose held message is gone. */
  private openQuestion(convKey: string): OpenQuestion | undefined {
    const question = this.open.find((q) => q.origin.convKey === convKey)?.value;
    if (question && !this.isPending(convKey)) {
      this.open.dropWhere((q) => q === question);
      return undefined;
    }
    return question;
  }

  private async choose(convKey: string, question: OpenQuestion, position: number): Promise<"picked" | "failed"> {
    const { logger, configPath, held } = this.options;
    const profileId = question.offered[position - 1];
    // Taken before the save, so a second press or reply that arrives meanwhile finds nothing to run.
    const turn = held.release(convKey, "model-reselect");
    this.open.dropWhere((q) => q === question);
    if (profileId === undefined || turn === undefined || configPath === undefined) return "failed";
    await this.removeButtons(question);
    const change = await changeDefaultModel(configPath, profileId, { ...(logger ? { logger } : {}), locale: this.options.locale });
    if (!change.ok) {
      await this.say(question.origin, `⚠️ ${change.text}`);
      return "failed";
    }
    await this.say(question.origin, this.options.text.model.saved(profileId));
    await this.options.resume(question.origin, turn);
    return "picked";
  }

  private async close(convKey: string, question: OpenQuestion): Promise<void> {
    this.options.held.drop(convKey, "model-reselect");
    this.open.dropWhere((q) => q === question);
    await this.removeButtons(question);
  }

  /** Removes the question's buttons. The answer already counted, so a failure only leaves stale buttons. */
  private async removeButtons(question: OpenQuestion): Promise<void> {
    if (question.questionMessageId === undefined) return;
    await removeButtons(
      this.options.api,
      question.origin.chatId,
      question.questionMessageId,
      this.options.logger,
      "chat.default-model-mismatch-buttons_close_failed",
    );
  }

  private async say(origin: ReselectOrigin, body: string): Promise<void> {
    await sendToDestination(this.options.api, origin, body);
  }
}

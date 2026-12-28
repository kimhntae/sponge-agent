/**
 * adapters/channels/telegram/project-topics.ts
 *
 * Topic mode: in the owner's 1:1 chat with the bot's topic mode on, each topic is one project's window.
 *
 * **When it applies.** Only to a message that is in the owner's 1:1 chat (`isDirect && ownerVerified`) and
 * carries a topic id. With topic mode on, Telegram puts every 1:1 input in a topic (the "new chat" tab
 * creates one), and with it off no 1:1 message carries a topic id, so the message itself says which mode
 * is on: no `getMe` at start, no cached flag that goes stale when the owner flips the setting. Everything
 * else (topic mode off, a non-owner 1:1 chat, groups and forum groups) keeps the room binding, exactly as
 * before.
 *
 * **What it holds.** The key choice (topic key or room key), the reverse lookup (which topic of this chat
 * is a project's), the Telegram topic calls (create, rename, delete) and the one message held per unbound
 * topic while the owner picks its project. The rules for `/project use`, `/project new` and the picker are
 * in `owner-command-handler.ts`; who may run them stays the owner command service's verdict, which only
 * ever sees a binding key string.
 *
 * **A deleted topic.** Telegram sends nothing when the owner deletes a topic; the only signal is a later
 * send to it failing with `message thread not found`. `forgetIfDeleted` drops that topic's binding then, and
 * only that one: the project and every other binding stay. What still waits on that topic goes with it: its held
 * message here, and through `onTopicGone` what the owner commands keep for it (picker, create question, buttons). `notify`, `sendToProjectTopic` and the gateway's
 * out-of-band delivery (a cron result or security alert sent to a topic key) all go through it.
 *
 * **A cron result for a project.** `sendToProjectTopic` delivers a scheduled result to its project's topic: the
 * bound topic if there is one, else a new topic named after the project, bound to it (the same `createTopic`
 * that `/project use` uses). A send that finds the topic deleted drops that binding and creates a new topic
 * once. The caller (the adapter) decides first whether topic mode is on; this object never asks Telegram.
 *
 * **Asking whether a topic is alive (T-943).** The picker for an empty topic must know whether the topic a project
 * is bound to still exists, without leaving anything on the owner's screen. `editForumTopic` and `sendChatAction`
 * answer ok for a deleted topic too; what splits the two is a `sendMessage` that replies to a message that does
 * not exist (measured 2026-11-08): a live topic answers `message to be replied not found`, a deleted one
 * `message thread not found`, and neither sends anything. `isTopicGone` uses it. A deleted topic drops its binding
 * (`forgetIfDeleted`); an answer that splits neither way counts as alive, so a live topic's project is never taken
 * by mistake. Should Telegram ever send the probe, the message is deleted at once.
 *
 * The held message sits in the adapter's shared holder (`held-turns.ts`, reason `topic-project`), so a
 * conversation never holds a project question and another question at once. It lives in memory: a gateway
 * restart drops it and the owner sends it again (the picker buttons still bind).
 */
import type { Api } from "grammy";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { TelegramHeldTurns, type HeldTurn } from "./held-turns.js";
import { errorMessage } from "../../../contracts/errors.js";
import { classifySendFailure } from "./send-retry.js";
import { sendToDestination } from "./telegram-sender.js";
import { parseTelegramBindingKey, telegramBindingKey, telegramConversationKey } from "./session-key.js";

/** The project bindings this object reads and clears. The assembly hands over the project store's. */
export type TelegramProjectBindings = {
  resolve(bindingKey: string): string | undefined;
  list(): Record<string, string>;
  clear(bindingKey: string): void;
  /** Binds a key to a project. False when the project is not registered (nothing is written). */
  bind(bindingKey: string, project: string): boolean;
};

/** Where a message or button press came from: enough to tell whether topic mode applies. */
export type TopicScope = {
  readonly chatId: number;
  readonly topicId: number | undefined;
  readonly isDirect: boolean;
  readonly ownerVerified: boolean;
};

/** The first message of an unbound topic, kept until its project is picked. */
export type HeldTopicMessage = HeldTurn;

/** How a send to a topic ended. `gone` means the topic was deleted and its binding is now cleared. */
export type TopicNotifyResult = "sent" | "gone" | "failed";

type TopicApi = Pick<Api, "sendMessage" | "createForumTopic" | "editForumTopic" | "deleteForumTopic"> & {
  /** The raw calls of the probe (`isTopicGone`): they bypass the sender's formatting and the typing indicator. */
  raw: Pick<Api["raw"], "sendMessage" | "deleteMessage">;
};

/** A message id no chat has reached: the probe replies to it. */
const PROBE_REPLY_TO = 2_000_000_000;

const NO_BINDINGS: TelegramProjectBindings = {
  resolve: () => undefined,
  list: () => ({}),
  clear: () => undefined,
  bind: () => false,
};

export class TelegramProjectTopics {
  private readonly api: TopicApi;
  private readonly logger: StructuredLogger | undefined;
  private readonly bindings: TelegramProjectBindings;
  /** The held first messages, shared with the other reasons a conversation can hold one. */
  private readonly held: TelegramHeldTurns;
  /** Told when a topic turns out deleted, so its waits are dropped with the binding. */
  private readonly goneListeners: Array<(chatId: number, topicId: number) => void> = [];

  constructor(options: {
    api: TopicApi;
    logger: StructuredLogger | undefined;
    bindings: TelegramProjectBindings | undefined;
    /** The adapter's shared holder. */
    held: TelegramHeldTurns;
  }) {
    this.api = options.api;
    this.logger = options.logger;
    this.bindings = options.bindings ?? NO_BINDINGS;
    this.held = options.held;
  }

  /** Whether this scope uses topic bindings (see the header). */
  inTopicMode(scope: TopicScope): boolean {
    return scope.isDirect && scope.ownerVerified && scope.topicId !== undefined;
  }

  /** The binding key for this scope: the topic's own key in topic mode, the room key otherwise. */
  bindingKeyFor(scope: TopicScope): string {
    return this.inTopicMode(scope) ? telegramBindingKey(scope.chatId, scope.topicId) : telegramBindingKey(scope.chatId);
  }

  /** The project bound to this scope's key, if any. */
  resolve(scope: TopicScope): string | undefined {
    return this.bindings.resolve(this.bindingKeyFor(scope));
  }

  /** The project bound to a topic of this chat, or to the room itself when `topicId` is undefined. */
  projectAt(chatId: number, topicId: number | undefined): string | undefined {
    return this.bindings.resolve(telegramBindingKey(chatId, topicId));
  }

  /** The topic of this chat bound to `project`, if one is. Other chats' keys and room keys are ignored. */
  topicOf(chatId: number, project: string): number | undefined {
    for (const [key, bound] of Object.entries(this.bindings.list())) {
      if (bound !== project) continue;
      const target = parseTelegramBindingKey(key);
      if (target?.chatId === chatId && target.topicId !== undefined) return target.topicId;
    }
    return undefined;
  }

  /** Every topic of this chat bound to a project, in binding order. Other chats' keys and room keys are ignored. */
  boundTopics(chatId: number): Array<{ readonly topicId: number; readonly project: string }> {
    const out: Array<{ topicId: number; project: string }> = [];
    for (const [key, project] of Object.entries(this.bindings.list())) {
      const target = parseTelegramBindingKey(key);
      if (target?.chatId === chatId && target.topicId !== undefined) out.push({ topicId: target.topicId, project });
    }
    return out;
  }

  /** Creates a topic named `name` in this chat. A failure is logged and gives undefined. */
  async createTopic(chatId: number, name: string): Promise<number | undefined> {
    try {
      const topic = await this.api.createForumTopic(chatId, name);
      this.logger?.info("telegram.topic.created", { chatId, topicId: topic.message_thread_id });
      return topic.message_thread_id;
    } catch (err) {
      this.logger?.warn("telegram.topic.create_failed", { chatId, ...failureFields(err) });
      return undefined;
    }
  }

  /**
   * Sends a cron result into `project`'s topic of this chat, creating and binding the topic when there is none
   * (see the header). `send` does the actual send to a topic and throws on failure. Returns `failed` when
   * nothing could be delivered; every failure is logged here, so the caller only keeps the result.
   */
  async sendToProjectTopic(
    chatId: number,
    project: string,
    send: (topicId: number) => Promise<void>,
  ): Promise<"sent" | "failed"> {
    const existing = this.topicOf(chatId, project);
    if (existing !== undefined) {
      try {
        await send(existing);
        return "sent";
      } catch (err) {
        if (!this.forgetIfDeleted(chatId, existing, err)) {
          this.logger?.warn("telegram.topic.result_send_failed", { chatId, topicId: existing, ...failureFields(err) });
          return "failed";
        }
      }
    }
    const created = await this.createTopic(chatId, project);
    if (created === undefined) return "failed";
    if (!this.bindings.bind(telegramBindingKey(chatId, created), project)) {
      this.logger?.warn("telegram.topic.bind_failed", { chatId, topicId: created });
      await this.deleteTopic(chatId, created);
      return "failed";
    }
    try {
      await send(created);
      return "sent";
    } catch (err) {
      this.logger?.warn("telegram.topic.result_send_failed", { chatId, topicId: created, ...failureFields(err) });
      return "failed";
    }
  }

  /**
   * Creates a topic named after `project` in this chat and binds it to the project — a just-created project's own
   * window (T-818: the agent created it from another topic). A topic that cannot be bound is deleted again, so no
   * empty topic is left. Undefined when nothing was opened; every failure is logged here.
   */
  async openProjectTopic(chatId: number, project: string): Promise<number | undefined> {
    const created = await this.createTopic(chatId, project);
    if (created === undefined) return undefined;
    if (!this.bindings.bind(telegramBindingKey(chatId, created), project)) {
      this.logger?.warn("telegram.topic.bind_failed", { chatId, topicId: created });
      await this.deleteTopic(chatId, created);
      return undefined;
    }
    return created;
  }

  /** Renames a topic to its project's name. Cosmetic: a failure is logged and the binding stands. */
  async renameTopic(chatId: number, topicId: number, name: string): Promise<void> {
    try {
      await this.api.editForumTopic(chatId, topicId, { name });
    } catch (err) {
      this.logger?.warn("telegram.topic.rename_failed", { chatId, topicId, ...failureFields(err) });
    }
  }

  /** Deletes a topic this gateway just created and could not use. A failure is logged, never thrown. */
  async deleteTopic(chatId: number, topicId: number): Promise<void> {
    try {
      await this.api.deleteForumTopic(chatId, topicId);
    } catch (err) {
      this.logger?.warn("telegram.topic.delete_failed", { chatId, topicId, ...failureFields(err) });
    }
  }

  /**
   * Sends one plain line into a topic. If the topic was deleted, clears that topic's binding and says `gone`;
   * any other failure is logged and says `failed` (nothing is cleared).
   */
  async notify(chatId: number, topicId: number, text: string): Promise<TopicNotifyResult> {
    try {
      await sendToDestination(this.api, { chatId, topicId }, text);
      return "sent";
    } catch (err) {
      if (this.forgetIfDeleted(chatId, topicId, err)) return "gone";
      this.logger?.warn("telegram.topic.notify_failed", { chatId, topicId, ...failureFields(err) });
      return "failed";
    }
  }

  /**
   * Whether this topic was deleted, asked without leaving a message (see the header). True means the topic is gone
   * and its binding is now cleared; false means it is alive or could not be told (logged), and nothing changed.
   */
  async isTopicGone(chatId: number, topicId: number): Promise<boolean> {
    try {
      const sent = await this.api.raw.sendMessage({
        chat_id: chatId,
        text: ".",
        message_thread_id: topicId,
        reply_parameters: { message_id: PROBE_REPLY_TO, allow_sending_without_reply: false },
      });
      this.logger?.warn("telegram.topic.probe_delivered", { chatId, topicId });
      await this.api.raw.deleteMessage({ chat_id: chatId, message_id: sent.message_id }).catch((err: unknown) => {
        this.logger?.warn("telegram.topic.probe_delete_failed", { chatId, topicId, ...failureFields(err) });
      });
      return false;
    } catch (err) {
      if (this.forgetIfDeleted(chatId, topicId, err)) return true;
      if (classifySendFailure(err).replyNotFound !== true) {
        this.logger?.warn("telegram.topic.alive_check_failed", { chatId, topicId, ...failureFields(err) });
      }
      return false;
    }
  }

  /**
   * A project was deleted: one line into the topic it was bound to, then a try at renaming the topic to
   * `deletedName` (T-819). The topic stays. A topic already gone gets no rename; the rename is cosmetic.
   */
  async announceProjectDeleted(
    chatId: number,
    topicId: number,
    text: { notice: string; deletedName: string },
  ): Promise<void> {
    if ((await this.notify(chatId, topicId, text.notice)) === "gone") return;
    await this.renameTopic(chatId, topicId, text.deletedName);
  }

  /**
   * When `err` says the topic was deleted, clears that topic's binding (only that one) and says true. Any other
   * failure leaves every binding alone and says false; logging it is the caller's job.
   */
  forgetIfDeleted(chatId: number, topicId: number, err: unknown): boolean {
    if (classifySendFailure(err).threadGone !== true) return false;
    this.bindings.clear(telegramBindingKey(chatId, topicId));
    this.held.dropConversation(telegramConversationKey(chatId, topicId));
    this.logger?.info("telegram.topic.binding_cleared", { chatId, topicId, reason: "thread_not_found" });
    for (const listener of this.goneListeners) {
      try {
        listener(chatId, topicId);
      } catch (listenerErr) {
        // One owner's cleanup failing must not keep the others from dropping their waits.
        this.logger?.warn("telegram.topic.gone_listener_failed", { chatId, topicId, error: errorMessage(listenerErr) });
      }
    }
    return true;
  }

  /** Registers what else to drop when a topic turns out deleted (the owner commands' waits for that topic). */
  onTopicGone(listener: (chatId: number, topicId: number) => void): void {
    this.goneListeners.push(listener);
  }

  /** Whether this unbound topic already holds a message. */
  isHolding(chatId: number, topicId: number): boolean {
    return this.held.heldReason(telegramConversationKey(chatId, topicId)) === "topic-project";
  }

  /** Whether this topic's conversation holds a message for another question (the model question). */
  isHeldElsewhere(chatId: number, topicId: number): boolean {
    const reason = this.held.heldReason(telegramConversationKey(chatId, topicId));
    return reason !== undefined && reason !== "topic-project";
  }

  /** Holds the first message of an unbound topic. A second one is refused (false): the first stays. */
  hold(chatId: number, topicId: number, message: HeldTopicMessage): boolean {
    return this.held.hold(telegramConversationKey(chatId, topicId), "topic-project", message);
  }

  /** Hands back and forgets the held message, so it runs at most once. */
  release(chatId: number, topicId: number): HeldTopicMessage | undefined {
    return this.held.release(telegramConversationKey(chatId, topicId), "topic-project");
  }
}

/** Error code only: Telegram can echo request content (here a project name) back in its description. */
function failureFields(err: unknown): { kind: string; errorCode?: number } {
  const failure = classifySendFailure(err);
  return { kind: failure.kind, ...(failure.errorCode !== undefined ? { errorCode: failure.errorCode } : {}) };
}

/**
 * adapters/channels/telegram/topic-project-flow.ts
 *
 * Topic mode's project flow — a forum topic is one project's window: `/project use` and the picker inside a
 * topic, the first message of a topic with no project yet (bind it, hold it for a pick, or ask whether to create
 * one), the "create a project?" question and the picker's "new project" button. The owner commands
 * (`owner-command-handler.ts`) own one of these and forward to it; the creation itself and the inbox shown after
 * a switch stay theirs and come in through `TopicFlowPort`. Who may do any of it is the service's verdict.
 */
import type { TurnAttached } from "./held-turns.js";
import { InlineKeyboard, type Api } from "grammy";
import type { OwnerCommandAdmin, OwnerCommandCaller } from "../../../contracts/commands/owner-commands.js";
import type { ProjectNameExtraction, ProjectNameExtractor } from "../../../contracts/projects/project-name.js";
import { errorMessage } from "../../../contracts/errors.js";
import { DEFAULT_PROJECT_ID } from "../../../core/routing/session-key.js";
import { allowsInlineButtons, type InlineButtonPolicy } from "../../../core/routing/inline-button-policy.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { destinationOf } from "./destination.js";
import {
  buttonCaller,
  closePicker,
  projectKeyboard,
  type OwnerCommandContext,
  type ProjectPickButton,
  type PromptPlace,
  type StartTelegramRun,
} from "./owner-command-parts.js";
import { PendingPrompts } from "./pending-prompts.js";
import type { TelegramProjectTopics } from "./project-topics.js";
import { chatIdToSessionKey, telegramBindingKey } from "./session-key.js";
import type { TelegramSender } from "./telegram-sender.js";
import type { TelegramText } from "./telegram-text.js";

/**
 * The question an empty topic gets when no project is left to pick (T-817): `prj:ny:<token>` (yes) and
 * `prj:nn:<token>` (no). One question per topic; a new message in that topic, a `/` command or the time limit
 * makes its buttons stale, and the first accepted press spends it.
 */
export const PROJECT_CREATE_CALLBACK = /^prj:(ny|nn):([0-9a-f]{16})$/;

/**
 * Where an empty topic's "create a project?" question stands. `confirm`: the yes/no buttons are up, with the
 * name the model read from the message (or none); its registry token is in the buttons. `name`: the next text in
 * the topic is read as the name. A message with pictures answers neither question (T-2243), as with the approval
 * and model questions: its caption was written about the pictures. A forwarded message neither answers nor closes
 * either one (T-2255): the topic has no project to run it in, so the owner is told to answer the question themselves.
 */
type TopicCreateAsk = PromptPlace &
  ({ readonly stage: "confirm"; readonly name: string | undefined } | { readonly stage: "name" });

/** The project picker shown while an unbound topic holds its first message (T-820). */
type HeldPicker = PromptPlace & { readonly messageId: number };

/** A press of a "create a project?" button, after the admission gate let it through. */
export type ProjectCreatePress = {
  readonly action: string | undefined;
  readonly token: string | undefined;
  readonly chatId: number | undefined;
  /** The message the buttons sit under; its buttons are removed once the press is accepted. */
  readonly messageId: number | undefined;
  readonly ownerVerified: boolean;
  readonly isDirect: boolean;
  /** Answers the button press with a popup (`undefined`: no popup text). */
  readonly answer: (text: string | undefined) => Promise<unknown>;
};

/** A press of the picker's "new project" button (`prj:new:<token>`), after the admission gate let it through. */
export type ProjectNewPress = {
  readonly token: string | undefined;
  readonly chatId: number | undefined;
  /** The picker message the button sits under; its buttons are removed once the press is accepted. */
  readonly messageId: number | undefined;
  readonly ownerVerified: boolean;
  readonly isDirect: boolean;
  /** Answers the button press with a popup (`undefined`: no popup text). */
  readonly answer: (text: string | undefined) => Promise<unknown>;
};

/** The first message of a topic with no project yet, as the adapter hands it over before running it. */
export type UnboundTopicMessage = {
  readonly chatId: number;
  readonly topicId: number;
  readonly caller: OwnerCommandCaller;
  readonly isDirect: boolean;
  readonly ownerVerified: boolean;
  readonly message: string;
  readonly incomingMessageId: number | undefined;
  readonly attached?: TurnAttached | undefined;
  /** Forwarded, so not the owner's own words. */
  readonly forwarded: boolean;
};

/** A picker button press in topic mode, as the owner commands read it from the button. */
export type TopicPick = {
  readonly pickerMessageId: number | undefined;
  readonly ownerVerified: boolean;
  readonly isDirect: boolean;
  readonly answer: (text: string) => Promise<unknown>;
};

/** How `/project use` (or a picker button) ended in topic mode. */
type TopicUseOutcome =
  | { kind: "refused" }
  | { kind: "already" }
  | { kind: "elsewhere"; topicId: number }
  /** The project lives in another topic, and this topic holds its first message: that message does not run there. */
  | { kind: "heldElsewhere" }
  | { kind: "boundHere" }
  | { kind: "created"; topicId: number };

/** What the flow asks of the owner commands that own it. */
export type TopicFlowPort = {
  /** `/project new` — creates, says so, starts the first run. True when the project was created. */
  readonly createProject: (
    service: OwnerCommandAdmin,
    ctx: OwnerCommandContext,
    name: string,
    description: string | undefined,
  ) => Promise<boolean>;
  /** After a switch has succeeded, shows the results the project's inbox kept while the chat was elsewhere. */
  readonly showMissed: (chatId: number, topicId: number | undefined, projectId: string) => Promise<void>;
};

export type TelegramTopicProjectFlowOptions = {
  readonly api: Api;
  readonly sender: TelegramSender;
  readonly startRun: StartTelegramRun | undefined;
  readonly logger: StructuredLogger | undefined;
  readonly text: TelegramText;
  readonly service: OwnerCommandAdmin | undefined;
  readonly resolveProject: ((channelKey: string) => string | undefined) | undefined;
  readonly inlineButtons: InlineButtonPolicy;
  readonly topics: TelegramProjectTopics;
  readonly extractProjectName: ProjectNameExtractor | undefined;
  readonly nowMs: () => number;
  /** The `/project` picker's buttons, shared with the owner commands (one registry for every picker). */
  readonly pickButtons: PendingPrompts<ProjectPickButton>;
  readonly port: TopicFlowPort;
};

export class TelegramTopicProjectFlow {
  private readonly api: Api;
  private readonly sender: TelegramSender;
  private readonly startRun: StartTelegramRun | undefined;
  private readonly logger: StructuredLogger | undefined;
  private readonly text: TelegramText;
  private readonly service: OwnerCommandAdmin | undefined;
  private readonly resolveProject: ((channelKey: string) => string | undefined) | undefined;
  private readonly inlineButtons: InlineButtonPolicy;
  private readonly topics: TelegramProjectTopics;
  private readonly extractProjectName: ProjectNameExtractor | undefined;
  private readonly pickButtons: PendingPrompts<ProjectPickButton>;
  private readonly port: TopicFlowPort;
  /** The "create a project?" question of each empty topic (one per topic). */
  private readonly createAsks: PendingPrompts<TopicCreateAsk>;
  /** The project picker of each topic that holds its first message (one per topic). */
  private readonly heldPickers: PendingPrompts<HeldPicker>;

  constructor(options: TelegramTopicProjectFlowOptions) {
    this.api = options.api;
    this.sender = options.sender;
    this.startRun = options.startRun;
    this.logger = options.logger;
    this.text = options.text;
    this.service = options.service;
    this.resolveProject = options.resolveProject;
    this.inlineButtons = options.inlineButtons;
    this.topics = options.topics;
    this.extractProjectName = options.extractProjectName;
    this.pickButtons = options.pickButtons;
    this.port = options.port;
    const registry = { nowMs: options.nowMs };
    this.createAsks = new PendingPrompts(registry);
    this.heldPickers = new PendingPrompts(registry);
  }

  /** Drops the questions and held pickers of one chat and topic (the topic was deleted). */
  forgetWhere(here: (place: PromptPlace) => boolean): void {
    this.createAsks.dropWhere(here);
    this.heldPickers.dropWhere(here);
  }

  /**
   * `/project use <name>` typed in a topic. When it binds this topic and the topic held its first message, the
   * picker shown for it closes and that message runs here.
   */
  async useCommand(service: OwnerCommandAdmin, ctx: OwnerCommandContext, topicId: number, name: string): Promise<void> {
    const { chatId, caller } = ctx;
    const outcome = await this.useInTopic(service, caller, chatId, topicId, name);
    if (outcome.kind === "boundHere" && this.topics.isHolding(chatId, topicId)) {
      await closePicker(this.api, this.logger, chatId, this.heldPickerOf(chatId, topicId));
      this.runHeld(chatId, topicId, name, ctx.ownerVerified, ctx.isDirect);
    }
  }

  /**
   * A picker button in topic mode: the same rule as `/project use` in that topic. If the topic held its
   * first message while waiting for this pick, that message now runs, in the topic the project lives in.
   */
  async pick(
    service: OwnerCommandAdmin,
    caller: OwnerCommandCaller,
    pick: TopicPick,
    chatId: number,
    topicId: number,
    name: string,
  ): Promise<void> {
    const outcome = await this.useInTopic(service, caller, chatId, topicId, name);
    if (outcome.kind === "refused") {
      await pick.answer(this.text.project.switchFailedPopup);
      return;
    }
    if (outcome.kind === "heldElsewhere") {
      // The held message stays and the picker keeps its buttons, so a project without a topic can still be picked.
      await pick.answer(this.text.project.switchFailedPopup);
      return;
    }
    await pick.answer(this.text.project.switchedPopup(name));
    this.pickButtons.dropWhere((b) => b.chatId === chatId && b.topicId === topicId);
    await closePicker(this.api, this.logger, chatId, pick.pickerMessageId);
    if (outcome.kind === "boundHere") this.runHeld(chatId, topicId, name, pick.ownerVerified, pick.isDirect);
  }

  /**
   * Runs the first message this topic held, here, now that the topic is bound to `name`. A message held for
   * a pick only ever runs in the topic it was sent in (T-820).
   */
  private runHeld(chatId: number, topicId: number, name: string, ownerVerified: boolean, isDirect: boolean): void {
    const held = this.topics.release(chatId, topicId);
    if (!held) return;
    this.dropHeldPicker(chatId, topicId);
    this.startRun?.({
      chatId,
      topicId,
      sessionKey: chatIdToSessionKey(chatId, name, topicId),
      message: held.message,
      ownerVerified,
      isDirect,
      incomingMessageId: held.incomingMessageId,
      attached: held.attached,
      forwarded: held.forwarded,
    });
  }

  /**
   * The projects an empty topic may take: those with no topic of their own in this chat (T-817), plus those whose
   * topic turns out to be deleted (T-943 — each such connection is dropped by the check, `reclaimed` counts them).
   * A project bound to a topic that is alive stays out. The checks run side by side and leave nothing on screen.
   */
  async freeProjects(chatId: number, projects: readonly string[]): Promise<{ free: string[]; reclaimed: number }> {
    const verdicts = await Promise.all(
      projects.map(async (name) => {
        const topic = this.topics.topicOf(chatId, name);
        if (topic === undefined) return "free" as const;
        return (await this.topics.isTopicGone(chatId, topic)) ? ("reclaimed" as const) : ("bound" as const);
      }),
    );
    return {
      free: projects.filter((_, i) => verdicts[i] !== "bound"),
      reclaimed: verdicts.filter((v) => v === "reclaimed").length,
    };
  }

  /**
   * `/project use <name>` in a topic (topic mode — a topic is one project's window and does not switch):
   * - this topic is already `name`: say so;
   * - another topic of this chat is `name`: post a line there (so it lights up) and point to it here — if
   *   that topic was deleted, its binding is dropped and the next rule applies;
   * - this topic has no project yet: bind it to `name` and rename it;
   * - otherwise: create a `name` topic, bind it, and answer there.
   * Every binding change goes through the service with that topic's key, so the service still decides who
   * may switch and whether `name` exists; nothing is created before it agreed.
   */
  private async useInTopic(
    service: OwnerCommandAdmin,
    caller: OwnerCommandCaller,
    chatId: number,
    topicId: number,
    name: string,
  ): Promise<TopicUseOutcome> {
    const here = telegramBindingKey(chatId, topicId);
    const sendHere = (body: string) => this.sender.sendWithThread(destinationOf(chatId, topicId), body);
    const use = (bindingKey: string) =>
      service.dispatch(caller, { name: "project", command: { kind: "use", name } }, { sessionKey: chatIdToSessionKey(chatId, undefined, topicId), bindingKey });
    const refusal = service.admit(caller, "project.use", { bindingKey: here });
    if (refusal) {
      await sendHere(refusal.text);
      return { kind: "refused" };
    }
    const current = this.topics.projectAt(chatId, topicId);
    if (current === name) {
      await sendHere(this.text.project.topicAlready(name));
      return { kind: "already" };
    }
    const existing = this.topics.topicOf(chatId, name);
    if (existing !== undefined && existing !== topicId) {
      const confirmed = await use(telegramBindingKey(chatId, existing));
      if (!confirmed.ok) {
        await sendHere(confirmed.text);
        return { kind: "refused" };
      }
      // The notice also tells whether that topic still exists. A held topic's message does not move there (T-820),
      // so the notice only says where the project lives instead of "continues here".
      const holding = this.topics.isHolding(chatId, topicId);
      const notice = holding ? this.text.project.topicLivesHere(name) : this.text.project.topicContinueHere(name);
      const notified = await this.topics.notify(chatId, existing, notice);
      if (notified !== "gone") {
        if (holding) {
          await sendHere(this.text.project.topicHeldElsewhere(name));
          return { kind: "heldElsewhere" };
        }
        await sendHere(this.text.project.topicElsewhere(name));
        await this.port.showMissed(chatId, existing, name);
        return { kind: "elsewhere", topicId: existing };
      }
    }
    if (current === undefined) {
      const bound = await use(here);
      await sendHere(bound.text);
      if (!bound.ok) return { kind: "refused" };
      await this.topics.renameTopic(chatId, topicId, name);
      await this.port.showMissed(chatId, topicId, name);
      return { kind: "boundHere" };
    }
    // Confirm the project exists before making a topic for it, so a typo leaves no empty topic behind.
    const listed = service.listProjects(caller, here);
    if (listed.ok && !listed.projects.includes(name)) {
      const missing = await use(here);
      await sendHere(missing.text);
      return { kind: "refused" };
    }
    const created = await this.topics.createTopic(chatId, name);
    if (created === undefined) {
      await sendHere(this.text.project.topicCreateFailed(name));
      return { kind: "refused" };
    }
    const bound = await use(telegramBindingKey(chatId, created));
    if (!bound.ok) {
      await this.topics.deleteTopic(chatId, created);
      await sendHere(bound.text);
      return { kind: "refused" };
    }
    await this.sender.sendWithThread(destinationOf(chatId, created), bound.text);
    await this.port.showMissed(chatId, created, name);
    await sendHere(this.text.project.topicCreated(name));
    return { kind: "created", topicId: created };
  }

  /**
   * The first message of a topic with no project yet (topic mode). Returns false when the message should
   * run as before (no projects, or the service refuses to list them); otherwise this took it:
   * - one project: bind the topic to it, rename the topic, run the message there;
   * - buttons not allowed here: bind to the room's last project (or the default one), say so, run it;
   * - several projects: hold the message and show the `/project` picker in the topic — the pick binds the
   *   topic and runs the held message. A second message before the pick is answered, not held.
   * Only projects that have no topic of their own in this chat count (T-817): picking one that has would send
   * the message to that topic and leave this one empty. A project whose topic was deleted counts as having none
   * (T-943). When every project has a live topic, the owner is asked whether to create one here (`offerCreate`)
   * and this message does not run. The picker ends with a "new project" button that takes the same way; a single
   * free project is bound at once only if no deleted topic was among them.
   */
  async openUnboundTopic(input: UnboundTopicMessage): Promise<boolean> {
    const { chatId, topicId, caller } = input;
    const service = this.service;
    if (!service) return false;
    const sendHere = (body: string) => this.sender.sendWithThread(destinationOf(chatId, topicId), body);
    if (this.topics.isHolding(chatId, topicId)) {
      await sendHere(this.text.project.topicPickFirst);
      return true;
    }
    const ask = this.liveCreateAsk(chatId, topicId);
    if (ask && input.forwarded) {
      await this.sayNotAnAnswer(input, ask.stage === "name" ? this.text.project.topicForwardedNotName : this.text.project.topicForwardedNotAnswer);
      return true;
    }
    if (ask?.stage === "name" && input.attached === undefined) {
      await this.answerNameAsk(service, input);
      return true;
    }
    // A question this message does not answer is open: it is closed (its buttons go stale) and the message goes on
    // as any message of this topic would, which may ask again.
    if (ask) this.endTopicCreateAsk(chatId, topicId);
    const here = telegramBindingKey(chatId, topicId);
    const listed = service.listProjects(caller, here);
    if (!listed.ok || listed.projects.length === 0) return false;
    const { free, reclaimed } = await this.freeProjects(chatId, listed.projects);
    // Only a forwarded message gets here past an open model question. A conversation has one question at a time
    // (`held-turns.ts`), so nothing more is asked and the message is not held.
    const behindQuestion = this.topics.isHeldElsewhere(chatId, topicId);
    if (free.length === 0) {
      if (behindQuestion) {
        await this.sayNotAnAnswer(input, this.text.project.topicForwardedNotAnswer);
        return true;
      }
      await this.offerCreate(service, input);
      return true;
    }
    const bindAndRun = async (name: string, notice: string | undefined): Promise<boolean> => {
      const bound = service.useProject(caller, here, name);
      if (!bound.ok) return false;
      await this.topics.renameTopic(chatId, topicId, name);
      if (notice !== undefined) await sendHere(notice);
      this.startRun?.({
        chatId,
        topicId,
        sessionKey: chatIdToSessionKey(chatId, name, topicId),
        message: input.message,
        ownerVerified: input.ownerVerified,
        isDirect: input.isDirect,
        incomingMessageId: input.incomingMessageId,
        attached: input.attached,
        forwarded: input.forwarded,
      });
      return true;
    };
    const [only] = free;
    if (free.length === 1 && reclaimed === 0 && only !== undefined) return bindAndRun(only, undefined);
    if (!allowsInlineButtons(this.inlineButtons)) {
      const room = this.topics.projectAt(chatId, undefined);
      const fallback =
        room !== undefined && free.includes(room) ? room : free.includes(DEFAULT_PROJECT_ID) ? DEFAULT_PROJECT_ID : only;
      if (fallback === undefined) return false;
      return bindAndRun(fallback, this.text.project.topicBoundDefault(fallback));
    }
    if (behindQuestion) {
      await this.sayNotAnAnswer(input, this.text.project.topicForwardedNotAnswer);
      return true;
    }
    this.topics.hold(chatId, topicId, {
      message: input.message,
      incomingMessageId: input.incomingMessageId,
      attached: input.attached,
      forwarded: input.forwarded,
    });
    this.logger?.info("telegram.topic.pick_offered", { chatId, topicId, count: free.length, reclaimed });
    const keyboard = projectKeyboard(this.pickButtons, free, undefined, { chatId, topicId, bindingKey: here }, this.text.project.topicPickNew);
    let picker: { message_id?: number } | undefined;
    try {
      picker = await this.sender.sendRaw(destinationOf(chatId, topicId), this.text.project.topicPick, { reply_markup: keyboard });
    } catch (err) {
      // Nobody saw the picker, so nothing would ever release the message: it is let go and runs as before.
      this.topics.release(chatId, topicId);
      this.pickButtons.dropWhere((b) => b.chatId === chatId && b.topicId === topicId);
      this.logger?.warn("telegram.topic.pick_send_failed", { chatId, topicId, error: errorMessage(err) });
      return false;
    }
    if (typeof picker?.message_id === "number") {
      this.dropHeldPicker(chatId, topicId);
      this.heldPickers.open({ chatId, topicId, messageId: picker.message_id });
    }
    return true;
  }

  /** Tells the owner that a forwarded message was not taken; the open question stays as it is. */
  private async sayNotAnAnswer(input: UnboundTopicMessage, line: string): Promise<void> {
    const place = destinationOf(input.chatId, input.topicId);
    if (input.attached !== undefined) await this.sender.sendWithThread(place, this.text[input.attached.kind].notKept);
    await this.sender.sendWithThread(place, line);
  }

  /** The picker message of a topic that holds its first message, if one is up. */
  private heldPickerOf(chatId: number, topicId: number): number | undefined {
    return this.heldPickers.find((p) => p.chatId === chatId && p.topicId === topicId)?.value.messageId;
  }

  private dropHeldPicker(chatId: number, topicId: number): void {
    this.heldPickers.dropWhere((p) => p.chatId === chatId && p.topicId === topicId);
  }

  /**
   * An empty topic with no project left to pick (T-817). The message that brought it here does not run: it
   * belongs to no project yet. Where buttons are allowed, the model reads a name from it and the owner is asked
   * "create '<name>'?" (or, with no name, whether to create one at all); where they are not, the owner is asked
   * for the name straight away. A forwarded message is not the owner's words, so no name is read from it
   * (T-2270): the owner is told so and asked to type one, buttons or not. Nothing is created before the service
   * agreed (`createProject`).
   */
  private async offerCreate(service: OwnerCommandAdmin, input: UnboundTopicMessage): Promise<void> {
    const { chatId, topicId, caller } = input;
    const sendHere = (body: string) => this.sender.sendWithThread(destinationOf(chatId, topicId), body);
    // The message's pictures or file are let go: they are not kept for the project that may follow.
    if (input.attached !== undefined) await sendHere(this.text[input.attached.kind].notKept);
    const refusal = service.admit(caller, "project.create", { bindingKey: telegramBindingKey(chatId, topicId) });
    if (refusal) {
      await sendHere(refusal.text);
      return;
    }
    const buttons = allowsInlineButtons(this.inlineButtons);
    if (input.forwarded || !buttons) {
      this.askCreate({ chatId, topicId, stage: "name" });
      this.logger?.info("telegram.topic.create_offered", { chatId, topicId, buttons, named: false });
      await sendHere(input.forwarded ? this.text.project.topicForwardedNotName : this.text.project.topicCreateAskName);
      return;
    }
    const found = await this.extractName(input);
    const name = found.kind === "named" ? found.name : undefined;
    // A name the creation would refuse on the naming rule is not offered: the reason is said and the name asked
    // (the same text `createProject` would give after the button, so one press is not spent for nothing).
    const rule = name !== undefined ? service.checkProjectName(name) : undefined;
    if (rule !== undefined) {
      this.askCreate({ chatId, topicId, stage: "name" });
      this.logger?.info("telegram.topic.create_offered", { chatId, topicId, buttons: true, named: false, refused: "name_rule" });
      await sendHere(rule);
      await sendHere(this.text.project.topicCreateAskName);
      return;
    }
    const token = this.askCreate({ chatId, topicId, stage: "confirm", name });
    this.logger?.info("telegram.topic.create_offered", { chatId, topicId, buttons: true, named: name !== undefined });
    const text = this.text.project;
    const keyboard = new InlineKeyboard().text(text.topicCreateYes, `prj:ny:${token}`).text(text.topicCreateNo, `prj:nn:${token}`);
    await this.sender.sendRaw(destinationOf(chatId, topicId), name !== undefined ? text.topicCreateAskNamed(name) : text.topicCreateAsk, {
      reply_markup: keyboard,
    });
  }

  /**
   * The picker's "new project" button (T-943). It spends the message the topic held: that message does not run
   * (it belongs to no project yet; its pictures are said to be unused) and the topic goes through the same question as an empty topic with nothing
   * to pick (`offerCreate`). A press with no held message (already spent, a restart) answers as expired.
   */
  async pressTopicNew(press: ProjectNewPress): Promise<void> {
    const { chatId } = press;
    // The picker's own chat and topic, kept with the token — not read back from the pressed message.
    const button = press.token !== undefined ? this.pickButtons.peek(press.token) : undefined;
    const topicId = button?.topicId;
    const log = (outcome: string): void => {
      this.logger?.info("telegram.topic.new_pressed", { chatId, topicId, outcome });
    };
    const service = this.service;
    if (!service || chatId === undefined) {
      log("unavailable");
      await press.answer(this.text.project.notPermitted);
      return;
    }
    if (button?.kind !== "new" || button.chatId !== chatId || topicId === undefined) {
      log("expired");
      await press.answer(this.text.project.topicCreateExpired);
      return;
    }
    if (!this.topics.isHolding(chatId, topicId)) {
      log("expired");
      await press.answer(this.text.project.topicCreateExpired);
      return;
    }
    const caller = buttonCaller(this.resolveProject, chatId, press.ownerVerified, press.isDirect);
    const refusal = service.admit(caller, "project.create", { bindingKey: telegramBindingKey(chatId, topicId) });
    if (refusal) {
      log("forbidden");
      await press.answer(this.text.project.notPermitted);
      return;
    }
    const held = this.topics.release(chatId, topicId);
    if (!held) {
      log("expired");
      await press.answer(this.text.project.topicCreateExpired);
      return;
    }
    this.dropHeldPicker(chatId, topicId);
    this.pickButtons.dropWhere((b) => b.chatId === chatId && b.topicId === topicId);
    log("offered");
    await press.answer(undefined);
    await closePicker(this.api, this.logger, chatId, press.messageId);
    await this.offerCreate(service, {
      chatId,
      topicId,
      caller,
      isDirect: press.isDirect,
      ownerVerified: press.ownerVerified,
      message: held.message,
      incomingMessageId: held.incomingMessageId,
      attached: held.attached,
      forwarded: held.forwarded,
    });
  }

  /**
   * The text an empty topic got while waiting for a project name: the model reads the name from it and the
   * project is created at once (the owner typed the name, so it is not asked again). No name, a failed read or
   * a name the service refuses (its reason is said first) asks for the name again.
   */
  private async answerNameAsk(service: OwnerCommandAdmin, input: UnboundTopicMessage): Promise<void> {
    const { chatId, topicId, caller } = input;
    const sendHere = (body: string) => this.sender.sendWithThread(destinationOf(chatId, topicId), body);
    const refusal = service.admit(caller, "project.create", { bindingKey: telegramBindingKey(chatId, topicId) });
    if (refusal) {
      this.endTopicCreateAsk(chatId, topicId);
      await sendHere(refusal.text);
      return;
    }
    const found = await this.extractName(input);
    if (found.kind === "named") {
      this.endTopicCreateAsk(chatId, topicId);
      // A naming-rule refusal is said as its reason alone, the way the first message's name is (T-1808); any
      // other failed creation keeps the text `createProject` says.
      const rule = service.checkProjectName(found.name);
      if (rule !== undefined) await sendHere(rule);
      else if (await this.port.createProject(service, this.unboundContext(input), found.name, undefined)) return;
    }
    this.askCreate({ chatId, topicId, stage: "name" });
    await sendHere(this.text.project.topicCreateAskName);
  }

  /** Reads a project name from the message. A missing extractor or a failed call is logged and gives `failed`. */
  private async extractName(input: UnboundTopicMessage): Promise<ProjectNameExtraction> {
    const { chatId, topicId } = input;
    // Pictures or a file without a caption: there is nothing to read a name from.
    if (input.message === "") return { kind: "none" };
    const found: ProjectNameExtraction = this.extractProjectName
      ? await this.extractProjectName.extract(input.message)
      : { kind: "failed", reason: "unavailable" };
    if (found.kind === "failed") {
      this.logger?.warn("telegram.topic.name_extract_failed", { chatId, topicId, reason: found.reason });
    }
    return found;
  }

  /** The open "create a project?" question of this topic, if it has one and its time is not up. */
  private liveCreateAsk(chatId: number, topicId: number): TopicCreateAsk | undefined {
    return this.createAsks.find((a) => a.chatId === chatId && a.topicId === topicId)?.value;
  }

  /** Opens this topic's question (replacing an earlier one, whose buttons go stale). Returns its token. */
  private askCreate(ask: TopicCreateAsk): string {
    this.endTopicCreateAsk(ask.chatId, ask.topicId);
    return this.createAsks.open(ask);
  }

  /**
   * Ends this topic's "create a project?" question, if one is open: a `/` command came instead of an answer
   * (it runs as a command). Its buttons answer as expired from now on.
   */
  endTopicCreateAsk(chatId: number, topicId: number | undefined): void {
    if (topicId === undefined) return;
    this.createAsks.dropWhere((a) => a.chatId === chatId && a.topicId === topicId);
  }

  /**
   * A "create a project?" button. A token that is unknown, spent, stale (a newer message or a command came)
   * or past its time limit answers as expired and creates nothing. The presser gets the trust a message from
   * this chat would get and the service decides (`project.create`); a refused press spends nothing.
   * [no] closes the question. [yes] with a name creates it here through `createProject` — the same call as
   * `/project new` — and [yes] without one asks for the name.
   */
  async pressTopicCreate(press: ProjectCreatePress): Promise<void> {
    const { chatId } = press;
    const action = press.action === "ny" ? "yes" : "no";
    // The topic is known once the token is found; a press that finds nothing logs none.
    let loggedTopicId: number | undefined;
    const log = (outcome: string): void => {
      this.logger?.info("telegram.topic.create_pressed", { chatId, topicId: loggedTopicId, action, outcome });
    };
    const service = this.service;
    if (!service || chatId === undefined) {
      log("unavailable");
      await press.answer(this.text.project.notPermitted);
      return;
    }
    // The question's own chat and topic, kept with its token — not read back from the pressed message.
    const ask = press.token !== undefined ? this.createAsks.peek(press.token) : undefined;
    loggedTopicId = ask?.topicId;
    if (ask?.stage !== "confirm" || ask.chatId !== chatId || ask.topicId === undefined) {
      log("expired");
      await press.answer(this.text.project.topicCreateExpired);
      return;
    }
    const topicId = ask.topicId;
    const caller = buttonCaller(this.resolveProject, chatId, press.ownerVerified, press.isDirect);
    if (service.admit(caller, "project.create", { bindingKey: telegramBindingKey(chatId, topicId) })) {
      log("forbidden");
      await press.answer(this.text.project.notPermitted);
      return;
    }
    this.endTopicCreateAsk(chatId, topicId);
    await press.answer(undefined);
    await closePicker(this.api, this.logger, chatId, press.messageId);
    const sendHere = (body: string) => this.sender.sendWithThread(destinationOf(chatId, topicId), body);
    if (action === "no") {
      log("declined");
      await sendHere(this.text.project.topicCreateDeclined);
      return;
    }
    const askName = async (): Promise<void> => {
      this.askCreate({ chatId, topicId, stage: "name" });
      await sendHere(this.text.project.topicCreateAskName);
    };
    if (ask.name === undefined) {
      log("asked_name");
      await askName();
      return;
    }
    const ctx: OwnerCommandContext = {
      chatId,
      topicId,
      caller,
      isDirect: press.isDirect,
      ownerVerified: press.ownerVerified,
      sessionKey: chatIdToSessionKey(chatId, undefined, topicId),
    };
    // The name passed the rule when it was offered; it is checked again so a refusal here has the same shape (T-1808).
    const rule = service.checkProjectName(ask.name);
    if (rule !== undefined) {
      log("refused");
      await sendHere(rule);
      await askName();
      return;
    }
    const created = await this.port.createProject(service, ctx, ask.name, undefined);
    log(created ? "created" : "refused");
    if (!created) await askName();
  }

  /** The command context of an empty topic's message, for the create path `/project new` takes. */
  private unboundContext(input: UnboundTopicMessage): OwnerCommandContext {
    return {
      chatId: input.chatId,
      topicId: input.topicId,
      caller: input.caller,
      isDirect: input.isDirect,
      ownerVerified: input.ownerVerified,
      sessionKey: chatIdToSessionKey(input.chatId, undefined, input.topicId),
    };
  }
}

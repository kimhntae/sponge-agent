/**
 * adapters/channels/telegram/owner-command-handler.ts
 *
 * The owner commands on Telegram: `/grants`, `/bypass`, `/structure`, `/project` (with the project picker, the
 * delete buttons, and the first run of a new project), `/skills` and `/browser`. The service
 * (`OwnerCommandAdmin`, shared with the gateway RPC handlers) decides who may run them, which method a parsed
 * command runs, what a text that did not parse gets, and words every answer; this object parses the text and
 * shows the result in the chat, in the forum topic the command came from. Two flows live in their own files and are reached through this one:
 * topic mode's project flow (`topic-project-flow.ts`) and the skill draft buttons (`skill-draft-buttons.ts`).
 * What `/project delete` does next is `core/commands/project-delete-plan.ts`; the missed-results inbox is
 * delivered by the injected `deliverMissed` (`app/projects/missed-delivery.ts`), so this only shows it.
 */
import type { ProjectOpenOutcome } from "../../../contracts/projects/project-admin.js";
import { InlineKeyboard, type Api } from "grammy";
import type { Locale } from "../../../contracts/config/locale.js";
import type { OwnerCommandAdmin, OwnerCommandCaller, OwnerCommandResult } from "../../../contracts/commands/owner-commands.js";
import type { OwnerCommandScope, ProjectCommand } from "../../../contracts/commands/owner-commands.js";
import { parseOwnerCommand, parseSkillsCommand, type SkillsCommand } from "../../../core/commands/owner-command-parse.js";
import { ownerCommandText, projectDeleteExclusions, type OwnerCommandText } from "../../../core/commands/owner-command-text.js";
import { planProjectDelete } from "../../../core/commands/project-delete-plan.js";
import { projectIdOfSessionKey } from "../../../core/routing/session-key.js";
import { allowsInlineButtons, type InlineButtonPolicy } from "../../../core/routing/inline-button-policy.js";
import type { MissedNotifications } from "../../../contracts/gateway/missed-notifications.js";
import type { DeliverMissed } from "../../../contracts/projects/missed-delivery.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { formatProjectTable, PROJECT_TABLE_PHONE_WIDTH } from "../../../core/projects/project-table.js";
import { escapeTelegramHtml } from "./markdown-html.js";
import type { TelegramProjectTopics } from "./project-topics.js";
import { chatIdToSessionKey, telegramBindingKey } from "./session-key.js";
import { PendingPrompts } from "./pending-prompts.js";
import type { ProjectNameExtractor } from "../../../contracts/projects/project-name.js";
import { missedMessage, missedProgress, type MissedProgress } from "./missed-results.js";
import type { HeldFile } from "../../../contracts/projects/missed-inbox-file.js";
import { checkHeldFile } from "../../../platform/fs/held-file.js";
import { splitForTelegram } from "./split.js";
import { destinationOf } from "./destination.js";
import type { TelegramSender } from "./telegram-sender.js";
import type { TelegramText } from "./telegram-text.js";
import { errorMessage } from "../../../contracts/errors.js";
import {
  buttonCaller,
  closePicker,
  projectKeyboard,
  type OwnerCommandContext,
  type ProjectPickButton,
  type PromptPlace,
  type StartTelegramRun,
} from "./owner-command-parts.js";
import {
  TelegramTopicProjectFlow,
  type ProjectCreatePress,
  type ProjectNewPress,
  type UnboundTopicMessage,
} from "./topic-project-flow.js";
import { TELEGRAM_OWNER_SERVICE_COMMANDS, type TelegramOwnerServiceCommand } from "./commands.js";
import { TelegramSkillDraftButtons, type SkillDraftPress, type SkillDraftRun } from "./skill-draft-buttons.js";
import { SYSTEM_ABORT_AFTER, type AbortAfter } from "./polling-supervisor.js";

/**
 * How long one delivery of a project's inbox may spend sending to Telegram (every part together), T-1835.
 * The delivery holds the project's lane while it sends (`app/projects/missed-delivery.ts`), and a CLI window of
 * the same project opening meanwhile waits in that lane inside `session.init`, whose RPC reply deadline is 30
 * seconds (`ws-repl-client.ts`). Up to two Telegram deliveries of one project can queue ahead of it (the
 * owner's next message and a receive-recovery or held-inbox push), so 10 seconds each still leaves the window
 * a third of its deadline. A normal send takes about a second per part.
 */
export const MISSED_SEND_DEADLINE_MS = 10_000;

/** The inbox send ran past `MISSED_SEND_DEADLINE_MS`; what was taken goes back to the inbox. */
class MissedSendDeadlineError extends Error {
  constructor(ms: number) {
    super(`missed inbox send passed its ${ms} ms deadline`);
    this.name = "MissedSendDeadlineError";
  }
}

/**
 * Waits for `work` until `deadline` aborts, then gives up waiting with `MissedSendDeadlineError`. The request
 * itself is not cancelled: the sender's call shape stays as it is (`sendRaw`), and a request that already reached
 * Telegram would show anyway. The sender starts no further request once the same signal aborted. The late result is
 * still observed here, so a late rejection is not unhandled.
 */
function beforeDeadline<T>(work: Promise<T>, deadline: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      deadline.removeEventListener("abort", onAbort);
      reject(new MissedSendDeadlineError(MISSED_SEND_DEADLINE_MS));
    };
    deadline.addEventListener("abort", onAbort);
    work.then(
      (value) => {
        deadline.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err: unknown) => {
        deadline.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

type OwnerCommandName = TelegramOwnerServiceCommand;

const OWNER_COMMAND_NAMES: readonly string[] = TELEGRAM_OWNER_SERVICE_COMMANDS;

/**
 * The `/project` picker: `prj:use:<token>`. A project name may be 64 characters, which with the prefix would pass
 * Telegram's 64-byte callback limit and get the whole keyboard refused, so the name, the chat and topic and the
 * binding the pick acts on stay here (`pending-prompts.ts`, like every button below).
 */
export const PROJECT_USE_CALLBACK = /^prj:use:([0-9a-f]{16})$/;

/**
 * `/project delete` buttons: `prj:del:<token>` picks the project, then `prj:dy:<token>` (yes) or `prj:dn:<token>`
 * (no) answers the confirmation. A token names the project here, like a skill draft button, and is spent by its
 * first accepted press: every button of that chat or topic is forgotten then, so a second press, a stale picker
 * or a confirmation older than the time limit answers as expired and deletes nothing.
 */
export const PROJECT_DELETE_CALLBACK = /^prj:(del|dy|dn):([0-9a-f]{16})$/;

type ProjectDeleteButton = {
  readonly name: string;
  readonly chatId: number;
  readonly topicId: number | undefined;
  /** The binding the delete acts on (the topic's in topic mode), as when the command was typed. */
  readonly bindingKey: string;
  /** `pick`: a project button of the picker; `confirm`: the yes/no of one project. */
  readonly stage: "pick" | "confirm";
  /** The archive folder from the listing that made a `pick` button, named by the question it opens. */
  readonly archiveDir?: string;
};

/** A press of a `/project delete` button, after the admission gate let it through. */
export type ProjectDeletePress = {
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

export function isOwnerCommandName(name: string): name is OwnerCommandName {
  return OWNER_COMMAND_NAMES.includes(name);
}

/** A press of a project-picker button (`prj:use:<token>`), after the admission gate let it through. */
export type ProjectPick = {
  readonly token: string | undefined;
  readonly chatId: number | undefined;
  readonly pickerMessageId: number | undefined;
  readonly ownerVerified: boolean;
  readonly isDirect: boolean;
  /** Answers the button press with a popup. */
  readonly answer: (text: string) => Promise<unknown>;
};

export type TelegramOwnerCommandsOptions = {
  api: Api;
  sender: TelegramSender;
  /** Starts a run in a chat; without it a new project gets no first run (its settings are not drafted). */
  startRun?: StartTelegramRun | undefined;
  logger: StructuredLogger | undefined;
  text: TelegramText;
  locale: Locale;
  service: OwnerCommandAdmin | undefined;
  resolveProject: ((channelKey: string) => string | undefined) | undefined;
  inlineButtons: InlineButtonPolicy;
  /** Topic mode (shared with the adapter). */
  topics: TelegramProjectTopics;
  /**
   * Delivers a project's inbox — results kept while the chat was on another project (`createMissedDelivery`):
   * taken, sent here, put back when the send fails. Without it, switching back shows nothing more.
   */
  deliverMissed?: DeliverMissed | undefined;
  /**
   * The deadline of one inbox send (`MISSED_SEND_DEADLINE_MS`): a signal that aborts after the given time.
   * Defaults to `AbortSignal.timeout`; tests abort it by hand.
   */
  missedSendAbortAfter?: AbortAfter | undefined;
  /**
   * Keeps what was just shown in the conversation it was shown in (T-232): the agent there was not told
   * otherwise. Called only after every part was sent and the inbox let it go. Without it, nothing is recorded.
   */
  recordMissedShown?: ((sessionKey: string, missed: MissedNotifications) => void) | undefined;
  /** The clock of the `/project list` ages and the delete confirmation's time limit. Defaults to the system clock. */
  nowMs?: (() => number) | undefined;
  /**
   * Reads the name of the project the owner asks for from a message (T-817). Without it, an empty topic with
   * nothing to pick always asks without a name.
   */
  extractProjectName?: ProjectNameExtractor | undefined;
};

export class TelegramOwnerCommands {
  private readonly api: Api;
  private readonly sender: TelegramSender;
  private readonly startRun: StartTelegramRun | undefined;
  private readonly logger: StructuredLogger | undefined;
  private readonly text: TelegramText;
  private readonly commandText: OwnerCommandText;
  private readonly service: OwnerCommandAdmin | undefined;
  private readonly resolveProject: ((channelKey: string) => string | undefined) | undefined;
  private readonly inlineButtons: InlineButtonPolicy;
  private readonly topics: TelegramProjectTopics;
  private readonly deliverMissed: DeliverMissed | undefined;
  private readonly missedSendAbortAfter: AbortAfter;
  private readonly recordMissedShown: ((sessionKey: string, missed: MissedNotifications) => void) | undefined;
  // Every button and wait lives in a token registry with one lifetime rule (`pending-prompts.ts`).
  /** `/project delete` button token → what it deletes. */
  private readonly deleteButtons: PendingPrompts<ProjectDeleteButton>;
  /** `/project` picker button token → the project it picks (shared with the topic flow). */
  private readonly pickButtons: PendingPrompts<ProjectPickButton>;
  private readonly nowMs: () => number;
  private readonly topicFlow: TelegramTopicProjectFlow;
  private readonly skillDrafts: TelegramSkillDraftButtons;

  constructor(options: TelegramOwnerCommandsOptions) {
    this.nowMs = options.nowMs ?? Date.now;
    const registry = { nowMs: this.nowMs };
    this.deleteButtons = new PendingPrompts(registry);
    this.pickButtons = new PendingPrompts(registry);
    this.api = options.api;
    this.sender = options.sender;
    this.startRun = options.startRun;
    this.logger = options.logger;
    this.text = options.text;
    this.commandText = ownerCommandText(options.locale);
    this.service = options.service;
    this.resolveProject = options.resolveProject;
    this.inlineButtons = options.inlineButtons;
    this.topics = options.topics;
    this.deliverMissed = options.deliverMissed;
    this.missedSendAbortAfter = options.missedSendAbortAfter ?? SYSTEM_ABORT_AFTER;
    this.recordMissedShown = options.recordMissedShown;
    const shared = {
      api: this.api,
      sender: this.sender,
      logger: this.logger,
      text: this.text,
      service: this.service,
      resolveProject: this.resolveProject,
      inlineButtons: this.inlineButtons,
      nowMs: this.nowMs,
    };
    this.topicFlow = new TelegramTopicProjectFlow({
      ...shared,
      startRun: this.startRun,
      topics: this.topics,
      extractProjectName: options.extractProjectName,
      pickButtons: this.pickButtons,
      port: {
        createProject: (service, ctx, name, description) => this.createProject(service, ctx, name, description),
        showMissed: (chatId, topicId, projectId) => this.showMissed(chatId, topicId, projectId),
      },
    });
    this.skillDrafts = new TelegramSkillDraftButtons(shared);
    // A deleted topic takes its waits with it: nothing is left to answer there.
    this.topics.onTopicGone((chatId, topicId) => this.forgetTopic(chatId, topicId));
  }

  /** Drops every button and wait of one chat and topic. */
  private forgetTopic(chatId: number, topicId: number | undefined): void {
    const here = (place: PromptPlace): boolean => place.chatId === chatId && place.topicId === topicId;
    this.topicFlow.forgetWhere(here);
    this.pickButtons.dropWhere(here);
    this.deleteButtons.dropWhere(here);
    this.skillDrafts.forgetWhere(here);
  }

  /**
   * `/grants [revoke <n>]` · `/bypass [on|off]` · `/structure [apply [n,n]|reject|undo|rename <n> <path>]` · `/project ...` ·
   * `/skills [list | show <name> | approve <name> | on <name> | off <name>]`.
   * The service answers a text that does not parse (refusal, then the not-served notice, then the usage
   * line), so a refusal never depends on what was typed after the command, and runs a parsed one.
   * Answers are sent without a parse mode and split at line boundaries (a structure plan is one
   * operation per line), so a `<` or `&` in a path or file name is shown as itself. `/project` answers
   * with plain messages, the others as replies to the command — all in the forum topic it came from.
   */
  async handle(name: OwnerCommandName, args: string, ctx: OwnerCommandContext): Promise<void> {
    const { chatId, sessionKey, caller, topicId } = ctx;
    const reply = async (body: string): Promise<void> => {
      for (const part of splitForTelegram(body)) await this.sender.replyToCommand(destinationOf(chatId, topicId), part);
    };
    const send = async (body: string): Promise<void> => {
      await this.sender.sendWithThread(destinationOf(chatId, topicId), body);
    };
    const answer = name === "project" ? send : reply;
    const service = this.service;
    if (!service) {
      await answer(this.commandText.unavailable[name]);
      return;
    }
    // In topic mode the topic's own key, so `/project` and its refusals see this topic's project.
    const scope: OwnerCommandScope = { sessionKey, bindingKey: this.topics.bindingKeyFor(ctx) };
    if (name === "skills") {
      await this.handleSkillsCommand(service, args, ctx, scope, reply);
      return;
    }
    const parsed = parseOwnerCommand(name, args);
    if (!parsed.ok) {
      await answer(service.answerUnparsed(caller, name, scope).text);
      return;
    }
    if (parsed.value.name === "project") {
      await this.handleProjectCommand(service, parsed.value.command, ctx, scope);
      return;
    }
    await answer((await service.dispatch(caller, parsed.value, scope)).text);
  }

  /** `/skills` keeps its own order until it gets a request type: the not-served notice comes first. */
  private async handleSkillsCommand(
    service: OwnerCommandAdmin,
    args: string,
    ctx: OwnerCommandContext,
    scope: OwnerCommandScope,
    reply: (body: string) => Promise<void>,
  ): Promise<void> {
    const { caller, sessionKey } = ctx;
    if (!service.available.skills) {
      await reply(this.commandText.unavailable.skills);
      return;
    }
    const command = parseSkillsCommand(args);
    if (!command.ok) {
      await reply(service.answerUnparsed(caller, "skills", scope).text);
      return;
    }
    await reply((await runSkillsCommand(service, caller, sessionKey, command.value)).text);
  }

  /** `/project` switch from the picker's inline keyboard (owner only, decided by the service). */
  async pickProject(pick: ProjectPick): Promise<void> {
    const { chatId } = pick;
    if (!this.service || chatId === undefined) {
      await pick.answer(this.text.project.notPermitted);
      return;
    }
    // The button's own chat, topic and binding, as when the picker was shown — not read back from the press.
    const button = pick.token !== undefined ? this.pickButtons.peek(pick.token) : undefined;
    if (button?.kind !== "project" || button.chatId !== chatId) {
      await pick.answer(this.text.project.pickExpired);
      return;
    }
    const { name, topicId } = button;
    const caller = this.commandCaller(chatId, pick.ownerVerified, pick.isDirect);
    const scope = { chatId, topicId, isDirect: pick.isDirect, ownerVerified: pick.ownerVerified };
    if (this.topics.inTopicMode(scope) && topicId !== undefined) {
      await this.topicFlow.pick(this.service, caller, pick, chatId, topicId, name);
      return;
    }
    const result = this.service.useProject(caller, button.bindingKey, name);
    if (!result.ok && result.kind === "forbidden") {
      await pick.answer(this.text.project.notPermitted);
      return;
    }
    const ok = result.ok;
    await pick.answer(ok ? this.text.project.switchedPopup(name) : this.text.project.switchFailedPopup);
    if (!ok) return;
    // A failed switch keeps the buttons so another project can still be picked; a done one spends the picker.
    this.pickButtons.dropWhere((b) => b.chatId === chatId && b.topicId === topicId);
    await closePicker(this.api, this.logger, chatId, pick.pickerMessageId);
    await this.sender.sendWithThread(destinationOf(chatId, topicId), this.text.project.switchedIndependent(name));
    await this.showMissed(chatId, topicId, name);
  }

  /** The first message of a topic with no project yet (topic mode) — `TelegramTopicProjectFlow.openUnboundTopic`. */
  async openUnboundTopic(input: UnboundTopicMessage): Promise<boolean> {
    return this.topicFlow.openUnboundTopic(input);
  }

  /** The picker's "new project" button (T-943) — `TelegramTopicProjectFlow.pressTopicNew`. */
  async pressTopicNew(press: ProjectNewPress): Promise<void> {
    await this.topicFlow.pressTopicNew(press);
  }

  /** A "create a project?" button — `TelegramTopicProjectFlow.pressTopicCreate`. */
  async pressTopicCreate(press: ProjectCreatePress): Promise<void> {
    await this.topicFlow.pressTopicCreate(press);
  }

  /** A `/` command came instead of an answer to this topic's "create a project?" question: the question ends. */
  endTopicCreateAsk(chatId: number, topicId: number | undefined): void {
    this.topicFlow.endTopicCreateAsk(chatId, topicId);
  }

  /** The approve and view buttons for a saved skill draft — `TelegramSkillDraftButtons.skillDraftKeyboard`. */
  skillDraftKeyboard(run: SkillDraftRun, name: string): InlineKeyboard | undefined {
    return this.skillDrafts.skillDraftKeyboard(run, name);
  }

  /** A skill draft button — `TelegramSkillDraftButtons.pressSkillDraft`. */
  async pressSkillDraft(press: SkillDraftPress): Promise<void> {
    await this.skillDrafts.pressSkillDraft(press);
  }

  /**
   * After a switch has succeeded, shows the results the project's inbox kept while the chat was elsewhere.
   * Only here, never in the shared `useProject`: the CLI empties the same inbox when a window opens on the
   * project, and a switch made from the CLI must leave it for that window.
   */
  private async showMissed(chatId: number, topicId: number | undefined, projectId: string): Promise<void> {
    // The conversation it was sent to has the key a message typed there would have.
    await this.sendMissed(chatId, topicId, projectId, chatIdToSessionKey(chatId, projectId, topicId));
  }

  /**
   * Shows the inbox of the project a message is about to run in, before the run (T-850): a chat that never
   * switches project would otherwise never see what was kept for it. The adapter calls it for the owner's
   * messages only, as `/project` is the owner's. A failed send is logged and the run goes on: the message the
   * owner just typed matters more than the inbox it was shown first.
   */
  async showMissedBeforeTurn(chatId: number, topicId: number | undefined, sessionKey: string): Promise<void> {
    try {
      await this.sendMissed(chatId, topicId, projectIdOfSessionKey(sessionKey), sessionKey);
    } catch (err) {
      this.logger?.warn("telegram.missed.show_failed", { sessionKey, error: errorMessage(err) });
    }
  }

  /**
   * Pushes the inboxes the owner's next message would show, without waiting for one (T-1550): called by the
   * adapter after receiving came back, when what failed to go out meanwhile sits in the inbox. Each target is the
   * owner chat's room or one of its bound topics, with the project and key a message typed there would have, and
   * goes through the same `sendMissed`. One target's failure is logged and the others still go; never rejects.
   * Resolves `true` when every target went out or had nothing kept — the adapter's retry after a failed send
   * (T-1660) stops on it.
   */
  async pushOwnerInbox(
    chatId: number,
    targets: ReadonlyArray<{ readonly topicId: number | undefined; readonly sessionKey: string }>,
  ): Promise<boolean> {
    let clear = true;
    for (const target of targets) {
      try {
        if (!(await this.sendMissed(chatId, target.topicId, projectIdOfSessionKey(target.sessionKey), target.sessionKey))) clear = false;
      } catch (err) {
        clear = false;
        this.logger?.warn("telegram.missed.push_failed", { sessionKey: target.sessionKey, error: errorMessage(err) });
      }
    }
    return clear;
  }

  /**
   * `false` when the send failed and what was not shown went back to the inbox; `true` when it all went out or there
   * was none. The text goes through `TelegramSender.sendText` like a live reply (T-2014). When it stops part-way, the
   * part already on screen is settled here — kept in the conversation, its files sent — and only the rest goes back.
   * A message whose answer never came (the deadline, a transport error) counts as not sent: it may show twice, which
   * beats losing it.
   */
  private async sendMissed(chatId: number, topicId: number | undefined, projectId: string, sessionKey: string): Promise<boolean> {
    if (!this.deliverMissed) return true;
    let timedOut = false;
    /** What has gone out so far; undefined until the first message did. */
    let progress: MissedProgress | undefined;
    const outcome = await this.deliverMissed(projectId, async (missed) => {
      const message = missedMessage(missed, checkHeldFile, this.text.project);
      if (message === undefined) return false;
      // One deadline for the whole send, started once this delivery holds the lane (waiting there does not
      // count). Past it the send ends as failed, so what is left goes back to the inbox and the lane is freed.
      const deadline = this.missedSendAbortAfter(MISSED_SEND_DEADLINE_MS);
      let stopped = false;
      const sending = this.sender.sendText(destinationOf(chatId, topicId), message.segments, {
        signal: deadline,
        onProgress: (rest) => {
          // A request answered after the deadline changes nothing: its text is already back in the inbox.
          if (!stopped) progress = missedProgress(message, rest);
        },
      });
      try {
        await beforeDeadline(sending, deadline);
      } catch (err) {
        stopped = true;
        if (err instanceof MissedSendDeadlineError) timedOut = true;
        if (progress === undefined) throw err;
        return { left: progress.left, error: errorMessage(err) };
      }
      return true;
    });
    if (outcome.kind === "failed") {
      // What was not shown went back to the front of the inbox, so the next message shows it.
      if (outcome.putBackError !== undefined) {
        this.logger?.warn("telegram.missed.put_back_failed", { projectId, error: outcome.putBackError });
      }
      this.logger?.warn("telegram.missed.show_failed", {
        sessionKey,
        error: outcome.error,
        restored: outcome.restored,
        ...(timedOut ? { timedOut: true } : {}),
      });
      // Not put back: the whole batch is still the taken one and comes again, so settling a part now would double it.
      if (outcome.restored) await this.settleShown(chatId, topicId, sessionKey, progress, undefined);
      return false;
    }
    if (outcome.kind === "delivered") await this.settleShown(chatId, topicId, sessionKey, progress, outcome.confirmError);
    return true;
  }

  /** What went out is kept in the conversation, and the files of the items shown to their end follow. */
  private async settleShown(
    chatId: number,
    topicId: number | undefined,
    sessionKey: string,
    progress: MissedProgress | undefined,
    confirmError: string | undefined,
  ): Promise<void> {
    if (progress === undefined) return;
    this.recordShown(sessionKey, progress.shown, confirmError);
    await this.sendHeldFiles(chatId, topicId, progress.files);
  }

  /**
   * A shown item's files, after its text went out, into the same chat and topic. Outside the delivery and its
   * deadline on purpose: the deadline is for the text (T-1835), and an upload past it would put the text back to be
   * shown again. A failed file is logged, not retried — the text already went, as with a live scheduled result.
   */
  private async sendHeldFiles(chatId: number, topicId: number | undefined, files: readonly HeldFile[]): Promise<void> {
    for (const file of files) {
      const sent = await this.sender
        .sendFile(destinationOf(chatId, topicId), file)
        .catch((error: unknown) => ({ ok: false as const, reason: errorMessage(error) }));
      if (!sent.ok) this.logger?.warn("telegram.missed.file_failed", { kind: file.kind, reason: sent.reason });
    }
  }

  /** A failed record must not fail the switch the owner asked for: it is logged and the switch goes on. */
  private recordShown(sessionKey: string, missed: MissedNotifications, confirmError: string | undefined): void {
    const failed = (error: string): void => {
      this.logger?.warn("telegram.project.missed_record_failed", { sessionKey, error });
    };
    if (confirmError !== undefined) {
      failed(confirmError);
      return;
    }
    try {
      this.recordMissedShown?.(sessionKey, missed);
    } catch (err) {
      failed(errorMessage(err));
    }
  }

  /**
   * `/project`: no argument is the switch picker (an inline keyboard; a notice when buttons are not allowed
   * here), `list` is the status table, `use` is text, `delete` picks and confirms with buttons (typed and at
   * once when buttons are not allowed), and `new` creates at once and then starts the new project's first
   * run. Owner DM only, decided by the service like the other owner commands. Every answer goes to the
   * forum topic the command came from.
   */
  private async handleProjectCommand(
    service: OwnerCommandAdmin,
    command: ProjectCommand,
    ctx: OwnerCommandContext,
    scope: OwnerCommandScope,
  ): Promise<void> {
    const { chatId, caller, isDirect, topicId } = ctx;
    const { bindingKey } = scope;
    const send = (body: string) => this.sender.sendWithThread(destinationOf(chatId, topicId), body);
    if (command.kind === "use" && this.topics.inTopicMode(ctx) && topicId !== undefined) {
      await this.topicFlow.useCommand(service, ctx, topicId, command.name);
      return;
    }
    if (command.kind === "use") {
      const result = await service.dispatch(caller, { name: "project", command }, scope);
      await send(result.text);
      if (result.ok) await this.showMissed(chatId, topicId, command.name);
      return;
    }
    if (command.kind === "delete") {
      await this.deleteProject(service, command.name, ctx, scope);
      return;
    }
    if (command.kind === "new") {
      await this.createProject(service, ctx, command.name, command.description);
      return;
    }
    if (command.kind === "list") {
      await this.showProjectTable(service, ctx, scope);
      return;
    }

    const listed = service.listProjects(caller, bindingKey);
    if (!listed.ok || listed.projects.length === 0) {
      await send(listed.text);
      return;
    }
    // With the policy off, **both buttons and list** are withheld: `off` declares the interactive UI unused,
    // and a bare list without buttons would still be that UI.
    if (!allowsInlineButtons(this.inlineButtons)) {
      this.logger?.info("telegram.inline_buttons.suppressed", {
        chatId,
        isDirect,
        policy: this.inlineButtons,
      });
      // The notice points to the typed command instead, so the user is not left at a dead end.
      await send(this.text.project.pickerOff);
      return;
    }

    // A topic holding its first message may only pick a project that has no topic yet, as on the first screen (T-820).
    const holding = topicId !== undefined && this.topics.inTopicMode(ctx) && this.topics.isHolding(chatId, topicId);
    const choices = holding ? (await this.topicFlow.freeProjects(chatId, listed.projects)).free : listed.projects;
    if (choices.length === 0) {
      await send(this.text.project.topicPickNone);
      return;
    }
    const keyboard = projectKeyboard(
      this.pickButtons,
      choices,
      listed.current,
      { chatId, topicId, bindingKey },
      holding ? this.text.project.topicPickNew : undefined,
    );
    await this.sender.sendRaw(destinationOf(chatId, topicId), this.text.project.pick, { reply_markup: keyboard });
  }

  /**
   * `/project list`: the service's rows as a fixed-width table, with the forum topic column in topic mode.
   * Not a picker, so it shows whatever the button policy is, and it never moves a topic.
   */
  private async showProjectTable(service: OwnerCommandAdmin, ctx: OwnerCommandContext, scope: OwnerCommandScope): Promise<void> {
    const { chatId, caller, topicId } = ctx;
    const listed = service.listProjects(caller, scope.bindingKey);
    if (!listed.ok || listed.summaries.length === 0) {
      await this.sender.sendWithThread(destinationOf(chatId, topicId), listed.text);
      return;
    }
    const topics = this.topics.inTopicMode(ctx)
      ? new Map(
          listed.summaries.flatMap((row) => {
            const topic = this.topics.topicOf(chatId, row.name);
            return topic === undefined ? [] : [[row.name, `#${topic}`] as const];
          }),
        )
      : undefined;
    const table = formatProjectTable(listed.summaries, this.commandText.project.table, {
      nowMs: this.nowMs(),
      width: PROJECT_TABLE_PHONE_WIDTH,
      ...(topics ? { topics } : {}),
    });
    const body = `<pre>${escapeTelegramHtml(table)}</pre>\n${escapeTelegramHtml(this.commandText.project.tableFooter)}`;
    await this.sender.sendWithThread(destinationOf(chatId, topicId), body, { parse_mode: "HTML" });
  }

  /**
   * `/project delete [<name>]`, shown as `planProjectDelete` decides. Where buttons are allowed: the pick is the
   * deletable projects as buttons (the chat's own project and those another CLI window has open are left out,
   * with why), and the confirmation is a yes/no question. A request handed to the service where
   * buttons are allowed is unconfirmed, so it is refused there without touching anything; without buttons the typed
   * command is the decision and deletes, and with no name it is the usage line. Whether a project can be deleted is
   * the service's call only: its rows carry `deletable`.
   */
  private async deleteProject(
    service: OwnerCommandAdmin,
    name: string | undefined,
    ctx: OwnerCommandContext,
    scope: OwnerCommandScope,
  ): Promise<void> {
    const { chatId, caller, topicId } = ctx;
    const send = (body: string) => this.sender.sendWithThread(destinationOf(chatId, topicId), body);
    const interactive = allowsInlineButtons(this.inlineButtons);
    let listed: ReturnType<OwnerCommandAdmin["listProjects"]> | undefined;
    if (interactive) {
      listed = service.listProjects(caller, scope.bindingKey);
      if (!listed.ok) {
        await send(listed.text);
        return;
      }
      // A new question makes every earlier delete button of this chat or topic stale.
      this.forgetDeleteButtons(chatId, topicId);
    }
    const plan = planProjectDelete({ name, interactive, rows: listed?.ok ? listed.summaries : undefined });
    const archiveDir = listed?.ok ? listed.archiveDir : undefined;
    if (plan.kind === "done") {
      if (plan.name === undefined) await send(service.answerUnparsed(caller, "project", scope).text);
      else {
        // Where it could ask, this request only fetches the refusal: without `confirmed` the service deletes nothing.
        const command = { kind: "delete", name: plan.name, ...(interactive ? {} : { confirmed: true }) } as const;
        await send((await service.dispatch(caller, { name: "project", command }, scope)).text);
      }
      return;
    }
    if (plan.kind === "confirm") {
      await this.askDeleteConfirm(chatId, topicId, scope.bindingKey, plan.name, archiveDir);
      return;
    }
    const text = this.commandText.project;
    const excluded = listed?.ok ? projectDeleteExclusions(this.commandText, listed.summaries) : [];
    if (plan.candidates.length === 0) {
      await send([text.deleteNone, ...excluded].join("\n"));
      return;
    }
    const keyboard = new InlineKeyboard();
    for (const row of plan.candidates) {
      const token = this.rememberDeleteButton({
        name: row.name,
        chatId,
        topicId,
        bindingKey: scope.bindingKey,
        stage: "pick",
        ...(archiveDir !== undefined ? { archiveDir } : {}),
      });
      keyboard.text(row.name, `prj:del:${token}`).row();
    }
    await this.sender.sendRaw(destinationOf(chatId, topicId), [text.deletePick, ...excluded].join("\n"), {
      reply_markup: keyboard,
    });
  }

  /**
   * The yes/no question for one project; nothing is deleted until [yes] is pressed. `archiveDir` is the
   * service's archive folder, so the question names where the files will actually go.
   */
  private async askDeleteConfirm(
    chatId: number,
    topicId: number | undefined,
    bindingKey: string,
    name: string,
    archiveDir: string | undefined,
  ): Promise<void> {
    const text = this.commandText.project;
    const token = this.rememberDeleteButton({ name, chatId, topicId, bindingKey, stage: "confirm" });
    const keyboard = new InlineKeyboard().text(text.deleteYes, `prj:dy:${token}`).text(text.deleteNo, `prj:dn:${token}`);
    await this.sender.sendRaw(destinationOf(chatId, topicId), text.deleteConfirm(name, archiveDir), { reply_markup: keyboard });
  }

  private rememberDeleteButton(button: ProjectDeleteButton): string {
    return this.deleteButtons.open(button);
  }

  private forgetDeleteButtons(chatId: number, topicId: number | undefined): void {
    this.deleteButtons.dropWhere((button) => button.chatId === chatId && button.topicId === topicId);
  }

  /**
   * A `/project delete` button. A token that is unknown, spent, of another chat, past its time limit, or of the
   * wrong step answers as expired and changes nothing. The presser gets the trust a message from this chat
   * would get, and the service decides (a refused caller spends no token). An accepted press spends every
   * button of that chat or topic and removes the pressed message's buttons; only [yes] deletes, through
   * `deleteProject` — the same call as the typed command.
   */
  async pressProjectDelete(press: ProjectDeletePress): Promise<void> {
    const { chatId, token } = press;
    const action = press.action === "dy" ? "yes" : press.action === "dn" ? "no" : "pick";
    const log = (outcome: string): void => {
      this.logger?.info("telegram.project.delete_pressed", { chatId, action, outcome });
    };
    const service = this.service;
    if (!service || chatId === undefined) {
      log("unavailable");
      await press.answer(this.text.project.notPermitted);
      return;
    }
    const button = token ? this.deleteButtons.peek(token) : undefined;
    const stage = action === "pick" ? "pick" : "confirm";
    if (!button || button.chatId !== chatId || button.stage !== stage) {
      log("expired");
      await press.answer(this.commandText.project.deleteExpired);
      return;
    }
    const caller = this.commandCaller(chatId, press.ownerVerified, press.isDirect);
    if (service.admit(caller, "project.delete", { bindingKey: button.bindingKey })) {
      log("forbidden");
      await press.answer(this.text.project.notPermitted);
      return;
    }
    this.forgetDeleteButtons(button.chatId, button.topicId);
    await press.answer(undefined);
    await closePicker(this.api, this.logger, chatId, press.messageId);
    const send = (body: string) => this.sender.sendWithThread(destinationOf(chatId, button.topicId), body);
    if (action === "pick") {
      log("asked");
      await this.askDeleteConfirm(chatId, button.topicId, button.bindingKey, button.name, button.archiveDir);
      return;
    }
    if (action === "no") {
      log("cancelled");
      await send(this.commandText.project.deleteCancelled);
      return;
    }
    const result = await service.deleteProject(caller, button.bindingKey, button.name, { confirmed: true });
    log(result.ok ? "deleted" : "refused");
    await send(result.text);
  }

  /**
   * `/project new <name> [description]`: creates at once (no questions), says so in this chat and topic,
   * then starts the new project's first run so the agent drafts the settings. The notice does not wait
   * for the model. The run uses the new project's session key for this chat and topic. True when the project
   * was created (the reason of a refusal has been said here). The topic flow creates through this too.
   */
  private async createProject(
    service: OwnerCommandAdmin,
    ctx: OwnerCommandContext,
    name: string,
    description: string | undefined,
  ): Promise<boolean> {
    const { chatId, caller, topicId, isDirect, ownerVerified } = ctx;
    const seed = { name, purpose: description };
    let runTopic = topicId;
    let result: ReturnType<OwnerCommandAdmin["createProject"]>;
    if (this.topics.inTopicMode(ctx) && topicId !== undefined && this.topics.projectAt(chatId, topicId) !== undefined) {
      // Topic mode, and this topic is already another project's window: the new project gets its own topic.
      const created = await this.createProjectTopic(service, ctx, topicId, seed);
      if (created === undefined) return false;
      ({ result, topicId: runTopic } = created);
    } else {
      // Room mode, or a topic with no project yet (that topic becomes the new project's window).
      result = service.createProject(caller, this.topics.bindingKeyFor(ctx), seed);
      await this.sender.sendWithThread(destinationOf(chatId, topicId), result.text);
      if (result.ok && this.topics.inTopicMode(ctx) && topicId !== undefined) {
        await this.topics.renameTopic(chatId, topicId, name);
      }
    }
    if (!result.ok) return false;
    if (result.kickoff === undefined) return true;
    if (!this.startRun) {
      // Logs carry no project names (A-06).
      this.logger?.warn("telegram.project.kickoff_unavailable", { chatId });
      return true;
    }
    this.startRun({
      chatId,
      topicId: runTopic,
      sessionKey: chatIdToSessionKey(chatId, result.current, runTopic),
      message: result.kickoff,
      ownerVerified,
      isDirect,
    });
    return true;
  }

  /**
   * `/project new` from a topic that already has a project: create the topic first (its id is the binding
   * key), then the project bound to it. A refused or failed create deletes the topic again, so no empty
   * topic is left. The refusal is checked before anything is created. Returns undefined when nothing was
   * created (the reason has been said in this topic).
   */
  private async createProjectTopic(
    service: OwnerCommandAdmin,
    ctx: OwnerCommandContext,
    topicId: number,
    seed: { name: string; purpose: string | undefined },
  ): Promise<{ result: ReturnType<OwnerCommandAdmin["createProject"]>; topicId: number } | undefined> {
    const { chatId, caller } = ctx;
    const sendHere = (body: string) => this.sender.sendWithThread(destinationOf(chatId, topicId), body);
    const refusal = service.admit(caller, "project.create", { bindingKey: telegramBindingKey(chatId, topicId) });
    if (refusal) {
      await sendHere(refusal.text);
      return undefined;
    }
    const created = await this.topics.createTopic(chatId, seed.name);
    if (created === undefined) {
      await sendHere(this.text.project.topicCreateFailed(seed.name));
      return undefined;
    }
    const result = service.createProject(caller, telegramBindingKey(chatId, created), seed);
    if (!result.ok) {
      await this.topics.deleteTopic(chatId, created);
      await sendHere(result.text);
      return undefined;
    }
    await this.sender.sendWithThread(destinationOf(chatId, created), result.text);
    await sendHere(this.text.project.topicCreated(seed.name));
    return { result, topicId: created };
  }

  /**
   * Opens a project the agent just created (T-818) in a new topic of the owner's 1:1 chat and starts its first
   * run there — what `/project new` from another project's topic ends with. The caller has checked that the asking
   * conversation is an owner topic. `failed` when no topic could be opened; the project stays either way.
   */
  async openCreatedProject(chatId: number, project: string, kickoff: string | undefined): Promise<ProjectOpenOutcome> {
    const topicId = await this.topics.openProjectTopic(chatId, project);
    if (topicId === undefined) return "failed";
    if (kickoff === undefined) return "opened";
    if (!this.startRun) {
      // Logs carry no project names (A-06).
      this.logger?.warn("telegram.project.kickoff_unavailable", { chatId });
      return "opened";
    }
    this.startRun({
      chatId,
      topicId,
      sessionKey: chatIdToSessionKey(chatId, project, topicId),
      message: kickoff,
      ownerVerified: true,
      isDirect: true,
    });
    return "opened";
  }

  /** The caller of a command arriving as a callback (a button press): the same trust a message would get. */
  private commandCaller(chatId: number, ownerVerified: boolean, isDirect: boolean): OwnerCommandCaller {
    return buttonCaller(this.resolveProject, chatId, ownerVerified, isDirect);
  }
}

/** Hands a parsed `/skills` to the service, which decides whether this caller may run it. */
function runSkillsCommand(
  service: OwnerCommandAdmin,
  caller: OwnerCommandCaller,
  sessionKey: string,
  command: SkillsCommand,
): Promise<OwnerCommandResult> {
  switch (command.kind) {
    case "list":
      return service.listSkills(caller, sessionKey);
    case "show":
      return service.showSkill(caller, sessionKey, command.name);
    case "approve":
      return service.approveSkill(caller, sessionKey, command.name);
    case "switch":
      return service.switchSkill(caller, sessionKey, command.name, command.enabled);
  }
}

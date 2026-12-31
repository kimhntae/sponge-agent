/**
 * adapters/channels/telegram/adapter.ts
 *
 * The Telegram channel: the one `ChannelAdapter` of this folder. It owns the bot connection, registers
 * the inbound handlers, and keeps the **order of steps** an inbound message goes through in one function
 * (`prepareInbound`, for a text and for a photo or a file with its caption, after the admission in `arrive`) — that order is a security contract (admission, then the injection scan,
 * then `/stop`, then `/resume`, then answers to open waits, then commands, then a command only the CLI has,
 * then a turned-off skill called by name, then the run), so it is read
 * top to bottom here rather than assembled from registrations. What each step does lives with its collaborator:
 *
 * - `admission.ts` — who may reach the bot from which chat, and the one-time blocked-chat notice
 * - `approvals.ts` — the outside-path approval window, its buttons and the typed yes/no
 * - `owner-command-handler.ts` — `/grants`, `/bypass`, `/structure`, `/project` and the project picker,
 *   `/skills`, `/browser`; it forwards topic mode's project flow (`topic-project-flow.ts`) and the buttons
 *   under a saved skill draft's notice (`skill-draft-buttons.ts`)
 * - `resume-picker.ts` — `/resume`: the list of earlier conversations and its buttons (owner 1:1 only)
 * - `default-model-gate.ts` — the model question: holding back a first message when the saved default model is
 *   gone and running it once one is picked, and `/model` (owner 1:1 only)
 * - `held-turns.ts` — the one message per conversation held while the bot asks something first (shared by
 *   the project picker of a new topic and the model question)
 * - `photo-intake.ts` — gathering an album and keeping a conversation's messages in order while its pictures come;
 *   `photo-download.ts` — fetching their bytes (T-2229); `file-receive.ts` — fetching and keeping a file (T-2398)
 * - `run-renderer.ts` — drawing a run (preview, tool status, final text, failure notice) and the model's
 *   operations on its own messages
 * - `telegram-sender.ts` — topic routing, splitting, formatting and retrying a send
 *
 * `/stop` stays here: it only calls the renderer, the approvals and the model question in order.
 *
 * Failure boundaries (T-1204): one `bot.catch` takes any handler's throw, logs it and lets the next update
 * run — grammY's default handler would stop polling for good. It also sends one failure line to the chat when
 * that chat is admitted, so the sender is not left waiting for a reply that will never come (T-1519); a
 * failure of that line is only logged. Side notices before a run (the shared-chat notice, the missed
 * inbox) catch their own send failure, so they never cost the message its run. `safeAnswer` is the only caller of
 * `answerCallbackQuery`, since clearing a button's spinner fails often ("query is too old") and must not cut
 * the steps after it. A polling failure is restarted by `polling-supervisor.ts`.
 *
 * No handler waits for a user's answer: grammY handles updates one at a time, so an answer awaited inside a
 * handler could never be dispatched. A question holds its message (`held-turns.ts`) and the answer is a
 * later update; the held message then runs through `continueTurn`, the same tail an ordinary message takes.
 * Nor does a handler wait for pictures or files: such a message runs in its conversation's line (`photo-intake.ts`), and so
 * do the texts sent behind it.
 *
 * Pictures and files are taken only where the owner types (`isTrustRoot`, the owner's 1:1): anyone else's are dropped
 * before anything is fetched, and only the caption goes on. A message of a kind this channel does not take is answered
 * with one line, so nobody waits for a reply to it.
 */
import type { Bot, BotError, Context } from "grammy";
import type { Chat, Message, PhotoSize } from "grammy/types";
import type { ApprovalAnswer, ApprovalRequest } from "../../../contracts/security/approval.js";
import type { Locale } from "../../../contracts/config/locale.js";
import type { MissedNotifications } from "../../../contracts/gateway/missed-notifications.js";
import type { DeliverMissed } from "../../../contracts/projects/missed-delivery.js";
import type { OwnerCommandAdmin, OwnerCommandCaller } from "../../../contracts/commands/owner-commands.js";
import { splitSlashCommand } from "../../../core/commands/owner-command-parse.js";
import type { RuntimeLike } from "../../../contracts/runtime.js";
import type { AutoReplyPipelineLike } from "../../../contracts/runtime.js";
import type { AttemptExecutor } from "../../../contracts/execution.js";
import type { ChannelAdapter, ChannelContext, ChannelHealth } from "../../../contracts/channels/adapter.js";
import type {
  DeletedProjectNotice,
  OriginRoomDelivery,
  OriginRouting,
  ProjectTopicOpener,
  SessionApprovalSurface,
} from "../../../contracts/channels/capabilities.js";
import { routeTelegramOrigin } from "./origin-room.js";
import type { ProjectOpenOutcome } from "../../../contracts/projects/project-admin.js";
import type {
  ChannelMessageOps,
  MessageOpResult,
} from "../../../contracts/channels/message-ops.js";
import type { ConversationFileSender, OutgoingFile, RunFileSender } from "../../../contracts/channels/file-send.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import type { AwakeTimer } from "../../../platform/clock/wake-signal.js";
import {
  chatIdToSessionKey,
  detectForumTopicId,
  parseTelegramBindingKey,
  parseTelegramTarget,
  telegramBindingKey,
  telegramConversationKey,
  type TelegramTarget,
} from "./session-key.js";
import type { StoreSessionKey } from "../../../core/routing/session-key.js";
import { createTelegramBot, telegramFileRoot } from "./create-bot.js";
import { TelegramSender } from "./telegram-sender.js";
import { destinationOf } from "./destination.js";
import { classifySendFailure } from "./send-retry.js";
import { TelegramRunRenderer } from "./run-renderer.js";
import { TelegramAdmission } from "./admission.js";
import { APPROVAL_CALLBACK, TelegramApprovals } from "./approvals.js";
import type { TelegramConversationCommand } from "./commands.js";
import { isOwnerCommandName, PROJECT_DELETE_CALLBACK, PROJECT_USE_CALLBACK, TelegramOwnerCommands } from "./owner-command-handler.js";
import { channelCaller, PROJECT_NEW_CALLBACK } from "./owner-command-parts.js";
import { authorizeOwnerCommand } from "../../../core/security/owner-command-access.js";
import { PROJECT_CREATE_CALLBACK } from "./topic-project-flow.js";
import { SKILL_DRAFT_CALLBACK } from "./skill-draft-buttons.js";
import type { ProjectNameExtractor } from "../../../contracts/projects/project-name.js";
import type { BuiltinSkillAdmin } from "../../../contracts/skills/builtin-admin.js";
import { TelegramProjectTopics } from "./project-topics.js";
import { DefaultModelGate, MODEL_PICK_CALLBACK, mayChangeDefaultModel } from "./default-model-gate.js";
import { RESUME_PICK_CALLBACK, TelegramResumePicker } from "./resume-picker.js";
import { TelegramHeldTurns, type HeldTurn, type TurnAttached, type TurnFile, type TurnPhotos } from "./held-turns.js";
import { MAX_RECEIVED_FILE_MB, TelegramFileReceiver, type TelegramDocument } from "./file-receive.js";
import { TelegramPhotoDownloader } from "./photo-download.js";
import { TelegramPhotoIntake, type Conversation, type PhotoFrame } from "./photo-intake.js";
import type { ReceivedFile, ReceivedFileStore } from "../../../contracts/sessions/received-file.js";
import { MAX_TURN_PICTURES, type TurnPictureRef, type TurnPictureStore } from "../../../contracts/sessions/turn-picture.js";
import { cliOnlyCommandIn, ownerCommandIn, telegramCommandMenu } from "./commands.js";
import { telegramText, type TelegramText } from "./telegram-text.js";
import { ownerCommandText } from "../../../core/commands/owner-command-text.js";
import { isTrustRoot, resolveSessionTrust } from "../../../core/routing/session-trust.js";
import { withFileMark, withPictureMark } from "../../../core/sessions/turn-picture-mark.js";
import { normalizeStoreSessionKey } from "../../../core/routing/session-key.js";
import { markForwarded } from "../../../core/sessions/forwarded-message.js";
import {
  DEFAULT_INLINE_BUTTON_POLICY,
  type InlineButtonPolicy,
} from "../../../core/routing/inline-button-policy.js";
import type { InboundScreen } from "../../../contracts/security/content-scan.js";
import type { ProfilesAccessor } from "../../../contracts/models/profiles-accessor.js";
import { errorMessage } from "../../../contracts/errors.js";
import {
  SYSTEM_ABORT_AFTER,
  SYSTEM_POLLING_TIMERS,
  TelegramPollingSupervisor,
  getUpdatesWatch,
  type AbortAfter,
  type PollingRestartPolicy,
  type PollingTimers,
  type PollingWatchPolicy,
} from "./polling-supervisor.js";
import { HeldInboxRepush } from "./held-inbox-repush.js";

/** The channel label a Telegram turn carries (other seats show `[telegram]`). */
const TELEGRAM_CHANNEL = "telegram";

/** An inbound message's routing, resolved once from its chat, topic and sender. */
type ResolvedTurn = {
  readonly scope: { chatId: number; topicId: number | undefined; isDirect: boolean; ownerVerified: boolean };
  readonly boundProject: string | undefined;
  readonly sessionKey: StoreSessionKey;
  readonly convKey: string;
  readonly sessionTrust: ReturnType<typeof resolveSessionTrust>;
};

/** An admitted message: a text, or photos or a file whose captions are its text (empty when there was none). */
type InboundMessage = {
  readonly chatId: number;
  readonly topicId: number | undefined;
  readonly ownerVerified: boolean;
  readonly isDirect: boolean;
  readonly text: string;
  /** Target of the reaction tool. The model does not know the id, so the adapter binds it to the run. */
  readonly incomingMessageId: number;
  /**
   * Forwarded, so not the sender's own words: it gives no owner command (`ownerCommandIn`), and it neither answers
   * nor closes an open question (T-2255). It is scanned like anyone else's text, and the model is told whose it is
   * not (T-2256).
   */
  readonly forwarded: boolean;
  readonly attached?: TurnAttached;
};

/** A run ready to start. What is `attached` is still to be fetched (`submitWithAttached`). */
type PreparedRun = {
  readonly chatId: number;
  readonly topicId: number | undefined;
  readonly sessionKey: string;
  readonly message: string;
  readonly ownerVerified: boolean;
  readonly isDirect: boolean;
  readonly sessionTrust: ReturnType<typeof resolveSessionTrust>;
  /** The message to react to; absent for a run no message started. */
  readonly incomingMessageId: number | undefined;
  readonly attached?: TurnAttached | undefined;
  /**
   * `message` is still the plain text; the mark for the model is put on it at the submit. Undefined when no message
   * started the run: sponge wrote the text, so it is neither forwarded nor typed.
   */
  readonly forwarded: boolean | undefined;
};

/** Who sent an admitted message, and where. */
type Sender = Pick<InboundMessage, "chatId" | "topicId" | "ownerVerified" | "isDirect">;

/** A message that passed the admission gate. */
type Arrived = { readonly sender: Sender; readonly conversation: Conversation; readonly forwarded: boolean };

/** Who wrote a message and where, as the admission gate asks. */
type Origin = { readonly chat: Chat; readonly from?: { readonly id: number } | undefined };

/** The parts of a message read before its content is. */
type MessageHead = Pick<Message, "message_id" | "is_topic_message" | "message_thread_id" | "media_group_id" | "forward_origin">;

/**
 * The kinds of message a person sends that this channel does not take. Named one by one: a service message (a renamed
 * room, a pinned message) must stay unanswered. A GIF also carries `document`, so these are looked at before files.
 */
const UNSUPPORTED_KINDS = [
  "message:voice",
  "message:audio",
  "message:video",
  "message:video_note",
  "message:sticker",
  "message:animation",
  "message:story",
  "message:contact",
  "message:location",
  "message:venue",
  "message:poll",
  "message:dice",
] as const;

/** The message a pressed inline button sits under (absent when Telegram did not include it). */
type PressedMessage = NonNullable<Context["callbackQuery"]>["message"];

/** A callback that passed the admission gate: who pressed, where, and the message the button sits under. */
type AdmittedCallback = {
  readonly ownerVerified: boolean;
  readonly isDirect: boolean;
  readonly message: PressedMessage;
};

/*
 * Copy lives in `telegram-text.ts`, picked once per adapter by the configured language. Three notices
 * there are worth knowing when reading this file:
 * - the shared-session notice (once per chat): in group chats the output reaches third parties, so they
 *   neither read nor write personal memory (D16). Without telling the user this, "why didn't it remember
 *   yesterday's talk?" is mistaken for a bug.
 * - the blocked-chat notice (once per chat): it includes the chat ID because the owner must put that value
 *   in `allowedChatIds` to allow a group, and there is no other way to find it. The chat ID is not a secret
 *   to members of that room.
 * - the blocked-callback popup: clears the spinner of a button pressed in a denied chat and sends nothing
 *   to the chat.
 */

/** What `routeProject` decided for a message: its project, the registry being unreadable, or no decision. */
export type RoutedProject = string | { readonly unreadable: true } | undefined;

export type TelegramAdapterOptions = {
  token: string;
  /** A test's fake Bot API (`create-bot.ts`). Unset in production: the real Bot API. */
  loopbackApiRoot?: string;
  /**
   * Language of the copy this channel writes. Required: a default here would let an assembly that
   * forgot it settle silently on one language. The gateway passes the language it resolved at boot.
   */
  locale: Locale;
  runtime: RuntimeLike;
  pipeline: AutoReplyPipelineLike;
  executor: { execute: AttemptExecutor };
  logger?: StructuredLogger;
  /**
   * Telegram user ID of the owner (config channels.telegram.ownerId).
   * Basis for server-side owner checks. When unset, no message counts as the owner's (D16).
   */
  ownerId?: number;
  /**
   * Chat IDs to answer besides the owner's 1:1 DM (config channels.telegram.allowedChatIds).
   * Omitted = empty list: everything except the owner DM is blocked. Details:
   * `core/routing/chat-admission.ts`
   */
  allowedChatIds?: readonly number[];
  /**
   * The owner commands `/grants`, `/bypass`, `/structure` and `/project` — the same service the gateway
   * RPC handlers call. It decides who may run them and words every answer; this adapter only parses
   * the text and shows the result. Without it, each command only shows a notice.
   */
  ownerCommands?: OwnerCommandAdmin;
  /** Which project a chat is bound to (D7) — the routing of its messages, not a command. */
  resolveProject?: (channelKey: string) => string | undefined;
  /**
   * The project a message of this room goes to, decided and bound when the room has none yet — the same
   * policy the CLI uses (D7·D18: binding, else the quick-start project, else the first one; an empty registry
   * creates the quick-start project). Unlike `resolveProject`, a lookup used by buttons and deliveries too,
   * this may write, so it is called only where the user sent a message (T-1400). Undefined when the policy
   * failed (logged by the caller); the message then takes the lookup's key. `{ unreadable: true }` when the
   * project registry could not be read: the room is told so and the message does not run (T-1682).
   */
  routeProject?: (channelKey: string) => RoutedProject;
  /**
   * The project an out-of-band text in the room of this binding key is keyed to, read only: its binding, else the
   * project a message typed there would be bound to (`resolveOriginConversation` in `app/projects/binding.ts`, the
   * same choice cron results use — T-1822). It never binds: a delivery is not the owner picking a project. Used for
   * the owner notice and the inbox push of the owner's 1:1 chat with no topic (T-1856), so they land in the
   * conversation the owner's next message goes to. Undefined when no project can be decided (an unreadable
   * registry) or when omitted: the room's lookup key is used, as before.
   */
  deliveryProject?: (bindingKey: string) => string | undefined;
  /**
   * Every chat binding and dropping one, for topic mode (`project-topics.ts`): finding a project's topic,
   * and forgetting a topic the owner deleted. Without them a project's topic is never found (a new one is
   * made) and a deleted topic's binding stays.
   */
  listBindings?: () => Record<string, string>;
  clearBinding?: (channelKey: string) => void;
  /**
   * Binds a key to a project (`ProjectStore.setBinding`): the topic a cron result creates for its project.
   * Without it such a topic is deleted again and the result is held instead.
   */
  setBinding?: (channelKey: string, project: string) => boolean;
  /**
   * Reads, from the first message of an empty topic with no project left to pick, the name of the project the
   * owner asks for (T-817). Without it the owner is asked without a name.
   */
  extractProjectName?: ProjectNameExtractor;
  /**
   * Delivers a project's inbox of results kept while the chat was on another project (`createMissedDelivery`
   * over `MissedInbox`): taken, sent, put back when the send fails, let go once sent.
   */
  deliverMissed?: DeliverMissed;
  /** Keeps the inbox items just shown in the conversation they were shown in (T-232). Never throws. */
  recordMissedShown?: (sessionKey: string, missed: MissedNotifications) => void;
  /**
   * Keeps the rest of an owner's reply that could not be sent in the inbox of the session's project, returning
   * whether it was kept (T-1518). `deliverMissed` shows it before the owner's next message. Without it the loss
   * is only announced.
   */
  holdUndelivered?: (sessionKey: string, text: string) => boolean;
  /**
   * Keeps the pictures the owner sends (T-2229). Without it none can be kept, so each counts as not received and the
   * owner is told.
   */
  turnPictures?: Pick<TurnPictureStore, "save">;
  /** Keeps the files the owner sends (T-2398). Without it each counts as not received and the owner is told. */
  receivedFiles?: Pick<ReceivedFileStore, "save">;
  /**
   * The CLI's command names, without the slash. One typed here that this channel does not have is answered without
   * a run (`cliOnlyCommandIn`). Required: a missed wiring would let the model make the answer up.
   */
  cliCommands: readonly string[];
  /** Answers `/name` of a turned-off bundled skill without a run. Unset: such a message runs like any other. */
  turnedOffSkills?: Pick<BuiltinSkillAdmin, "isTurnedOff">;
  /** The bound of one photo's or file's download (`photo-download.ts`, `file-receive.ts`). When omitted, `AbortSignal.timeout`. */
  photoAbortAfter?: AbortAfter;
  /** For blocking defaultModel mismatches. Shares the same accessor as the gateway. */
  profilesAccessor?: ProfilesAccessor;
  configPath?: string;
  /**
   * Injection scan for every inbound text message, bound to the scan settings by the assembly code
   * (`app/auto-reply/inbound-scan.ts`). Required, so a construction that forgets it does not compile
   * instead of silently skipping the scan.
   */
  screenInbound: InboundScreen;
  /**
   * Whether the interactive lists come with buttons (`on` · `off`). When omitted, `on`.
   */
  inlineButtons?: InlineButtonPolicy;
  /**
   * Project root of the session. Used to shorten paths to root-relative ones in the tool labels of the owner
   * DM preview
   * (`toolDisplayLabel`). The gateway passes the same `resolveWorkspaceRoot` that session-executor uses.
   * When not injected, every absolute path shows as "outside the project" (file name only), the safer side.
   */
  workspaceRootFor?: (sessionKey: string) => string | undefined;
  /**
   * How a failed polling restarts (`polling-supervisor.ts`). The gateway assembly passes the values. When
   * omitted, the first failure is final, as before restarts existed.
   */
  pollingRestart?: PollingRestartPolicy;
  /**
   * The wait before a restart, and the next-tick push of the owner's inbox after receiving came back (T-1550).
   * When omitted, real timers.
   */
  pollingTimers?: PollingTimers;
  /**
   * Receiving stopped for good (`polling-supervisor.ts`): the gateway assembly tells the owner where Telegram is
   * not needed to read it (T-1550). When omitted, only the log has it.
   */
  onReceiveFailed?: (error: string) => void;
  /** Called after every successful `getUpdates` (`polling-supervisor.ts`, T-1974): evidence that the network is up. */
  onFetchSucceeded?: () => void;
  /**
   * The bound of each `getUpdates` call and the slow-batch log (`polling-supervisor.ts`, T-1395). The gateway
   * assembly passes the values. When omitted, calls are not bounded and no batch is logged as slow; a failed
   * `getUpdates` is still logged and shown in `health`.
   */
  pollingWatch?: PollingWatchPolicy;
  /** The signal that cuts a bounded `getUpdates`. When omitted, `AbortSignal.timeout`. */
  pollingAbortAfter?: AbortAfter;
  /** The clock of every button's and held message's lifetime (`pending-prompts.ts`). When omitted, the system clock. */
  nowMs?: (() => number) | undefined;
  /** What each reply delivery's time limit counts (T-1564) — the gateway's wake signal. When omitted, wall time. */
  timer?: AwakeTimer;
};

export class TelegramChannelAdapter
  implements
    ChannelAdapter,
    ChannelMessageOps,
    SessionApprovalSurface,
    ProjectTopicOpener,
    DeletedProjectNotice,
    OriginRoomDelivery,
    RunFileSender,
    ConversationFileSender
{
  private readonly bot: Bot;
  private readonly sender: TelegramSender;
  private readonly admission: TelegramAdmission;
  private readonly approvals: TelegramApprovals;
  private readonly renderer: TelegramRunRenderer;
  private readonly ownerCommands: TelegramOwnerCommands;
  private readonly modelGate: DefaultModelGate;
  private readonly resumePicker: TelegramResumePicker;
  /** Copy in the configured language, resolved once. Methods never pick a language themselves. */
  private readonly locale: Locale;
  private readonly text: TelegramText;
  /** The `/project list` words for an unreadable registry, also said to a room whose message could not be routed. */
  private readonly registryUnreadableText: string;
  private readonly runtime: RuntimeLike;
  private readonly pipeline: AutoReplyPipelineLike;
  private readonly executor: { execute: AttemptExecutor };
  private readonly logger: StructuredLogger | undefined;
  private readonly ownerId: number | undefined;
  /** Topic mode in the owner's 1:1 chat: which binding key a message uses, and the held first messages. */
  private readonly topics: TelegramProjectTopics;
  private readonly routeProject: ((channelKey: string) => RoutedProject) | undefined;
  private readonly deliveryProject: ((bindingKey: string) => string | undefined) | undefined;
  private readonly screenInbound: InboundScreen;
  private readonly polling: TelegramPollingSupervisor;
  private readonly photoIntake: TelegramPhotoIntake;
  private readonly photoDownloader: TelegramPhotoDownloader;
  private readonly fileReceiver: TelegramFileReceiver;
  private readonly turnPictures: Pick<TurnPictureStore, "save"> | undefined;
  private readonly turnedOffSkills: Pick<BuiltinSkillAdmin, "isTurnedOff"> | undefined;
  private readonly cliCommands: readonly string[];
  /** Pushes the inbox again after one of this adapter's result sends failed (T-1660). */
  private readonly heldRepush: HeldInboxRepush;

  /** Unsubscribe function for runtime events. Registered once in start() and released in stop(). */
  private unsubscribeRuntime: (() => void) | null = null;

  // Chat rooms that already got the shared notice. It lives in process memory, so a gateway restart
  // notifies each room once more. This is an accepted cost: persisting it would grow the store and contracts
  // for the sole benefit of "no re-notice after restart". This one stays keyed by chatId. The "shared
  // session" notice describes the **room's nature**, not of a topic. Repeating it per topic would be noise.
  private readonly noticedSharedChats = new Set<number>();

  constructor(options: TelegramAdapterOptions) {
    this.bot = createTelegramBot(options.token, options.loopbackApiRoot);
    this.logger = options.logger;
    this.sender = new TelegramSender(this.bot.api, this.logger);
    this.locale = options.locale;
    this.text = telegramText(options.locale);
    this.registryUnreadableText = ownerCommandText(options.locale).project.unreadable;
    this.runtime = options.runtime;
    this.pipeline = options.pipeline;
    this.executor = options.executor;
    this.ownerId = options.ownerId;
    this.approvals = new TelegramApprovals(this.bot.api, this.logger, this.text);
    // One holder for every "ask first, then run the message" wait, so a conversation holds at most one.
    const nowMs = options.nowMs ?? Date.now;
    const held = new TelegramHeldTurns({ nowMs });
    this.renderer = new TelegramRunRenderer({
      api: this.bot.api,
      sender: this.sender,
      logger: this.logger,
      text: this.text,
      workspaceRootFor: options.workspaceRootFor,
      // Read at notice time: the owner commands are built below and decide which chats get the buttons.
      skillDraftKeyboard: (run, name) => this.ownerCommands.skillDraftKeyboard(run, name),
      sessionHasActiveRun: (sessionKey) => this.runtime.runStore.hasActiveRunForSession(sessionKey),
      ...(options.holdUndelivered ? { holdUndelivered: options.holdUndelivered } : {}),
      ...(options.timer ? { timer: options.timer } : {}),
    });
    this.admission = new TelegramAdmission({
      api: this.bot.api,
      logger: this.logger,
      text: this.text,
      ownerId: options.ownerId,
      allowedChatIds: options.allowedChatIds,
    });
    const resolveBinding = options.resolveProject;
    this.routeProject = options.routeProject;
    this.deliveryProject = options.deliveryProject;
    this.topics = new TelegramProjectTopics({
      api: this.bot.api,
      logger: this.logger,
      bindings: {
        resolve: (key) => resolveBinding?.(key),
        list: () => options.listBindings?.() ?? {},
        clear: (key) => options.clearBinding?.(key),
        bind: (key, project) => options.setBinding?.(key, project) ?? false,
      },
      held,
    });
    this.ownerCommands = new TelegramOwnerCommands({
      api: this.bot.api,
      sender: this.sender,
      startRun: (run) => {
        const sessionTrust = resolveSessionTrust({
          ownerVerified: run.ownerVerified,
          isDirect: run.isDirect,
          sessionKey: run.sessionKey,
          isRegisteredCron: false,
        });
        this.startReleased({ ...run, sessionTrust, incomingMessageId: run.incomingMessageId, forwarded: run.forwarded });
      },
      topics: this.topics,
      logger: this.logger,
      text: this.text,
      locale: options.locale,
      service: options.ownerCommands,
      resolveProject: options.resolveProject,
      deliverMissed: options.deliverMissed,
      recordMissedShown: options.recordMissedShown,
      inlineButtons: options.inlineButtons ?? DEFAULT_INLINE_BUTTON_POLICY,
      extractProjectName: options.extractProjectName,
      nowMs,
    });
    this.modelGate = new DefaultModelGate({
      api: this.bot.api,
      logger: this.logger,
      text: this.text,
      locale: options.locale,
      runtime: this.runtime,
      approvals: this.approvals,
      held,
      inlineButtons: options.inlineButtons ?? DEFAULT_INLINE_BUTTON_POLICY,
      profilesAccessor: options.profilesAccessor,
      configPath: options.configPath,
      // The binding is resolved again: a pick may come after the topic or room was bound elsewhere.
      resume: (origin, turn) =>
        this.continueTurn(this.resolveTurn(origin.chatId, origin.topicId, origin.ownerVerified, origin.isDirect), turn),
      nowMs,
    });
    this.resumePicker = new TelegramResumePicker({
      api: this.bot.api,
      runtime: this.runtime,
      text: this.text,
      inlineButtons: options.inlineButtons ?? DEFAULT_INLINE_BUTTON_POLICY,
      logger: this.logger,
      nowMs,
    });
    this.screenInbound = options.screenInbound;
    const pollingTimers = options.pollingTimers ?? SYSTEM_POLLING_TIMERS;
    this.turnPictures = options.turnPictures;
    this.turnedOffSkills = options.turnedOffSkills;
    this.cliCommands = options.cliCommands;
    this.photoIntake = new TelegramPhotoIntake({
      timers: pollingTimers,
      onFailure: async (place, error) => {
        this.logger?.error("telegram.photo.line_failed", { chatId: place.chatId, errorMessage: errorMessage(error) });
        await this.tellHandlerFailed(place.chatId, place.topicId);
      },
    });
    const download = {
      api: this.bot.api,
      fileRoot: telegramFileRoot(options.token, options.loopbackApiRoot),
      abortAfter: options.photoAbortAfter ?? SYSTEM_ABORT_AFTER,
      logger: this.logger,
    };
    this.photoDownloader = new TelegramPhotoDownloader(download);
    this.fileReceiver = new TelegramFileReceiver({ ...download, files: options.receivedFiles, pictures: options.turnPictures });
    this.heldRepush = new HeldInboxRepush({ push: () => this.pushOwnerInbox(), timers: pollingTimers, logger: this.logger });
    this.polling = new TelegramPollingSupervisor({
      start: (onStart) => this.bot.start({ onStart }),
      policy: options.pollingRestart,
      timers: pollingTimers,
      logger: this.logger,
      now: nowMs,
      slowBatchMs: options.pollingWatch?.slowBatchMs,
      // Called from inside the `getUpdates` transformer: the push waits for the next tick, so neither the poll
      // nor the batch it returned waits on the sends.
      onReceiveRecovered: () => {
        if (this.ownerId === undefined) return;
        // Everything out: a retry pending after a failed send (T-1660) has nothing left to push.
        pollingTimers
          .set(() => void this.pushOwnerInbox().then((clear) => clear && this.heldRepush.settle()), 0)
          .unref?.();
      },
      ...(options.onReceiveFailed ? { onReceiveFailed: options.onReceiveFailed } : {}),
      ...(options.onFetchSucceeded ? { onFetchSucceeded: options.onFetchSucceeded } : {}),
    });
    // What grammY retries by itself never reaches the supervisor through `bot.start()`; this reports it (T-1395).
    this.bot.api.config.use(
      getUpdatesWatch({
        observer: this.polling,
        marginMs: options.pollingWatch?.marginMs,
        abortAfter: options.pollingAbortAfter ?? SYSTEM_ABORT_AFTER,
      }),
    );
  }

  async start(): Promise<void> {
    // The runtime event subscription shares the adapter lifecycle. It is not registered per message.
    // onEvent is a global listener, so per-message subscriptions let another run's end execute this message's
    // closure, a cross-contamination.
    this.unsubscribeRuntime = this.runtime.onEvent((event) => {
      // Listeners run inside the runtime's shared emit loop. A throw here would stop later-registered
      // subscribers from receiving that event at all. The contract guarantees the payload shape, but
      // that guarantee is compile-time only, so the guard protecting the shared resource stays.
      try {
        this.renderer.handleEvent(event);
      } catch (err) {
        this.logger?.warn("telegram.event.handler_error", {
          runId: event.runId,
          stream: event.stream,
          error: errorMessage(err),
        });
      }
    });

    // Outside-path approval button callback (owner only, Phase B D-B8)
    this.bot.callbackQuery(APPROVAL_CALLBACK, async (ctx) => {
      const requestId = ctx.match?.[1];
      const answer = ctx.match?.[2] as ApprovalAnswer | undefined;
      const pressed = await this.admitCallback(ctx);
      if (!pressed) return;
      // The request id names no session, so the press gets its chat's key, as the model buttons do; the access
      // rules read only the owner check for an approval answer.
      const chatId = ctx.chat?.id;
      const pressKey = chatId === undefined ? "" : chatIdToSessionKey(chatId);
      if (!authorizeOwnerCommand("approval.answer", channelCaller(pressed.ownerVerified, pressed.isDirect, pressKey), {}).ok) {
        this.logger?.info("telegram.approval.non_owner_ignored", { chatId });
        await this.safeAnswer(ctx, { text: this.text.approval.ownerOnly });
        return;
      }
      if (!requestId || !answer || !this.approvals.answerButton(requestId, answer)) {
        await this.safeAnswer(ctx, { text: this.text.approval.expired });
        return;
      }
      await this.safeAnswer(ctx, { text: this.text.approval.buttonLabel[answer] });
    });

    // Skill draft buttons (owner 1:1 only — the owner commands decide, as for `/skills`)
    this.bot.callbackQuery(SKILL_DRAFT_CALLBACK, async (ctx) => {
      const pressed = await this.admitCallback(ctx);
      if (!pressed) return;
      // The topic the buttons sit in: the shown draft and the approval answer go there, not to General.
      await this.ownerCommands.pressSkillDraft({
        token: ctx.match?.[1],
        action: ctx.match?.[2],
        chatId: ctx.chat?.id,
        messageId: pressed.message?.message_id,
        ownerVerified: pressed.ownerVerified,
        isDirect: pressed.isDirect,
        answer: (text) => this.safeAnswer(ctx, text === undefined ? undefined : { text }),
      });
    });

    // /project switch inline keyboard callback (owner only)
    this.bot.callbackQuery(PROJECT_USE_CALLBACK, async (ctx) => {
      const pressed = await this.admitCallback(ctx);
      if (!pressed) return;
      // The token keeps the picker's chat and topic: the answer goes there, and in topic mode the pick applies there.
      await this.ownerCommands.pickProject({
        token: ctx.match?.[1],
        chatId: ctx.chat?.id,
        pickerMessageId: pressed.message?.message_id,
        ownerVerified: pressed.ownerVerified,
        isDirect: pressed.isDirect,
        answer: (text) => this.safeAnswer(ctx, { text }),
      });
    });

    // /project delete buttons: pick a project, then yes/no (owner only, decided by the service).
    this.bot.callbackQuery(PROJECT_DELETE_CALLBACK, async (ctx) => {
      const pressed = await this.admitCallback(ctx);
      if (!pressed) return;
      await this.ownerCommands.pressProjectDelete({
        action: ctx.match?.[1],
        token: ctx.match?.[2],
        chatId: ctx.chat?.id,
        messageId: pressed.message?.message_id,
        ownerVerified: pressed.ownerVerified,
        isDirect: pressed.isDirect,
        answer: (text) => this.safeAnswer(ctx, text === undefined ? undefined : { text }),
      });
    });

    // The "create a project here?" buttons of an empty topic (T-817; owner only, decided by the service).
    this.bot.callbackQuery(PROJECT_CREATE_CALLBACK, async (ctx) => {
      const pressed = await this.admitCallback(ctx);
      if (!pressed) return;
      await this.ownerCommands.pressTopicCreate({
        action: ctx.match?.[1],
        token: ctx.match?.[2],
        chatId: ctx.chat?.id,
        messageId: pressed.message?.message_id,
        ownerVerified: pressed.ownerVerified,
        isDirect: pressed.isDirect,
        answer: (text) => this.safeAnswer(ctx, text === undefined ? undefined : { text }),
      });
    });

    // The picker's "new project" button of a held topic (T-943; owner only, decided by the service).
    this.bot.callbackQuery(PROJECT_NEW_CALLBACK, async (ctx) => {
      const pressed = await this.admitCallback(ctx);
      if (!pressed) return;
      await this.ownerCommands.pressTopicNew({
        token: ctx.match?.[1],
        chatId: ctx.chat?.id,
        messageId: pressed.message?.message_id,
        ownerVerified: pressed.ownerVerified,
        isDirect: pressed.isDirect,
        answer: (text) => this.safeAnswer(ctx, text === undefined ? undefined : { text }),
      });
    });

    // Model question buttons (owner only, like the text answer): a pick saves the global default model.
    this.bot.callbackQuery(MODEL_PICK_CALLBACK, async (ctx) => {
      const pressed = await this.admitCallback(ctx);
      if (!pressed) return;
      const chatId = ctx.chat?.id;
      // A press without a chat gets an empty key, which the trust rules read as the narrowest trust.
      const pressKey = chatId === undefined ? "" : chatIdToSessionKey(chatId);
      if (!mayChangeDefaultModel({ ownerVerified: pressed.ownerVerified, isDirect: pressed.isDirect, sessionKey: pressKey })) {
        this.logger?.info("telegram.model.non_owner_ignored", { chatId: ctx.chat?.id });
        await this.safeAnswer(ctx, { text: this.text.model.ownerOnlyPopup });
        return;
      }
      if (chatId === undefined) {
        await this.safeAnswer(ctx, { text: this.text.model.expiredPopup });
        return;
      }
      const token = ctx.match?.[1];
      const outcome = token === undefined ? "expired" : await this.modelGate.pick(token, Number(ctx.match?.[2]), chatId);
      await this.safeAnswer(ctx, outcome === "expired" ? { text: this.text.model.expiredPopup } : undefined);
    });

    // `/resume` buttons: the seat is resolved again where the list was shown (owner 1:1 only, decided there).
    this.bot.callbackQuery(RESUME_PICK_CALLBACK, async (ctx) => {
      const pressed = await this.admitCallback(ctx);
      if (!pressed) return;
      const token = ctx.match?.[1];
      const target = token === undefined ? undefined : this.resumePicker.target(token);
      if (token === undefined || target === undefined || target.chatId !== ctx.chat?.id) {
        await this.safeAnswer(ctx, { text: this.text.resume.expiredPopup });
        return;
      }
      const turn = this.resolveTurn(target.chatId, target.topicId, pressed.ownerVerified, pressed.isDirect);
      const outcome = await this.resumePicker.pick({ ...turn.scope, sessionKey: turn.sessionKey, convKey: turn.convKey }, token);
      await this.safeAnswer(ctx, outcome === "expired" ? { text: this.text.resume.expiredPopup } : undefined);
    });

    // Not `await this.…(submit inside)`: the submit must be the handler's last, synchronous step. Awaiting one more
    // promise after it lets the run start before the handler returns (see `prepareRun`).
    this.bot.on("message:text", async (ctx) => {
      const run = await this.arrive(ctx, ctx.message, ctx.message.text);
      if (run) this.submitRun(run);
    });
    this.bot.on("message:photo", async (ctx) => {
      const run = await this.arrive(ctx, ctx.message, ctx.message.caption ?? "", { photo: ctx.message.photo });
      if (run) this.submitRun(run);
    });
    // Before files: the first handler that matches takes the message.
    this.bot.on([...UNSUPPORTED_KINDS], async (ctx) => {
      const arrived = await this.admit(ctx, ctx.message);
      if (arrived) await this.sender.replyToCommand(arrived.conversation.place, this.text.unsupportedKind);
    });
    this.bot.on("message:document", async (ctx) => {
      const run = await this.arrive(ctx, ctx.message, ctx.message.caption ?? "", { document: ctx.message.document });
      if (run) this.submitRun(run);
    });

    // The one boundary of every handler: a throw is logged, an admitted chat is told, and the next update
    // runs (see the file header).
    this.bot.catch((err) => this.handleUpdateFailure(err));

    // Not awaited: a slow or failing menu registration must never delay or block the polling below.
    void this.registerCommandMenu();

    this.logger?.info("telegram.polling.start");
    this.polling.run();
  }

  /**
   * The entry of every message, before anything is read from it: the admission gate. Undefined when the chat may not
   * reach the bot; it is told so here.
   */
  private async admit({ chat, from }: Origin, message: MessageHead): Promise<Arrived | undefined> {
    const chatId = chat.id;
    // Admission gate: the **first decision** about a message, before project-binding lookup and scan,
    // confirmation replies, and commands. Text from a blocked chat never reaches any processing path.
    const { admitted, ownerVerified, isDirect } = this.admission.admit("message", chat, from?.id);
    if (!admitted) {
      await this.admission.noticeBlockedChat(chatId);
      return undefined;
    }
    // Each forum topic gets its own session. Looking only at `message_thread_id` would also split
    // reply threads of a regular supergroup, so it is honored only when `is_topic_message` confirms it.
    const topicId = detectForumTopicId({
      isTopicMessage: message.is_topic_message,
      messageThreadId: message.message_thread_id,
    });
    if (topicId !== undefined) {
      this.logger?.info("telegram.forum.topic_detected", { chatId, topicId });
    }
    return {
      sender: { chatId, topicId, ownerVerified, isDirect },
      conversation: { convKey: telegramConversationKey(chatId, topicId), place: destinationOf(chatId, topicId) },
      forwarded: message.forward_origin !== undefined,
    };
  }

  /**
   * An admitted message, and whether it runs now. A text of a conversation with nothing in line is prepared right here
   * and returned to be submitted; a photo or file message, and a text behind one, stand in line (`photo-intake.ts`) and
   * this returns at once. `/stop` never stands in line, not even as a caption — the album it came with is thrown away.
   */
  private async arrive(
    origin: Origin,
    message: MessageHead,
    text: string,
    came: { readonly photo?: readonly PhotoSize[]; readonly document?: TelegramDocument } = {},
  ): Promise<PreparedRun | undefined> {
    const arrived = await this.admit(origin, message);
    if (arrived === undefined) return undefined;
    const { sender, conversation, forwarded } = arrived;
    const { convKey } = conversation;
    const isStop = ownerCommandIn(splitSlashCommand(text), forwarded)?.name === ("stop" satisfies TelegramConversationCommand);
    const { photo, document } = came;
    if (document !== undefined) {
      const inbound: InboundMessage = {
        ...sender,
        text,
        incomingMessageId: message.message_id,
        forwarded,
        attached: { kind: "file", document },
      };
      if (isStop) return this.prepareInbound(inbound);
      this.photoIntake.addFile(conversation, async (signal) => {
        const run = await this.prepareInbound(inbound);
        if (run) await this.submitWithAttached(run, signal);
      });
      return undefined;
    }
    if (photo === undefined) {
      const inbound: InboundMessage = { ...sender, text, incomingMessageId: message.message_id, forwarded };
      if (isStop || !this.photoIntake.isBusy(convKey)) return this.prepareInbound(inbound);
      this.photoIntake.enqueueText(conversation, async () => {
        const run = await this.prepareInbound(inbound);
        if (run) this.submitRun(run);
      });
      return undefined;
    }
    const groupId = message.media_group_id;
    const frame: PhotoFrame = { messageId: message.message_id, caption: text, sizes: photo, forwarded };
    if (isStop) {
      if (groupId !== undefined) this.photoIntake.dropAlbum(convKey, groupId);
      return this.prepareInbound(photoMessage(sender, [frame]));
    }
    this.photoIntake.addPhoto(conversation, groupId, frame, async (frames, signal) => {
      const run = await this.prepareInbound(photoMessage(sender, frames));
      if (run) await this.submitWithAttached(run, signal);
    });
    return undefined;
  }

  /**
   * Every step of an admitted message up to the run it starts, returned for the caller to submit (undefined when the
   * message ended here). The order is the contract of the file header.
   */
  private async prepareInbound(inbound: InboundMessage): Promise<PreparedRun | undefined> {
    const { chatId, topicId, ownerVerified, isDirect, text, incomingMessageId, forwarded, attached } = inbound;
    // A room with no project yet gets one before its key is built, or the run would be keyed to a project
    // that does not exist and dropped unanswered (T-1400). An empty topic in topic mode is left out: it
    // asks which project it is (`prepareRun`).
    const roomScope = { chatId, topicId, isDirect, ownerVerified };
    const routed = this.topics.inTopicMode(roomScope) ? undefined : this.routeProject?.(this.topics.bindingKeyFor(roomScope));
    if (typeof routed === "object") {
      // The registry could not be read, so no project was made or bound: say so here rather than run on a guess.
      // Only the owner is told — the line points at a fix on the owner's machine (`sponge doctor`), so a
      // non-owner gets nothing, wherever they wrote (T-1695). The cause is already logged by the router.
      if (ownerVerified) await this.sender.sendWithThread(destinationOf(chatId, topicId), this.registryUnreadableText);
      return undefined;
    }
    const turn = this.resolveTurn(chatId, topicId, ownerVerified, isDirect, routed);
    const { sessionKey, convKey, sessionTrust } = turn;

    // Inbound injection scan: the procedure (who skips it, what blocks, what is logged, the wrapping)
    // is `app/auto-reply/inbound-scan.ts`, injected as `screenInbound`; this adapter only shows a block.
    // Must run before answers to open waits — the reason is in that file's header. A block consumes
    // nothing: an open question stays open.
    const screened = this.screenInbound({ text, trust: sessionTrust.trust, forwarded, sessionKey });
    if (screened.kind === "blocked") {
      // Answered in the topic the message came from, like every other reply (a plain chat keeps the bare call).
      await this.sender.sendWithThread(destinationOf(chatId, topicId), this.text.run.blockedByPolicy);
      return undefined;
    }
    const message = screened.message;
    // A message gets exactly one word about pictures or a file that are not taken: from anyone but the owner in the
    // 1:1 chat they never are, and next to a command they are not used. `commandNotRun` is for a command that did not
    // run either: `unused` says the command was handled (T-2391).
    const takesAttached = isTrustRoot(sessionTrust.trust);
    const attachedLeftOut = async (why: "unused" | "commandNotRun" = "unused"): Promise<void> => {
      if (attached === undefined) return;
      const text = this.text[attached.kind];
      await this.sender.replyToCommand(destinationOf(chatId, topicId), takesAttached ? text[why] : text.ownerOnly);
    };

    // /stop: aborts the run in progress (owner only). It runs **before** confirmation handling on purpose:
    // its main use is unblocking a run held at an approval window. If it ran later, `/stop` would be
    // consumed as an approval reply. It must come after the injection scan (see above). A non-owner
    // `/stop` is rejected here, post-scan.
    // Parsed once here: `/stop@<bot>` (the form Telegram's command menu fills in) is `/stop` too.
    // `slash` is any `/name` line, `command` only an owner command: a forwarded one is the former, never the latter.
    const slash = splitSlashCommand(text);
    const command = ownerCommandIn(slash, forwarded);
    // A command ends an empty topic's "create a project?" question; the command itself runs as usual (T-817).
    if (slash && !forwarded) this.ownerCommands.endTopicCreateAsk(chatId, topicId);
    if (command?.name === ("stop" satisfies TelegramConversationCommand)) {
      await this.handleStopCommand(chatId, sessionKey, convKey, ownerVerified, isDirect, topicId);
      await attachedLeftOut();
      return undefined;
    }
    // `/resume` is a conversation command, not a project one, so it is not among the owner commands.
    if (command?.name === ("resume" satisfies TelegramConversationCommand)) {
      await this.resumePicker.show({ ...turn.scope, sessionKey, convKey });
      await attachedLeftOut();
      return undefined;
    }

    // The two waits below are skipped whole for a forwarded message: someone else's "yes" or number is not the
    // owner's answer, and it does not close the question either. It goes on as an ordinary message (T-2255).
    // Checks the approval wait first. A failed yes/no match consumes nothing and processing continues
    // (the entry stays, so a later normal answer can still resolve it, and the message proceeds)
    // Only the **owner** can approve (Phase B D-B8) — the access rules decide (`approval.answer`). A third
    // party's "yes" in a group must not open a path, and is not consumed: it goes on as an ordinary message.
    // Text replies only accept "once" or deny. Session and persistent scopes are button-only.
    // Only the request of the session this message goes to (the project bound now) takes the answer (T-225).
    // A caption answers no question: the pictures or file beside it would vanish without a word (T-2229).
    const mayAnswerApproval = authorizeOwnerCommand("approval.answer", channelCaller(ownerVerified, isDirect, sessionKey), {}).ok;
    if (!forwarded && attached === undefined && mayAnswerApproval && this.approvals.answerText(sessionKey, message)) return undefined;

    // An open model question: another command cancels it (with a notice) and then runs; a number picks a
    // model and runs the held message; any other text closes it and goes on as an ordinary message below.
    // Only the owner answers it (as with approvals above): a non-owner's text or command skips this and is
    // handled as if no question were open, leaving the question and the owner's held message as they are.
    if (!forwarded && mayChangeDefaultModel({ ownerVerified, isDirect, sessionKey }) && this.modelGate.isPending(convKey)) {
      if (slash) {
        await this.modelGate.cancel(convKey);
      } else if (attached !== undefined) {
        await this.modelGate.closeByMessage(convKey);
      } else {
        const answered = await this.modelGate.answerText(convKey, text);
        if (answered === "picked" || answered === "consumed") return undefined;
      }
    }

    // `/model` (owner 1:1 only, decided by the gate). After the step above: like any command it first closes an
    // open model question, and only then opens its own.
    if (command?.name === ("model" satisfies TelegramConversationCommand)) {
      await this.modelGate.show({ chatId, topicId, convKey, sessionKey, ownerVerified, isDirect });
      await attachedLeftOut();
      return undefined;
    }

    // Owner commands (owner DM only): /grants (spec PM-13), /bypass (spec PM-14), /structure (spec WM-04),
    // /project (D7), /skills (T-067 — approving a skill draft; before it, the text leaked into the run). `/name@<bot>` is the form Telegram fills in from its command menu; `/grantsfoo` is
    // not `/grants`. The service decides who may run them; this adapter parses and shows.
    if (command && isOwnerCommandName(command.name)) {
      const caller: OwnerCommandCaller = { source: "channel-message", trust: sessionTrust, ownerVerified };
      await this.ownerCommands.handle(command.name, command.args, { chatId, sessionKey, caller, isDirect, topicId, ownerVerified });
      await attachedLeftOut();
      return undefined;
    }

    // A command only the CLI has ends here: sent to the model, it would be answered as if it had run. Any sender who
    // got this far is told.
    const cliOnly = cliOnlyCommandIn(slash, forwarded, this.cliCommands);
    if (cliOnly !== undefined) {
      this.logger?.info("telegram.cli_only_command", { sessionKey, name: cliOnly });
      await this.sender.replyToCommand(destinationOf(chatId, topicId), this.text.run.cliOnly);
      await attachedLeftOut("commandNotRun");
      return undefined;
    }

    // A skill called by name is a command, so whether it is on is not left to the model (as the CLI's `chat.send`
    // does it). Before the model question and the topic's project question: nothing is asked for a message that
    // will not run. Any sender who got this far is told, as `skill_view` tells them.
    if (slash && (await this.turnedOffSkills?.isTurnedOff(sessionKey, slash.name))) {
      this.logger?.info("telegram.skill_turned_off", { sessionKey, name: slash.name });
      await this.sender.replyToCommand(destinationOf(chatId, topicId), this.text.run.skillTurnedOff(slash.name));
      await attachedLeftOut("commandNotRun");
      return undefined;
    }

    if (attached !== undefined && !takesAttached) {
      await attachedLeftOut();
      if (message === "") return undefined;
    }

    const held: HeldTurn = { message, incomingMessageId, forwarded, ...(attached !== undefined && takesAttached ? { attached } : {}) };
    if (await this.modelGate.blocks({ chatId, topicId, convKey, sessionKey, ownerVerified, isDirect }, held)) {
      return undefined;
    }
    return this.prepareRun(turn, held);
  }

  /** Registers the `/` menu from the channel copy's command meanings. A failure is logged and startup goes on. */
  private async registerCommandMenu(): Promise<void> {
    try {
      await this.bot.api.setMyCommands([...telegramCommandMenu(this.text.commands)]);
    } catch (err) {
      this.logger?.warn("telegram.command_menu.failed", { error: errorMessage(err) });
    }
  }

  /**
   * The `bot.catch` boundary. Logs the throw, then tells the chat it came from — only when that chat passes
   * the same admission gate as every handler, so a refused chat never hears from the bot here. The notice
   * carries no error detail (a shared chat must not see internals). Never throws: a throw from the error
   * handler would reach grammY's default handler, which stops polling.
   */
  private async handleUpdateFailure(err: BotError<Context>): Promise<void> {
    this.logHandlerFailure(err);
    const ctx = err.ctx;
    const chat = ctx.chat;
    if (chat === undefined) return;
    const source = ctx.update.callback_query !== undefined ? "callback" : "message";
    if (!this.admission.admit(source, chat, ctx.from?.id).admitted) return;
    const msg = ctx.msg;
    const topicId = detectForumTopicId({
      isTopicMessage: msg?.is_topic_message,
      messageThreadId: msg?.message_thread_id,
    });
    await this.tellHandlerFailed(chat.id, topicId);
  }

  /** The one line a chat gets when handling its message threw. Never throws. */
  private async tellHandlerFailed(chatId: number, topicId: number | undefined): Promise<void> {
    try {
      await this.sender.sendText(destinationOf(chatId, topicId), this.text.handlerFailed);
    } catch (noticeErr) {
      this.logger?.warn("telegram.update.failure_notice_failed", { chatId, errorMessage: errorMessage(noticeErr) });
    }
  }

  /**
   * Logs a handler's throw without rethrowing. Only the update id and kind are logged — never the text or the
   * button data, which may be anything a user typed.
   */
  private logHandlerFailure(err: BotError<Context>): void {
    const update = err.ctx.update;
    this.logger?.error("telegram.update.handler_failed", {
      updateId: update.update_id,
      updateType: Object.keys(update).find((key) => key !== "update_id"),
      errorMessage: errorMessage(err.error),
    });
  }

  /**
   * The only call of `answerCallbackQuery`. Clearing a button's spinner is a side step: its failure (often a
   * stale button's "query is too old") is logged and swallowed so the steps after it still run.
   */
  private async safeAnswer(ctx: Context, opts?: { text: string }): Promise<void> {
    try {
      await ctx.answerCallbackQuery(opts ?? {});
    } catch (err) {
      this.logger?.warn("telegram.callback.answer_failed", { errorMessage: errorMessage(err) });
    }
  }

  /** The polling's state for the `health` RPC (`polling-supervisor.ts`). */
  health(): ChannelHealth {
    return this.polling.health();
  }

  /**
   * The admission gate of every button callback — who may press a button is decided here once, so no
   * callback can skip it or ask it differently. A press from a chat that is not admitted only gets the
   * blocked-callback popup (which clears the button's spinner) and `undefined`; nothing else runs.
   */
  private async admitCallback(ctx: Context): Promise<AdmittedCallback | undefined> {
    const { admitted, ownerVerified, isDirect } = this.admission.admit("callback", ctx.chat, ctx.from?.id);
    if (!admitted) {
      await this.safeAnswer(ctx, { text: this.text.blockedCallback });
      return undefined;
    }
    const message = ctx.callbackQuery?.message;
    return { ownerVerified, isDirect, message };
  }

  /** Where a message of this chat and topic goes: its binding, session key and trust, resolved once. */
  private resolveTurn(
    chatId: number,
    topicId: number | undefined,
    ownerVerified: boolean,
    isDirect: boolean,
    routed?: string,
  ): ResolvedTurn {
    // Project binding is per room, except in topic mode, where each topic of the owner's 1:1 chat is
    // its own project's window (`project-topics.ts`). `routed` is the project the inbound message just
    // decided (`routeProject`); it wins even if writing its binding failed.
    const scope = { chatId, topicId, isDirect, ownerVerified };
    const boundProject = routed ?? this.topics.resolve(scope);
    const sessionKey = boundProject
      ? chatIdToSessionKey(chatId, boundProject, topicId)
      : chatIdToSessionKey(chatId, undefined, topicId);
    // Telegram inbound is not a cron session. The scheduler starts cron runs directly under their own key.
    const sessionTrust = resolveSessionTrust({ ownerVerified, isDirect, sessionKey, isRegisteredCron: false });
    return { scope, boundProject, sessionKey, convKey: telegramConversationKey(chatId, topicId), sessionTrust };
  }

  /**
   * The tail of an inbound message after every gate: the shared-chat notice, the project question of a new
   * topic, then the run. A message held by the model question and released by a pick re-enters here, so it
   * takes exactly the path it would have taken had it not been held (it was scanned when it arrived).
   */
  private async continueTurn(turn: ResolvedTurn, held: HeldTurn): Promise<void> {
    const run = await this.prepareRun(turn, held);
    if (run) this.startReleased(run);
  }

  /**
   * Starts a run whose message was held for a question. One with pictures or a file takes the place right behind what is
   * running in its conversation's line: the caller is a button press or a text's own handling, which must not wait
   * for the download.
   */
  private startReleased(run: PreparedRun): void {
    if (run.attached === undefined) {
      this.submitRun(run);
      return;
    }
    const { chatId, topicId } = run;
    this.photoIntake.enqueueReleased(
      { convKey: telegramConversationKey(chatId, topicId), place: destinationOf(chatId, topicId) },
      (signal) => this.submitWithAttached(run, signal),
    );
  }

  /** Fetches what came with the message and starts the run. A message taken back meanwhile (`signal`) ends silently. */
  private async submitWithAttached(run: PreparedRun, signal: AbortSignal): Promise<void> {
    const { attached } = run;
    if (attached === undefined) {
      if (!signal.aborted) this.submitRun(run);
    } else if (attached.kind === "photo") await this.submitWithPhotos(run, attached, signal);
    else await this.submitWithFile(run, attached, signal);
  }

  /**
   * Receives the run's file and starts the run with it. When it could not be received the owner is told, and the
   * caption, if any, runs alone.
   */
  private async submitWithFile(run: PreparedRun, { document }: TurnFile, signal: AbortSignal): Promise<void> {
    const outcome = await this.fileReceiver.receive(normalizeStoreSessionKey(run.sessionKey), document, signal);
    if (signal.aborted || outcome.kind === "cancelled") return;
    if (outcome.kind === "missed") {
      const { name, why } = outcome;
      const told = why === "too_large" ? this.text.file.tooLarge(name, MAX_RECEIVED_FILE_MB) : this.text.file.missed(name);
      await this.sender.replyToCommand(destinationOf(run.chatId, run.topicId), told);
      if (run.message !== "" && !signal.aborted) this.submitRun(run);
      return;
    }
    const { file, picture } = outcome;
    const message = withFileMark(this.locale, run.message);
    if (picture === undefined) this.submitRun({ ...run, message }, { file });
    else this.submitRun({ ...run, message: withPictureMark(this.locale, 1, message) }, { pictures: [picture], file });
  }

  /**
   * Fetches and keeps the run's pictures, says which are missing, and starts the run with the rest. With neither a
   * picture nor a caption left there is nothing to run.
   */
  private async submitWithPhotos(run: PreparedRun, photos: TurnPhotos, signal: AbortSignal): Promise<void> {
    const kept = await Promise.all(photos.pictures.map((sizes) => this.keepPhoto(run.sessionKey, sizes, signal)));
    if (signal.aborted) return;
    const pictures = kept.filter((ref) => ref !== undefined);
    const missed = kept.length - pictures.length;
    const lines = [
      ...(photos.overLimit > 0 ? [this.text.photo.overLimit(photos.overLimit, MAX_TURN_PICTURES)] : []),
      ...(missed > 0 ? [this.text.photo.missed(missed)] : []),
    ];
    if (lines.length > 0) await this.sender.replyToCommand(destinationOf(run.chatId, run.topicId), lines.join("\n"));
    if (signal.aborted) return;
    if (pictures.length === 0) {
      if (run.message !== "") this.submitRun(run);
      return;
    }
    this.submitRun({ ...run, message: withPictureMark(this.locale, pictures.length, run.message) }, { pictures });
  }

  /** One picture fetched and saved, or `undefined` when either failed (logged). */
  private async keepPhoto(
    sessionKey: string,
    sizes: TurnPhotos["pictures"][number],
    signal: AbortSignal,
  ): Promise<TurnPictureRef | undefined> {
    const picture = await this.photoDownloader.download(sizes, signal);
    if (picture === undefined || signal.aborted) return undefined;
    try {
      if (this.turnPictures === undefined) throw new Error("no picture store is set");
      return await this.turnPictures.save(normalizeStoreSessionKey(sessionKey), picture);
    } catch (err) {
      this.logger?.warn("telegram.photo.save_failed", { sessionKey, error: errorMessage(err) });
      return undefined;
    }
  }

  /**
   * The steps of `continueTurn` before the run, returning what to submit (undefined when the project question
   * took the message). Kept apart from `continueTurn` so the inbound handler can submit as its very last,
   * synchronous step: nothing is awaited between the submit and the handler's return. Awaiting `continueTurn`
   * there adds microtasks after the submit, so the run is accepted before the handler returns.
   */
  private async prepareRun(turn: ResolvedTurn, held: HeldTurn): Promise<PreparedRun | undefined> {
    const { scope, boundProject, sessionKey, sessionTrust } = turn;
    const { chatId, topicId, ownerVerified, isDirect } = scope;
    const { message, incomingMessageId, attached, forwarded } = held;
    // Notice goes out once, on the first message that starts a real agent run. That is why it sits
    // after the early returns of the handler (injection block, confirmation reply, /project, model question).
    // `add` comes before sending so that a send failure does not re-notify on every message. A failed send is
    // logged and the run still goes ahead: the notice is a side step, and throwing here would drop the
    // chat's first message without a reply (T-1519).
    if (sessionTrust.reach !== "owner-only" && !this.noticedSharedChats.has(chatId)) {
      this.noticedSharedChats.add(chatId);
      try {
        await this.sender.sendText(destinationOf(chatId, topicId), this.text.sharedSessionNotice);
      } catch (err) {
        this.logger?.warn("telegram.shared_notice.failed", { chatId, errorMessage: errorMessage(err) });
      }
    }

    // A topic with no project yet asks which project it is before its first run. This sits last, after
    // the scan, `/stop`, pending answers and commands, so none of those paths is held back by it.
    if (topicId !== undefined && boundProject === undefined && this.topics.inTopicMode(scope)) {
      const caller: OwnerCommandCaller = { source: "channel-message", trust: sessionTrust, ownerVerified };
      const taken = await this.ownerCommands.openUnboundTopic({
        chatId,
        topicId,
        caller,
        isDirect,
        ownerVerified,
        message,
        incomingMessageId,
        attached,
        forwarded,
      });
      if (taken) return undefined;
    }

    // What the project's inbox kept is shown before the run, so the owner reads it before the answer (T-850).
    // Who may see it is the access table's answer (`inbox.show`, T-1619): the inbox can hold security alerts.
    // A topic still without a project has no inbox to show.
    const mayShowInbox = authorizeOwnerCommand("inbox.show", channelCaller(ownerVerified, isDirect, sessionKey), {}).ok;
    if (mayShowInbox && (boundProject !== undefined || !this.topics.inTopicMode(scope))) {
      await this.ownerCommands.showMissedBeforeTurn(chatId, topicId, sessionKey);
    }

    return { chatId, topicId, sessionKey, message, ownerVerified, isDirect, sessionTrust, incomingMessageId, attached, forwarded };
  }

  /**
   * Starts an agent run in a chat: the one path for an ordinary message and for a new project's first run,
   * so both get the same trust and rendering. The reply goes to `chatId` / `topicId`. `kept` is what came
   * with the message, already saved. A message the owner forwarded gets its mark here, in front of everything else in the turn, because
   * every way to a run ends here. Not in a shared chat: nobody's words there are the owner's to begin with.
   * A message its sender typed is recorded as such here for the same reason (T-2289).
   */
  private submitRun(run: PreparedRun, kept: { readonly pictures?: readonly TurnPictureRef[]; readonly file?: ReceivedFile } = {}): void {
    const { pictures = [], file } = kept;
    const { chatId, topicId, sessionKey, ownerVerified, isDirect, sessionTrust, incomingMessageId } = run;
    const message = run.forwarded && isTrustRoot(sessionTrust.trust) ? markForwarded(run.message) : run.message;
    // Build per-run wrapped executor (injects channel context)
    const executor = this.executor;
    const wrappedExecutor: AttemptExecutor = async (input) => {
      return executor.execute({
        ...input,
        channelType: "telegram",
        isOwner: ownerVerified,
        sessionTrust,
        // Does not overwrite onChunk. The runtime callback carried in input stays as-is so
        // `chunk` events are emitted, and the preview and gateway broadcast both come from
        // the same single path. Previously it was overwritten here, so Telegram runs emitted
        // no chunk events at all.
      });
    };

    // The event subscription is registered once in start() (renderer.handleEvent).
    // Subscribing per message would let another run's end event execute this closure
    // and cause cross-contamination.

    this.pipeline.submit({
      sessionKey,
      message,
      ...(pictures.length > 0 ? { pictures } : {}),
      ...(file !== undefined ? { receivedFile: file } : {}),
      ...(run.forwarded === false ? { typed: true } : {}),
      channel: TELEGRAM_CHANNEL,
      // Telegram has no attach step, so the seat enters its conversation with each message: the owner's 1:1
      // follows the owner's latest conversation, a topic keeps its own (design D9).
      // Telegram cannot redraw what another channel wrote, so the answering model recaps it (T-1128).
      seat: { trust: sessionTrust, pinned: topicId !== undefined, redraws: false },
      runAttempt: wrappedExecutor,
      onAccepted: (runId) => {
        // Read after acceptance, once the seat has entered its conversation: the message waits in that
        // conversation's lane when an earlier run there (from any seat) is still answering; the renderer marks it.
        const waiting = this.activeRunIn(this.shownConversation(sessionKey)) !== runId;
        this.renderer.begin(runId, {
          chatId,
          topicId,
          incomingMessageId,
          sessionKey,
          showToolArgs: ownerVerified && isDirect,
          // Only the verified owner sees the kept rest again. Looser than showing the inbox, which also
          // requires a 1:1 chat (`core/security/owner-command-access.ts`).
          keepUndelivered: ownerVerified,
        }, { waiting });
      },
    });
  }

  /** The conversation the seat shows, if it has one. */
  private shownConversation(sessionKey: string): string | undefined {
    return this.runtime.getSession(normalizeStoreSessionKey(sessionKey))?.sessionId;
  }

  /** The unfinished run that answers first in the conversation, if any. */
  private activeRunIn(conversationId: string | undefined): string | null {
    return conversationId === undefined ? null : this.runtime.runStore.getActiveRunIdForConversation(conversationId);
  }

  async stop(): Promise<void> {
    this.unsubscribeRuntime?.();
    this.unsubscribeRuntime = null;
    // Input is cut before the first await; the runs' undelivered rest settles alongside the offset round trip, so
    // shutdown waits for the longer of the two, not their sum (T-1563).
    this.photoIntake.stop();
    const settling = this.renderer.stopAll();
    this.polling.stop();
    this.heldRepush.stop();
    await Promise.all([settling, this.bot.stop()]);
    this.logger?.info("telegram.polling.stop");
  }

  async sendText(text: string, ctx: ChannelContext): Promise<void> {
    // sendText takes only ChannelContext. It restores the topic from sessionKey.
    const target = this.resolveSendTarget(ctx, "sendText");
    if (!target) return;
    await this.sender.sendText(destinationOf(target.chatId, target.topicId), text);
  }

  /**
   * Where a send from outside a run goes: the chat (and topic) named by the session key; failing that,
   * `channelId` when it is an integer chat id (the RPC `send` passes the chat id as both); otherwise
   * nowhere. A key with no chat used to fall through to `Number(channelId)`, which is NaN for a session-key
   * string and surfaced only as an API error; it is now logged as `telegram.send.no_target` and not sent.
   */
  private resolveSendTarget(ctx: ChannelContext, op: "sendText" | "sendTyping"): TelegramTarget | undefined {
    const target = parseTelegramTarget(ctx.sessionKey);
    if (target) return target;
    if (/^-?\d+$/.test(ctx.channelId)) return { chatId: Number(ctx.channelId) };
    const colon = ctx.sessionKey.indexOf(":");
    this.logger?.warn("telegram.send.no_target", {
      op,
      channelId: ctx.channelId,
      keyKind: colon > 0 ? ctx.sessionKey.slice(0, colon) : "bare",
    });
    return undefined;
  }

  /**
   * Delivers a text sponge sends on its own for `project` (a cron result or another notice of that project) into
   * the project's topic of the owner's 1:1 chat (`project-topics.ts`), creating the topic when there is none.
   * `off` when topic mode does not apply: not the owner's 1:1 chat (topic mode is defined only there), or the
   * bot's topic mode is off. Topic mode is asked of `getMe` on every call and never
   * kept, because the owner can flip it at any time. `failed` when it could not be delivered; never throws.
   * `onSent` hears the topic the text actually went into (after a deleted topic, the new one), so the
   * caller can name that conversation.
   */
  async deliverToProjectTopic(
    chatId: number,
    project: string,
    text: string,
    onSent?: (topicId: number) => void,
  ): Promise<"sent" | "off" | "failed"> {
    if (this.ownerId === undefined || chatId !== this.ownerId) return "off";
    let topicsEnabled: boolean;
    try {
      const me = await this.bot.api.getMe();
      topicsEnabled = me.has_topics_enabled === true;
    } catch (err) {
      const failure = classifySendFailure(err);
      this.logger?.warn("telegram.topic.mode_check_failed", {
        chatId,
        kind: failure.kind,
        ...(failure.errorCode !== undefined ? { errorCode: failure.errorCode } : {}),
      });
      return "failed";
    }
    if (!topicsEnabled) return "off";
    return this.topics.sendToProjectTopic(chatId, project, async (topicId) => {
      await this.sender.sendText(destinationOf(chatId, topicId), text);
      onSent?.(topicId);
    });
  }

  /**
   * Opens a project the agent created (T-818) in a new topic, when the asking conversation is a topic of the
   * owner's 1:1 chat — a topic id in that chat means topic mode is on (`project-topics.ts`). Anywhere else `off`:
   * the project is only created. Never throws.
   */
  async openProjectTopic(sessionKey: string, project: string, kickoff: string | undefined): Promise<ProjectOpenOutcome> {
    const target = parseTelegramTarget(sessionKey);
    if (target === undefined || target.topicId === undefined) return "off";
    if (this.ownerId === undefined || target.chatId !== this.ownerId) return "off";
    return this.ownerCommands.openCreatedProject(target.chatId, project, kickoff);
  }

  /**
   * A project was deleted: tells the owner's 1:1 topics it was bound to and marks their names (T-819).
   * Only the owner chat's topic keys are touched; never throws.
   */
  async notifyProjectDeleted(project: string, bindingKeys: readonly string[]): Promise<void> {
    if (this.ownerId === undefined) return;
    for (const key of bindingKeys) {
      const target = parseTelegramBindingKey(key);
      if (target?.chatId !== this.ownerId || target.topicId === undefined) continue;
      await this.topics.announceProjectDeleted(target.chatId, target.topicId, {
        notice: this.text.project.topicProjectDeleted(project),
        deletedName: `${project}${this.text.project.topicDeletedSuffix}`,
      });
    }
  }

  /**
   * After a send to `topicId` of this chat failed: when the topic was deleted, clears its binding and says true
   * (`project-topics.ts`). Any other failure changes nothing and says false.
   */
  forgetDeletedTopic(chatId: number, topicId: number, err: unknown): boolean {
    return this.topics.forgetIfDeleted(chatId, topicId, err);
  }

  /**
   * An out-of-band text for a stored origin key, into the chat and topic it names (`origin-room.ts`): the caller's
   * routing decides what goes where, this adapter recovers a deleted topic once. `undefined` when the key names no
   * Telegram chat.
   */
  routeToOriginRoom(sessionKey: string, text: string, routing: OriginRouting): Promise<string | undefined> | undefined {
    const routed = routeTelegramOrigin(
      {
        // sendText restores chatId and topic from the session key it is given.
        sendTo: (key, body) => this.sendText(body, { channelId: key, channelType: "telegram", sessionKey: key, isOwner: true }),
        deliverToProjectTopic: (chatId, project, body, onSent) => this.deliverToProjectTopic(chatId, project, body, onSent),
        forgetDeletedTopic: (chatId, topicId, err) => this.forgetDeletedTopic(chatId, topicId, err),
      },
      sessionKey,
      text,
      routing,
    );
    return routed === undefined ? undefined : this.repushOnFailure(routed);
  }

  /**
   * A result send that rejects is kept in the inbox by the delivery (`deliver-notice.ts`); receiving may be fine
   * and the owner may not write soon, so the inbox is pushed again later (T-1660). The rejection still reaches
   * the delivery unchanged — it is what keeps the text.
   */
  private async repushOnFailure<T>(sending: Promise<T>): Promise<T> {
    try {
      return await sending;
    } catch (err) {
      if (this.ownerId !== undefined) this.heldRepush.kick();
      throw err;
    }
  }

  /**
   * Approval for a session: restores the chat and forum topic from the key, so the gateway's approval surface
   * needs no knowledge of the Telegram key shape. `undefined` when the key is not a Telegram key.
   */
  requestApprovalForSession(
    sessionKey: string,
    request: ApprovalRequest,
    signal: AbortSignal,
  ): Promise<ApprovalAnswer> | undefined {
    return this.approvals.requestForSession(sessionKey, request, signal);
  }

  /**
   * `/stop` aborts the run answering now in this conversation (owner only), or takes back a photo or file message that has
   * not become a run yet. Messages waiting behind it
   * still get their answers and can be stopped one by one with `/stop` again, like the CLI's ESC.
   *
   * The run comes from the run store, whichever seat started it (design D12).
   * `runtime.abortSession` exists only on the gateway's `AgentService`, not on the runtime the adapter
   * receives. If waiting on approval or confirmation, that resolver is cleaned up as a denial.
   * Leaving it would let the next user message be consumed as an answer to the dead run's approval.
   * Aborting sends nothing from here: how the run really ends decides what is shown, so the renderer shows it
   * at the end event (`noteStop`, T-1807).
   */
  private async handleStopCommand(
    chatId: number,
    sessionKey: string,
    convKey: string,
    ownerVerified: boolean,
    isDirect: boolean,
    topicId?: number,
  ): Promise<void> {
    const reply = (body: string) => this.sender.replyToCommand(destinationOf(chatId, topicId), body);
    if (!authorizeOwnerCommand("stop", channelCaller(ownerVerified, isDirect, sessionKey), {}).ok) {
      await reply(this.text.stop.ownerOnly);
      return;
    }
    // The run answering now in the conversation this seat shows. The conversation is read once: the seat may
    // move to another one during the wait below.
    const conversationId = this.shownConversation(sessionKey);
    const runId = this.activeRunIn(conversationId);
    // With no run going, `/stop` takes back the first photo or file message still on its way (T-2229). One thing per `/stop`:
    // an open question comes first. Decided before the wait below, during which that message could become a run.
    const photoCancelled = runId === null && !this.modelGate.isPending(convKey) && this.photoIntake.cancelFirst(convKey);

    this.approvals.cancel(sessionKey);
    // An open model question closes with its own notice, which then stands for "nothing was running".
    const questionCancelled = await this.modelGate.cancel(convKey);

    if (runId === null) {
      if (photoCancelled) await reply(this.text.run.stopped);
      else if (!questionCancelled) await reply(this.text.stop.nothingRunning);
      return;
    }
    // No await from here to the check. A run not started yet ends inside `abort`, so the place is noted first.
    // `abort` answers the same for a run already aborted during the wait above, so the run store tells whether
    // an end event is still to come.
    this.renderer.noteStop(runId, destinationOf(chatId, topicId));
    this.runtime.abort(runId, { reason: "user_stop" });
    if (this.activeRunIn(conversationId) !== runId) this.renderer.forgetStop(runId);
    this.logger?.info("telegram.stop.aborted", { chatId, sessionKey, runIds: [runId] });
  }

  /**
   * Tries a one-line notice to the owner without session context (best-effort, WARN-01). One raw send with no
   * topic, split or retry: the crash notice uses it while the process is going down.
   */
  async notifyOwner(text: string): Promise<void> {
    if (this.ownerId === undefined) return;
    try {
      await this.bot.api.sendMessage(this.ownerId, text);
    } catch (err) {
      this.logger?.warn("telegram.notify_owner.error", {
        error: errorMessage(err),
      });
    }
  }

  /**
   * A notice to the owner through the sender (splitting, retries — T-1227). With `projectId` and topic mode on,
   * it goes to that project's topic of the owner's 1:1 chat, the way a cron result of that project does
   * (`deliverToProjectTopic`, which creates the topic when there is none); with topic mode off or the topic send
   * failed, to the 1:1 chat.
   * Resolves to the key of the conversation it landed in, keyed the way a message the owner typed there would be
   * (`resolveTurn`); `undefined` when no owner is set. Rejects when the send fails: the caller keeps it.
   */
  notifyOwnerInConversation(text: string, projectId?: string): Promise<string | undefined> {
    return this.repushOnFailure(this.sendOwnerNotice(text, projectId));
  }

  private async sendOwnerNotice(text: string, projectId: string | undefined): Promise<string | undefined> {
    const ownerId = this.ownerId;
    if (ownerId === undefined) return undefined;
    if (projectId !== undefined) {
      let sentTopicId: number | undefined;
      const topic = await this.deliverToProjectTopic(ownerId, projectId, text, (topicId) => {
        sentTopicId = topicId;
      });
      if (topic === "sent" && sentTopicId !== undefined) return this.resolveTurn(ownerId, sentTopicId, true, true).sessionKey;
      // `off` or `failed`: the 1:1 chat. Reaching the owner wins over the rare repeat a transport error that did reach
      // Telegram could cause.
    }
    await this.sender.sendText({ chatId: ownerId }, text);
    return this.ownerRoomKey(ownerId);
  }

  /**
   * The key of the owner's 1:1 chat with no topic, for what is delivered there without the owner writing: keyed to
   * the project the owner's next message there would go to (`deliveryProject`, read only — T-1856), so an unbound
   * chat does not keep these in a conversation of its own. No decision (unreadable registry, or not injected) keeps
   * the room's lookup key.
   */
  private ownerRoomKey(ownerId: number): string {
    return this.resolveTurn(ownerId, undefined, true, true, this.deliveryProject?.(telegramBindingKey(ownerId))).sessionKey;
  }

  /**
   * After receiving came back (T-1550): what failed to go out meanwhile is in the inbox, and the owner may not
   * write again soon. Shows it where the owner's next message would — the owner chat's room and, in topic mode,
   * each bound topic of it, topics first so a project's results land in its own topic — keyed as
   * that message would be, but without `routeProject`: a push never creates or binds a project (an unbound room
   * reads the same choice through `deliveryProject`, T-1856). Never rejects; `true`
   * when nothing is left kept for these targets (`OwnerCommandHandler.pushOwnerInbox`).
   */
  private async pushOwnerInbox(): Promise<boolean> {
    const ownerId = this.ownerId;
    if (ownerId === undefined) return true;
    const targets = [
      ...this.topics.boundTopics(ownerId).map(({ topicId }) => ({ topicId, sessionKey: this.resolveTurn(ownerId, topicId, true, true).sessionKey })),
      { topicId: undefined, sessionKey: this.ownerRoomKey(ownerId) },
    ];
    try {
      return await this.ownerCommands.pushOwnerInbox(ownerId, targets);
    } catch (err) {
      this.logger?.warn("telegram.missed.push_failed", { error: errorMessage(err) });
      return false;
    }
  }

  async sendTyping(ctx: ChannelContext): Promise<void> {
    const target = this.resolveSendTarget(ctx, "sendTyping");
    if (!target) return;
    await this.sender.typing(destinationOf(target.chatId, target.topicId));
  }

  // ChannelMessageOps: the model acting on its own messages of a run — kept with the run's state in
  // `run-renderer.ts`.

  reactToIncoming(runId: string, emoji: string): Promise<MessageOpResult> {
    return this.renderer.reactToIncoming(runId, emoji);
  }

  replaceOwnMessage(runId: string, text: string): Promise<MessageOpResult> {
    return this.renderer.replaceOwnMessage(runId, text);
  }

  deleteOwnMessage(runId: string): Promise<MessageOpResult> {
    return this.renderer.deleteOwnMessage(runId);
  }

  /** `send_file` in a live run: the run's own chat and topic (T-1863). */
  sendFileForRun(runId: string, file: OutgoingFile): Promise<MessageOpResult> {
    return this.renderer.sendFileForRun(runId, file);
  }

  /** A scheduled run's file, into the conversation its result landed in — the chat and topic the key names. */
  async sendFileTo(sessionKey: string, file: OutgoingFile): Promise<MessageOpResult> {
    const target = parseTelegramTarget(sessionKey);
    if (target === undefined) return { ok: false, reason: "not a Telegram conversation" };
    return this.sender.sendFile(destinationOf(target.chatId, target.topicId), file);
  }
}

/** The message a photo or an album makes: pictures in the order they were sent, every caption joined in that order. */
function photoMessage(
  sender: Sender,
  frames: readonly PhotoFrame[],
): InboundMessage {
  const ordered = [...frames].sort((a, b) => a.messageId - b.messageId);
  return {
    ...sender,
    text: ordered.map((frame) => frame.caption).filter((caption) => caption !== "").join("\n"),
    incomingMessageId: ordered[0]?.messageId ?? 0,
    forwarded: ordered.some((frame) => frame.forwarded),
    attached: {
      kind: "photo",
      pictures: ordered.slice(0, MAX_TURN_PICTURES).map((frame) => frame.sizes),
      overLimit: Math.max(0, ordered.length - MAX_TURN_PICTURES),
    },
  };
}

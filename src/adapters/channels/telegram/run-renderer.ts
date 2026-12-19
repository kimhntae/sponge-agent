/**
 * adapters/channels/telegram/run-renderer.ts
 *
 * Draws one run on Telegram: the live reply preview, the silent tool status message, the settled final
 * text, failure notices, and the model's after-the-fact operations on its own messages (react, replace,
 * delete). It owns every in-flight run's channel state (`sessions`), so the code that reads or changes
 * that state lives in this one file.
 *
 * The adapter calls `begin` when the pipeline accepts a message and routes every runtime event to
 * `handleEvent`. Which run `/stop` aborts is not the renderer's call: it is the one answering in the
 * conversation the seat shows, which may be another seat's (the adapter asks the run store).
 *
 * The adapter reports each `/stop` just before its abort (`noteStop`), because the end event does not say who
 * aborted the run. When a reported run ends as aborted (not by timeout), each place learns it once (T-1807):
 * where the run answers, by its tool status message, or by a new message after its text when it used no tool;
 * anywhere else `/stop` came from, by a new message. A run another channel started answers nowhere here. An
 * abort that came first from elsewhere changes none of this.
 */
import type { Api, InlineKeyboard } from "grammy";
import { toolDisplayLabel } from "../../../core/tools/tool-display-label.js";
import type { RuntimeEvent } from "../../../contracts/runtime-events.js";
import type { MessageOpResult } from "../../../contracts/channels/message-ops.js";
import type { OutgoingFile } from "../../../contracts/channels/file-send.js";
import { SerialReplySender } from "../../../platform/streaming/serial-reply-sender.js";
import type { AwakeTimer } from "../../../platform/clock/wake-signal.js";
import { TypingIndicator } from "../../../platform/streaming/typing-indicator.js";
import { DraftStream, truncateAtBoundary } from "../../../platform/streaming/draft-stream.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { TELEGRAM_MAX_MESSAGE_LENGTH } from "./split.js";
import { destinationOf, sameDestination, type TgDestination } from "./destination.js";
import { SEND_TIMEOUT_MS, type TelegramSender } from "./telegram-sender.js";
import { classifySendFailure } from "./send-retry.js";
import { TelegramDraftSink } from "./telegram-draft-sink.js";
import { ToolStatusBoard } from "./tool-status-board.js";
import type { TelegramText } from "./telegram-text.js";
import { errorMessage } from "../../../contracts/errors.js";

/**
 * How long a run's channel state may stay quiet before it is treated as a run whose end event never
 * came. The clock restarts on every event of the run, and an end event clears it. When it runs out
 * while the run's session still has an unfinished run, it starts again instead: a message waiting
 * behind another run gets no events of its own, and Telegram puts no time limit on a run.
 */
const RUN_SESSION_TTL_MS = 10 * 60 * 1000;

/**
 * How long adapter shutdown waits for the runs' undelivered rest to be kept and announced (T-1563). A send in
 * flight may take its full limit (15s), and shutdown must not wait for that: this stays under the gateway's
 * per-channel stop bound (2s), so a stop that runs out here is still told apart from a hung offset round trip.
 * What has not settled by then is not kept, and the log says how many runs that was.
 */
export const STOP_SETTLE_TIMEOUT_MS = 1_500;

/** How a run ended. Decides what the preview message is cleaned up into. */
type RunOutcome =
  | { kind: "completed" }
  | { kind: "failed"; detail?: string }
  | { kind: "timeout" }
  | { kind: "aborted" };

/**
 * What a reply message sent beyond its preview: the body past the preview's span (over 4096, or all of it
 * when the first send failed) goes out through the run's reply sender as further messages. Their ids are
 * collected here so a failover can delete them with the preview (T-1358).
 */
type SegmentOverflow = {
  /** Ids of the overflow messages already on screen, in send order. */
  ids: number[];
  /** Settles when the overflow delivery is done (delivered, failed, or skipped). */
  sent: Promise<void>;
  /**
   * The segment was thrown away (a failover, or the model deleting its own message). A send that outlives its time limit can still land after the
   * discard looked at `ids`, so a message that arrives from then on is deleted as soon as its id is known.
   */
  discarded: boolean;
};

/** One reply message: the preview stream, the Telegram message it draws into, and what it sent beyond it. */
type BodySegment = { draft: DraftStream; sink: TelegramDraftSink; overflow: SegmentOverflow };

/** One block of the run's reply sender: overflow text, and the segment that records what it sent. */
type OverflowBlock = { text: string; overflow: SegmentOverflow };

/** Channel-side state of one in-flight run. */
type RunSession = {
  chatId: number;
  reply: SerialReplySender<OverflowBlock>;
  typing: TypingIndicator;
  /**
   * Live preview of the reply message being written. If a tool lands after the body, it is replaced by a new
   * message
   * (`rotateBodySegment`). A reply after a tool must arrive as a new message, not an edit, so the
   * notification fires.
   */
  draft: DraftStream;
  /** Telegram message being edited by `draft`. The final settled render rewrites it. */
  sink: TelegramDraftSink;
  /** Overflow messages of the reply message `draft` writes (see `SegmentOverflow`). */
  overflow: SegmentOverflow;
  /** Settling work for reply messages already replaced. Run cleanup waits on these first (keeps order). */
  settling: Promise<void>;
  /**
   * Reply messages the current attempt already replaced (`rotateBodySegment`). A failover throws the whole
   * attempt's text away, not just the message still streaming (`resetBodySegment`).
   */
  attemptSegments: BodySegment[];
  /** Whether a replaced reply message had body text. The reply was already visible even if `draft` is now
   * empty. */
  bodyShown: boolean;
  /**
   * A tool ran after the body. When the next body delta arrives, switch to a new reply message.
   * The swap waits for the next delta instead of `tool.start`, because `telegram_edit_message`
   * and `telegram_delete_message` are tools too. Switching at start would point that tool at an empty new
   * message
   * instead of the reply it just wrote.
   */
  rotatePending: boolean;
  /** Tool progress board, and the silent status message that draws it. */
  tools: ToolStatusBoard;
  status: DraftStream;
  /** ID of the user message that started this run. The target of reactions. */
  incomingMessageId: number | undefined;
  /** Forum topic (for send routing). */
  topicId: number | undefined;
  /** Session key of this run. Used to look up the project root for tool labels. */
  sessionKey: string;
  /**
   * Whether the conversation may show argument summaries on tool lines. Only the owner's own DM (same
   * condition as `/grants` and `/bypass`). Group or third-party chats show only the tool name: arguments
   * carry paths and queries that reach everyone in that room.
   */
  showToolArgs: boolean;
  /**
   * The eyes reaction this renderer put on the incoming message because the run had to wait behind another
   * run. Cleared once the run starts or ends, or when the model reacts to the message itself (its reaction
   * replaces ours and must stay).
   */
  holdsWaitingMark: boolean;
  /** Cleanup timer for a run whose end event never comes (`RUN_SESSION_TTL_MS`). */
  ttlTimer: ReturnType<typeof setTimeout> | undefined;
  /**
   * Whether the reply's undelivered rest may be kept for the next message (T-1518). Only for a run the owner's
   * message started: the inbox is shown again only before the owner's messages, and another room's reply must
   * not appear on the owner's side.
   */
  keepUndelivered?: boolean;
};

/** Reaction shown on a message whose run waits behind an earlier run of the same session. */
const WAITING_EMOJI = "👀";

/** Where a run's output goes and what it may show, fixed when the run is accepted. */
export type RunTarget = Pick<
  RunSession,
  "chatId" | "topicId" | "incomingMessageId" | "sessionKey" | "showToolArgs" | "keepUndelivered"
>;

/** Run-accepted details the channel knows but the run target does not. */
export type RunBeginOptions = {
  /** An earlier run of the same session is still going, so this run waits in the session's lane. */
  waiting: boolean;
};

/** How the run ended, or undefined when the event is not an end event. */
function runOutcomeOf(event: RuntimeEvent): RunOutcome | undefined {
  if (event.stream === "run.completed") return { kind: "completed" };
  if (event.stream === "run.failed") return { kind: "failed", detail: event.data.message };
  if (event.stream !== "run.aborted") return undefined;
  return event.data.reason === "timeout" ? { kind: "timeout" } : { kind: "aborted" };
}

/** Failure or timeout wording. The preview replacement and the new-message notice share this text. */
function runFailureText(text: TelegramText["run"], kind: "failed" | "timeout", detail?: string): string {
  const base = kind === "timeout" ? text.timedOut : text.failed;
  const suffix = detail ? `\n(${detail})` : "";
  return `${base}${suffix}\n${text.retry}`;
}

/** A whitespace-only body counts as "no text": Telegram rejects such messages with 400
 * (`text must be non-empty`). */
function hasVisibleText(text: string): boolean {
  return text.trim().length > 0;
}

/**
 * Final wording of the tool status message. Failures and timeouts are not reported here, since the status
 * message is silent. Failure notices go separately as a new message (`notifyRunFailure`).
 */
function statusFinalText(
  text: TelegramText["run"],
  summary: string,
  outcome: RunOutcome,
  bodyShown: boolean,
): string {
  if (outcome.kind === "aborted") return text.aborted(summary);
  if (outcome.kind === "completed" && !bodyShown) return text.noTextReply(summary);
  return `🔧 ${summary}`;
}

export type TelegramRunRendererOptions = {
  api: Api;
  sender: TelegramSender;
  logger: StructuredLogger | undefined;
  text: TelegramText;
  workspaceRootFor: ((sessionKey: string) => string | undefined) | undefined;
  /**
   * The approve and view buttons for a skill draft the run just saved, or undefined for the sentence
   * alone. Which chats get them is the owner commands' decision (`TelegramOwnerCommands.skillDraftKeyboard`).
   */
  skillDraftKeyboard?: (run: RunTarget, name: string) => InlineKeyboard | undefined;
  /**
   * Whether the session still has a run that has not ended — the run store's answer, so a quiet but
   * live run (or one waiting in the lane) keeps its channel state past `RUN_SESSION_TTL_MS`.
   */
  sessionHasActiveRun: (sessionKey: string) => boolean;
  /**
   * Keeps the rest of a reply that could not be sent in the project inbox of `sessionKey`, so it is shown before
   * the owner's next message (T-1518). Returns whether it was kept. Without it nothing is kept and the loss is
   * only announced.
   */
  holdUndelivered?: (sessionKey: string, text: string) => boolean;
  /** What each reply delivery's time limit counts (T-1564) — the gateway's wake signal. Absent: wall time. */
  timer?: AwakeTimer;
};

export class TelegramRunRenderer {
  private readonly api: Api;
  private readonly sender: TelegramSender;
  private readonly logger: StructuredLogger | undefined;
  private readonly text: TelegramText;
  private readonly workspaceRootFor: ((sessionKey: string) => string | undefined) | undefined;
  private readonly skillDraftKeyboard: TelegramRunRendererOptions["skillDraftKeyboard"];
  private readonly sessionHasActiveRun: (sessionKey: string) => boolean;
  private readonly holdUndelivered: TelegramRunRendererOptions["holdUndelivered"];
  private readonly timer: AwakeTimer | undefined;

  /**
   * Per-run state. **The only source of every value the event handlers use.**
   *
   * Why chatId lives here too: runtime.onEvent is a global listener, so events of any run
   * reach every listener. The old approach used closure variables of the message handler
   * (chatId, replyPipeline). When a run in another chat ended, my pipeline would stop,
   * and another chat's failure notice would land in my room. That is misdelivery and an information leak.
   * Reading values only from this entry, looked up by runId, makes that cross-contamination structurally
   * impossible.
   */
  private readonly sessions = new Map<string, RunSession>();

  /**
   * Where `/stop` was sent from, per run, each place once. Kept apart from `sessions` because the run may be
   * another channel's. Nothing carries over past the run: its end event takes the record, and it is dropped
   * when the run had already ended (`forgetStop`), when a quiet run's state is given up, and in `stopAll`.
   * It has no timer of its own, since a run has no time limit.
   */
  private readonly stopOrigins = new Map<string, TgDestination[]>();

  constructor(options: TelegramRunRendererOptions) {
    this.api = options.api;
    this.sender = options.sender;
    this.logger = options.logger;
    this.text = options.text;
    this.workspaceRootFor = options.workspaceRootFor;
    this.skillDraftKeyboard = options.skillDraftKeyboard;
    this.sessionHasActiveRun = options.sessionHasActiveRun;
    this.holdUndelivered = options.holdUndelivered;
    this.timer = options.timer;
  }

  /**
   * Opens the channel state of an accepted run. The reply pipeline and the typing controller are created
   * here, per run, and nothing is drawn until the run's events arrive.
   */
  begin(runId: string, target: RunTarget, options: RunBeginOptions = { waiting: false }): void {
    const { chatId, topicId } = target;
    const reply = new SerialReplySender({
      sendTimeoutMs: SEND_TIMEOUT_MS,
      ...(this.timer ? { timer: this.timer } : {}),
      deliver: async ({ text, overflow }: OverflowBlock) => {
        await this.sender.sendText(destinationOf(chatId, topicId), text, {
          onSent: (messageId) => {
            if (overflow.discarded) void this.deleteDiscardedMessage(chatId, runId, messageId);
            else overflow.ids.push(messageId);
          },
        });
      },
      // A send failure halts the sender (ISSUE-R3). It is logged here; what was not sent is kept and the user is
      // told once the run is over (`settleUndelivered`), when the whole rest is known.
      onAbort: ({ reason, droppedCount }) => {
        this.logger?.warn("telegram.reply.aborted", { chatId, reason, droppedCount });
      },
    });

    const typing = new TypingIndicator({
      send: () => {
        // Typing is cosmetic, so a failure only logs. Uncaught, it would
        // escalate to unhandledRejection and send the owner an "internal error" DM.
        this.sender.typing(destinationOf(chatId, topicId)).catch((err: unknown) => {
          this.logger?.warn("telegram.typing.failed", { chatId, error: errorMessage(err) });
        });
      },
    });

    const body = this.createBodySegment(chatId, runId, topicId);
    const status = this.createStatusStream(chatId, runId, topicId);
    this.sessions.set(runId, {
      ...target,
      reply,
      typing,
      draft: body.draft,
      sink: body.sink,
      overflow: body.overflow,
      settling: Promise.resolve(),
      attemptSegments: [],
      bodyShown: false,
      rotatePending: false,
      tools: new ToolStatusBoard(this.text.toolBoard),
      status,
      holdsWaitingMark: false,
      ttlTimer: undefined,
    });
    if (options.waiting) this.markWaiting(runId);
    this.armTtl(runId);
  }

  /**
   * Records that a `/stop` sent from `from` is about to abort this run. Call it right before the abort: a run
   * that has not started yet ends inside that call.
   */
  noteStop(runId: string, from: TgDestination): void {
    const origins = this.stopOrigins.get(runId) ?? [];
    if (origins.some((origin) => sameDestination(origin, from))) return;
    this.stopOrigins.set(runId, [...origins, from]);
  }

  /** Drops the record of a run that had already ended when it was aborted: no end event will take it. */
  forgetStop(runId: string): void {
    this.stopOrigins.delete(runId);
  }

  /** (Re)starts the quiet-run cleanup clock of a run (`RUN_SESSION_TTL_MS`). */
  private armTtl(runId: string): void {
    const session = this.sessions.get(runId);
    if (!session) return;
    if (session.ttlTimer !== undefined) clearTimeout(session.ttlTimer);
    session.ttlTimer = setTimeout(() => {
      const stale = this.sessions.get(runId);
      if (!stale) return;
      stale.ttlTimer = undefined;
      if (this.sessionHasActiveRun(stale.sessionKey)) {
        this.armTtl(runId);
        return;
      }
      stale.reply.stop();
      stale.typing.stop();
      stale.draft.abandon();
      stale.status.abandon();
      this.sessions.delete(runId);
      this.stopOrigins.delete(runId);
      void this.settleUndelivered(stale);
    }, RUN_SESSION_TTL_MS);
  }

  private clearTtl(session: RunSession): void {
    if (session.ttlTimer !== undefined) clearTimeout(session.ttlTimer);
    session.ttlTimer = undefined;
  }

  /** Shows the waiting reaction. A failure only logs — the reply goes ahead without it. */
  private markWaiting(runId: string): void {
    const session = this.sessions.get(runId);
    if (!session || session.incomingMessageId === undefined) return;
    session.holdsWaitingMark = true;
    this.setReaction(session, [{ type: "emoji", emoji: WAITING_EMOJI }], "telegram.waiting_mark.failed");
  }

  /** Takes our waiting reaction off, unless the model has put its own reaction there. */
  private releaseWaitingMark(session: RunSession): void {
    if (!session.holdsWaitingMark) return;
    session.holdsWaitingMark = false;
    this.setReaction(session, [], "telegram.waiting_mark.clear_failed");
  }

  private setReaction(
    session: RunSession,
    reaction: Parameters<Api["setMessageReaction"]>[2],
    failureEvent: string,
  ): void {
    if (session.incomingMessageId === undefined) return;
    const { chatId } = session;
    this.api
      .setMessageReaction(chatId, session.incomingMessageId, reaction)
      .catch((err: unknown) => {
        this.logger?.warn(failureEvent, { chatId, error: errorMessage(err) });
      });
  }

  /**
   * Adapter shutdown: stops every run's sending and typing and forgets them, then settles each run's undelivered
   * rest the way a run's end does (`settleUndelivered`, T-1563) — a reply whose sender halted just before shutdown
   * is kept and announced instead of vanishing. The wait is bounded by `STOP_SETTLE_TIMEOUT_MS`; the timer does
   * not hold the process. Never rejects.
   */
  async stopAll(): Promise<void> {
    const stopping = [...this.sessions.values()];
    this.sessions.clear();
    this.stopOrigins.clear();
    let pending = stopping.length;
    const settled = stopping.map((session) => {
      this.clearTtl(session);
      session.reply.stop();
      session.typing.stop();
      return this.settleUndelivered(session).finally(() => {
        pending -= 1;
      });
    });
    if (settled.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<true>((resolve) => {
      timer = setTimeout(() => resolve(true), STOP_SETTLE_TIMEOUT_MS);
      timer.unref?.();
    });
    const outcome = await Promise.race([Promise.all(settled).then(() => false as const), timedOut]);
    clearTimeout(timer);
    if (outcome) this.logger?.warn("telegram.reply.settle_timeout", { pendingRuns: pending, timeoutMs: STOP_SETTLE_TIMEOUT_MS });
  }

  /**
   * Routes runtime events to the session of their run.
   *
   * This handler **uses no closure values at all**. The needed values (chatId, reply, typing)
   * are all read from the RunSession looked up by runId. Mixing per-message state into a global listener
   * would let another chat's run ending break my run.
   */
  handleEvent(event: RuntimeEvent): void {
    const session = this.sessions.get(event.runId);
    if (!session) {
      // Another channel's run draws nothing here, but a `/stop` sent from here still learns how it ended.
      if (!this.stopOrigins.has(event.runId)) return;
      const ended = runOutcomeOf(event);
      if (ended) this.announceStop(event.runId, ended, undefined);
      return;
    }
    this.armTtl(event.runId);
    // Any event proves the run is alive, so the typing safety limit counts from now.
    session.typing.refresh();

    if (event.stream === "run.started") {
      this.releaseWaitingMark(session);
      session.typing.start();
      return;
    }

    // A later attempt (failover) answers from scratch and the earlier attempt's text is not written to the
    // transcript, so all of that attempt's reply messages go away; the failover notice, already its own
    // message, stays, and the tool status message marks the earlier attempt's tools.
    if (event.stream === "lifecycle") {
      if (event.data.phase === "attempt.start" && event.data.attempt > 1) this.resetBodySegment(event.runId, session);
      return;
    }

    // Live preview input. Provider deltas and tool progress all arrive through this one path.
    // Narrowing on `event.stream` also narrows `event.data` (discriminated union), so no assertion is needed.
    if (event.stream === "chunk") {
      if (session.rotatePending && hasVisibleText(event.data.delta)) {
        session.rotatePending = false;
        this.rotateBodySegment(event.runId, session);
        // The new message is the break already, so it does not start with the blank line between turns (T-1995).
        session.draft.pushDelta(event.data.delta.replace(/^\s*\n/, ""));
        return;
      }
      session.draft.pushDelta(event.data.delta);
      return;
    }
    if (event.stream === "tool.start") {
      // Argument summaries reach only the owner DM, as labels that passed the allowlist, masking, and length
      // rules. Other chats get the name only. Arguments may hold paths or credentials, and groups show
      // them to everyone.
      const label = session.showToolArgs
        ? toolDisplayLabel(event.data.toolName, event.data.args, {
            workspaceRoot: this.workspaceRootFor?.(session.sessionKey),
          })
        : event.data.toolName;
      // If a tool follows the body, the next reply starts as a new message (swapped at the next delta).
      if (hasVisibleText(session.draft.body)) session.rotatePending = true;
      if (session.tools.start(event.data.toolUseId, label)) {
        session.status.replaceBody(session.tools.render(), { throttled: true });
      }
      return;
    }
    if (event.stream === "tool.done") {
      if (session.tools.finish(event.data.toolUseId)) {
        session.status.replaceBody(session.tools.render(), { throttled: true });
      }
      return;
    }
    if (event.stream === "notice") {
      // Every kind is delivered: a notice reports a judgment the system made without being asked (a
      // profile change under spec PM-20, a scheduling pre-check warning, a model failover), and the user
      // must learn it without depending on the model saying so. Filtering by kind made each new kind
      // vanish on this channel until someone listed it here.
      void this.sendNotice(event.runId, session, event.data.kind, event.data.message, event.data.skillDraft);
      return;
    }

    const outcome = runOutcomeOf(event);
    if (!outcome) return;

    // A run aborted while it waited never started, so its mark would otherwise stay on the message.
    this.releaseWaitingMark(session);
    this.clearTtl(session);
    session.typing.stop();
    this.sessions.delete(event.runId);
    // One function does end-of-run cleanup and the failure notice **in order**. Before, the two ran
    // separately, so a run that failed without body text left its tool-line message behind and sent one more
    // failure message. A user-intended abort (e.g. interrupt) is not reported as a failure. Only a
    // timeout is.
    const stopped = this.announceStop(event.runId, outcome, destinationOf(session.chatId, session.topicId));
    void this.finalizeRunSession(event.runId, session, outcome, stopped);
  }

  /**
   * Takes the run's `/stop` record at its end; returns whether the run ended aborted after a `/stop`. Places
   * other than `home` (where this renderer draws the run, if it does) are told now: they need not wait for the
   * run's text. `home` is left to `finalizeRunSession`.
   */
  private announceStop(runId: string, outcome: RunOutcome, home: TgDestination | undefined): boolean {
    const origins = this.stopOrigins.get(runId);
    this.stopOrigins.delete(runId);
    if (!origins || outcome.kind !== "aborted") return false;
    for (const origin of origins) {
      if (home === undefined || !sameDestination(origin, home)) void this.sendStopNotice(runId, origin);
    }
    return true;
  }

  /** Sends the `/stop` notice as a new message. A failure is only logged; it never rejects. */
  private async sendStopNotice(runId: string, dest: TgDestination): Promise<void> {
    try {
      await this.sender.sendWithThread(dest, this.text.run.stopped);
    } catch (err) {
      this.logger?.warn("telegram.stop_notice.failed", { runId, chatId: dest.chatId, error: errorMessage(err) });
    }
  }

  /**
   * Creates one reply message. The first render is `sendMessage` (with notification); later ones are edits.
   * Only the first sendMessage needs topic routing. editMessageText targets by message_id,
   * and that message is already inside the topic.
   */
  private createBodySegment(
    chatId: number,
    runId: string,
    topicId: number | undefined,
  ): BodySegment {
    const sink = new TelegramDraftSink({
      chatId,
      runId,
      send: (id, text, options) =>
        this.sender.sendRaw({ chatId: id, ...(topicId !== undefined ? { topicId } : {}) }, text, options),
      edit: (id, messageId, text, options) => this.api.editMessageText(id, messageId, text, options),
      editRich: (id, messageId, message) => this.api.editMessageText(id, messageId, message),
      ...(this.logger ? { logger: this.logger } : {}),
    });
    const draft = new DraftStream({
      onRender: (text) => sink.render(text),
      maxLength: TELEGRAM_MAX_MESSAGE_LENGTH,
      onGiveUp: ({ reason, committedLength }) => {
        // Giving up the preview is not reported to the user. settleBodySegment delivers the final body
        // by sending the remainder.
        if (reason === "truncated") {
          this.logger?.info("telegram.stream.truncated", { chatId, runId, committedLength });
        }
      },
    });
    return { draft, sink, overflow: { ids: [], sent: Promise.resolve(), discarded: false } };
  }

  /**
   * Tool status message. Created **silent** (`disable_notification`). The notification should ring once, when
   * the reply message starts, not here. The status board rewrites its whole body on every event, so it is
   * updated only via `replaceBody(..., { throttled: true })`, which respects the throttle.
   */
  private createStatusStream(
    chatId: number,
    runId: string,
    topicId: number | undefined,
  ): DraftStream {
    const sink = new TelegramDraftSink({
      chatId,
      runId,
      send: (id, text, options) =>
        this.sender.sendRaw({ chatId: id, ...(topicId !== undefined ? { topicId } : {}) }, text, {
          ...options,
          disable_notification: true,
        }),
      edit: (id, messageId, text, options) => this.api.editMessageText(id, messageId, text, options),
      ...(this.logger ? { logger: this.logger } : {}),
    });
    return new DraftStream({
      onRender: (text) => sink.render(text),
      maxLength: TELEGRAM_MAX_MESSAGE_LENGTH,
      onGiveUp: ({ reason }) => {
        this.logger?.info("telegram.status.give_up", { chatId, runId, reason });
      },
    });
  }

  /**
   * Hands the current reply message to the settle queue and switches to a new reply message.
   *
   * The swap completes synchronously. From this delta on, output goes straight to the new message. The old
   * message's settling (`settleBodySegment`) is appended to the `settling` chain and runs in order.
   * End-of-run cleanup waits on this chain first.
   */
  private rotateBodySegment(runId: string, session: RunSession): void {
    const previous: BodySegment = { draft: session.draft, sink: session.sink, overflow: session.overflow };
    session.attemptSegments.push(previous);
    const next = this.createBodySegment(session.chatId, runId, session.topicId);
    session.draft = next.draft;
    session.sink = next.sink;
    session.overflow = next.overflow;
    session.bodyShown = true;
    session.settling = session.settling.then(() => this.settleBodySegment(runId, session, previous));
  }

  /**
   * Throws away every reply message of the attempt that just ended and starts a new one, for a new attempt
   * of the run (T-1282, T-1356).
   *
   * The earlier attempt's text is not written to the transcript, so none of it may stay on screen: the
   * message still streaming and the ones rotated out before a tool all go, the same rule the CLI follows
   * (T-1350). What stays: the tool status message (its lines get the earlier-attempt mark — a tool that ran
   * may have had side effects), notice messages, and messages a tool sent or edited itself (side effects too;
   * this renderer never tracks them). The removals join the `settling` chain, so a rotated message's settle
   * finishes before it is deleted and end-of-run cleanup waits for them; each waits for its segment's
   * in-flight render first, since a first send still on its way would otherwise create a message after we
   * looked and leave it on screen. A rotated message's overflow messages (body past 4096, T-1358) go too,
   * once their delivery is done. Each message is deleted on its own — a failed delete is logged, the rest
   * are still deleted, and the run goes on.
   */
  private resetBodySegment(runId: string, session: RunSession): void {
    const current: BodySegment = { draft: session.draft, sink: session.sink, overflow: session.overflow };
    // Sealed now, not when the chain reaches it: a throttle tick in between would still draw the old text.
    current.draft.abandon();
    const discarded = [...session.attemptSegments, current];
    session.attemptSegments = [];
    const next = this.createBodySegment(session.chatId, runId, session.topicId);
    session.draft = next.draft;
    session.sink = next.sink;
    session.overflow = next.overflow;
    session.rotatePending = false;
    // The earlier attempt's text is gone, so it no longer counts as a shown reply for the closing status.
    session.bodyShown = false;
    for (const segment of discarded) {
      session.settling = session.settling.then(() => this.discardBodySegment(runId, session, segment));
    }
    if (session.tools.endAttempt()) {
      session.status.replaceBody(session.tools.render(), { throttled: true });
    }
  }

  private async discardBodySegment(
    runId: string,
    session: RunSession,
    segment: BodySegment,
  ): Promise<void> {
    await segment.draft.discard();
    await segment.overflow.sent;
    segment.overflow.discarded = true;
    const messageId = segment.sink.messageId;
    if (messageId !== undefined && (await this.deleteDiscardedMessage(session.chatId, runId, messageId))) {
      segment.sink.forgetMessage();
    }
    const overflowIds = segment.overflow.ids.splice(0);
    for (const id of overflowIds) await this.deleteDiscardedMessage(session.chatId, runId, id);
  }

  /** Deletes one message of an abandoned attempt. A failure is logged and reported as false; it never throws. */
  private async deleteDiscardedMessage(chatId: number, runId: string, messageId: number): Promise<boolean> {
    try {
      await this.api.deleteMessage(chatId, messageId);
      return true;
    } catch (err) {
      this.logger?.warn("telegram.stream.discard_failed", { chatId, runId, error: errorMessage(err) });
      return false;
    }
  }

  /**
   * Settles one reply message and sends only the body that has not yet reached the user.
   *
   * `committedLength` keeps the invariant "number of body characters already delivered", so
   * the four cases (normal end with zero remainder, over 4096, edit failure, first-send failure) all go
   * through this one
   * code path, with neither duplicates nor losses. The one exception is a replaced body that was never drawn:
   * the message still shows the old reply, so it is rewritten first (`rewriteOldReply`).
   *
   * A body with a table is tried first as one rich message that holds all of it (`renderFinalRich`, T-2013); once
   * that is on screen nothing remains. When it is not, everything below runs as for any other body.
   */
  private async settleBodySegment(
    runId: string,
    session: RunSession,
    segment: BodySegment,
  ): Promise<void> {
    const { draft, sink } = segment;
    // A segment the model deleted (or a failover threw away) has no message left to settle: its sink forgot the
    // message id, so a final render would send the whole body again as a new message (T-2024).
    if (segment.overflow.discarded) {
      await draft.discard();
      return;
    }
    let shownInFull = false;
    try {
      await draft.finalize();
      shownInFull = await sink.renderFinalRich(draft.body);
      // The preview's span (`committedLength`) is settled again, keeping formatting. Even with a remainder
      // (split over 4096), the first message is raw preview text without `parse_mode`. Left unsettled,
      // it stays as plain Markdown. The split send below handles formatting for the remainder.
      if (!shownInFull && draft.committedLength > 0) {
        await sink.renderFinal(draft.body.slice(0, draft.committedLength));
      }
    } catch (err) {
      // A failed preview settle does not block body delivery. The remainder send below continues.
      this.logger?.warn("telegram.stream.finalize_failed", {
        chatId: session.chatId,
        runId,
        error: errorMessage(err),
      });
    }

    let shownLength = shownInFull ? draft.body.length : draft.committedLength;
    if (draft.wasReplaced && shownLength === 0 && sink.messageId !== undefined && hasVisibleText(draft.body)) {
      shownLength = await this.rewriteOldReply(runId, session, segment);
    }

    const remainder = draft.body.slice(shownLength);
    this.logger?.info("telegram.stream.finalized", {
      chatId: session.chatId,
      runId,
      renderCount: draft.renderCount,
      committedLength: shownLength,
      remainderLength: remainder.length,
    });
    // Not awaited: the settle chain keeps its pace. Only a failover's discard waits on `sent`.
    if (!segment.overflow.discarded && hasVisibleText(remainder)) segment.overflow.sent = session.reply.send({ text: remainder, overflow: segment.overflow });
  }

  /**
   * Rewrites the message that still shows the old reply with the start of the new one (T-1804), and returns how
   * many body characters it now shows. Call it only on a sealed draft whose message id is known: without an id
   * `renderFinal` would send a new message.
   *
   * Only a finished `renderFinal` counts. Any throw returns 0 and the caller sends the whole body, even when the
   * edit may have gone through and only its answer was lost: a reply shown twice is better than a missing part.
   * The message is never deleted, because a send that fails later would then lose both replies. The log has no
   * error text, since Telegram may echo the message in it.
   */
  private async rewriteOldReply(runId: string, session: RunSession, segment: BodySegment): Promise<number> {
    const head = truncateAtBoundary(segment.draft.body, TELEGRAM_MAX_MESSAGE_LENGTH);
    try {
      await segment.sink.renderFinal(head);
      return head.length;
    } catch (err) {
      const failure = classifySendFailure(err);
      this.logger?.warn("telegram.stream.old_reply_left", {
        chatId: session.chatId,
        runId,
        kind: failure.kind,
        ...(failure.errorCode !== undefined ? { errorCode: failure.errorCode } : {}),
      });
      return 0;
    }
  }

  /**
   * End-of-run cleanup: settle the reply message, then the final tool status wording, then the failure
   * notice or, when `stopped` (see `announceStop`) and no tool was used, the stop notice. One function
   * enforces this order.
   *
   * Failures and timeouts are **always** reported as a new message. Since the status message is silent,
   * writing the failure there would mean a user who has moved to another room never learns of the failure.
   */
  private async finalizeRunSession(
    runId: string,
    session: RunSession,
    outcome: RunOutcome,
    stopped: boolean,
  ): Promise<void> {
    await session.settling;
    await this.settleBodySegment(runId, session, { draft: session.draft, sink: session.sink, overflow: session.overflow });
    session.reply.stop();
    // Not awaited: a send still in flight may take its full time limit, and the status wording need not wait.
    void this.settleUndelivered(session);

    const bodyShown = session.bodyShown || hasVisibleText(session.draft.body);
    if (session.tools.isEmpty) {
      session.status.abandon();
    } else {
      // Finalize after the swap: it waits for the in-progress render before drawing the final text, so
      // a late-finishing intermediate render cannot overwrite the final wording.
      session.status.replaceBody(statusFinalText(this.text.run, session.tools.summary(), outcome, bodyShown));
      await session.status.finalize();
    }

    if (outcome.kind === "failed" || outcome.kind === "timeout") {
      const detail = outcome.kind === "failed" ? outcome.detail : "timeout";
      await this.notifyRunFailure(session, runFailureText(this.text.run, outcome.kind, detail));
    }

    // With tools, the status message already says so. Text past the message limit may still be going out.
    if (stopped && session.tools.isEmpty) {
      await session.reply.idle();
      await this.sendStopNotice(runId, destinationOf(session.chatId, session.topicId));
    }
  }

  /**
   * After a run's reply sender halted: keeps what it could not send (a failover's or the model's discarded
   * messages excepted) as one inbox entry for the run, and tells the run's chat once, in its own forum topic
   * (T-357, T-1518). The wording promises the rest only when it was kept. A run whose sender never halted does
   * nothing. Never rejects.
   */
  private async settleUndelivered(session: RunSession): Promise<void> {
    await session.reply.idle();
    const lost = session.reply.undelivered();
    if (lost.length === 0) return;
    const rest = lost
      .filter((block) => !block.overflow.discarded)
      .map((block) => block.text)
      .join("\n\n");
    const kept = hasVisibleText(rest) && this.keepUndelivered(session, rest);
    try {
      await this.sender.sendWithThread(
        destinationOf(session.chatId, session.topicId),
        kept ? this.text.run.partialDeliveryHeld : this.text.run.partialDelivery,
      );
    } catch (err) {
      this.logger?.warn("telegram.reply.abort_notice_failed", { chatId: session.chatId, error: errorMessage(err) });
    }
  }

  /** One inbox entry for the rest of the reply. A keeper that throws counts as not kept. */
  private keepUndelivered(session: RunSession, rest: string): boolean {
    if (session.keepUndelivered !== true || !this.holdUndelivered) return false;
    try {
      return this.holdUndelivered(session.sessionKey, `${this.text.run.undeliveredHeader}\n${rest}`);
    } catch (err) {
      this.logger?.warn("telegram.reply.hold_failed", { sessionKey: session.sessionKey, error: errorMessage(err) });
      return false;
    }
  }

  /**
   * Sends a notice to the chat of the run that raised it — the chat comes from the run's own session,
   * never from the listener, so another chat's run cannot receive it. Plain text: the sender already
   * wrote a complete sentence (a profile notice carries the user's own words), so it must appear as
   * written, not as formatting. `severity` and `toolResultText` are not used: this channel shows no
   * tool results to deduplicate against. A failed send is logged with the kind but never the message,
   * and the run goes on.
   */
  private async sendNotice(
    runId: string,
    session: RunSession,
    kind: string,
    message: string,
    skillDraft?: { name: string },
  ): Promise<void> {
    try {
      const keyboard = skillDraft ? this.skillDraftKeyboard?.(session, skillDraft.name) : undefined;
      if (keyboard) {
        await this.sender.sendRaw(
          { chatId: session.chatId, ...(session.topicId !== undefined ? { topicId: session.topicId } : {}) },
          message,
          { reply_markup: keyboard },
        );
        return;
      }
      await this.sender.sendWithThread(destinationOf(session.chatId, session.topicId), message);
    } catch (err) {
      this.logger?.warn("telegram.notice.send_failed", {
        runId,
        chatId: session.chatId,
        kind,
        error: errorMessage(err),
      });
    }
  }

  /** Notifies run failure or timeout as a new message (ISSUE-R2), in the forum topic the run came from like
   * every other reply. If the notice itself fails, only a log is kept. */
  private async notifyRunFailure(session: RunSession, text: string): Promise<void> {
    try {
      await this.sender.sendWithThread(destinationOf(session.chatId, session.topicId), text);
    } catch (err) {
      this.logger?.warn("telegram.failure_notify.error", {
        chatId: session.chatId,
        error: errorMessage(err),
      });
    }
  }

  // ---------------------------------------------------------------------------
  // ChannelMessageOps: the path by which the model acts on its own messages after the fact
  //
  // The target is implicitly designated by runId. The model has never seen a message_id,
  // so it would make one up if it were an argument (see contracts/channels/message-ops.ts).
  // ---------------------------------------------------------------------------

  async reactToIncoming(runId: string, emoji: string): Promise<MessageOpResult> {
    const session = this.sessions.get(runId);
    if (!session) return { ok: false, reason: "no active turn" };
    if (session.incomingMessageId === undefined) {
      return { ok: false, reason: "no incoming message to react to" };
    }
    // The model's reaction replaces ours; keep it when the run starts.
    session.holdsWaitingMark = false;
    try {
      await this.api.setMessageReaction(session.chatId, session.incomingMessageId, [
        { type: "emoji", emoji: emoji as never },
      ]);
      return { ok: true };
    } catch (err) {
      return { ok: false, reason: errorMessage(err) };
    }
  }

  /**
   * ⚠️ Does **not** call `editMessageText` directly.
   *
   * The live preview redraws the same message throughout the run, so editing it directly from behind would
   * be overwritten by the next throttle tick with the accumulated body, erasing the edit. The owner of the
   * content is the single `DraftStream`. Here we only ask that owner to perform the replacement. This way the
   * throttle, cap, failure handling, and committedLength invariant all apply unchanged.
   */
  async replaceOwnMessage(runId: string, text: string): Promise<MessageOpResult> {
    const session = this.sessions.get(runId);
    if (!session) return { ok: false, reason: "no active turn" };
    session.draft.replaceBody(text);
    return { ok: true };
  }

  /** A file into the conversation the run answers in — its chat and the topic it came from (T-1863). */
  async sendFileForRun(runId: string, file: OutgoingFile): Promise<MessageOpResult> {
    const session = this.sessions.get(runId);
    if (!session) return { ok: false, reason: "no active turn" };
    return this.sender.sendFile(destinationOf(session.chatId, session.topicId), file);
  }

  async deleteOwnMessage(runId: string): Promise<MessageOpResult> {
    const session = this.sessions.get(runId);
    if (!session) return { ok: false, reason: "no active turn" };
    const messageId = session.sink.messageId;
    if (messageId === undefined) return { ok: false, reason: "nothing sent yet in this turn" };
    try {
      await this.api.deleteMessage(session.chatId, messageId);
      // Stops the stream and forgets the edit target. Later deltas create a new message.
      session.draft.abandon();
      session.sink.forgetMessage();
    } catch (err) {
      return { ok: false, reason: errorMessage(err) };
    }
    // The overflow messages of a body past 4096 (T-1358) are part of the same reply, so they go too. The tail
    // of the sealed draft is sent at settle time; marking the segment discarded stops that send and deletes
    // any overflow message whose delivery is still in flight. Each is deleted on its own; a failure is
    // reported but the rest are still tried.
    session.overflow.discarded = true;
    await session.overflow.sent;
    const failures: string[] = [];
    for (const id of session.overflow.ids.splice(0)) {
      try {
        await this.api.deleteMessage(session.chatId, id);
      } catch (err) {
        failures.push(errorMessage(err));
      }
    }
    return failures.length === 0 ? { ok: true } : { ok: false, reason: `overflow message delete failed: ${failures[0]}` };
  }
}

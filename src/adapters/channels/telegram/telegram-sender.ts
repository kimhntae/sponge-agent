/**
 * adapters/channels/telegram/telegram-sender.ts
 *
 * Sending text to a Telegram chat: forum-topic routing, the 4096-character split, Markdown→HTML with a
 * plain-text fallback, and the retry budget. Every other part of the adapter that sends a whole message
 * through these rules takes this object, so "how a message reaches a topic and how a failed send is
 * retried" is one piece of knowledge, and the give-up logs (`telegram.send.*`) come from one place.
 *
 * `sendRaw(dest, text, extra?)` is the one place in the adapter that calls `api.sendMessage`, except the sends
 * that never route to a topic (owner 1:1 notices, the blocked-chat notice) and the topic send/probe in
 * project-topics — that list is pinned by `test/tooling/telegram-direct-send.test.ts`.
 *
 * `sendText` takes the model's Markdown as a string, or a message of several formats as segments (T-2014): a
 * scheduled result kept in the inbox goes through the same conversion, split and retries as a live reply, beside
 * sponge's own lines that must show as written. A text with a table goes out as one rich message (`rich-message.ts`,
 * T-2013), the only form Telegram draws a table in; this is the one place that calls `api.sendRichMessage`.
 *
 * `sendFile(dest, file)` is the one place that uploads a file (T-1863): a picture through `sendPhoto`, anything else
 * through `sendDocument`, into the destination's topic like a text. It is not retried — an upload Telegram already
 * took would arrive twice — and it settles as a value, so the model reads why a file did not arrive. The file is read
 * by `readOutgoingFile` (`platform/fs/outgoing-file.ts`), never by name: a link put on its way since it was judged fails
 * the send (T-2437).
 */
import { InputFile, type Api } from "grammy";
import type { OutgoingFile } from "../../../contracts/channels/file-send.js";
import type { TextSegment } from "../../../contracts/channels/text-format.js";
import type { MessageOpResult } from "../../../contracts/channels/message-ops.js";
import { readOutgoingFile } from "../../../platform/fs/outgoing-file.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import type { Message } from "grammy/types";
import { threadOptionsOf, type TgDestination } from "./destination.js";
import { NO_LINK_PREVIEW } from "./link-preview.js";
import { splitSegmentsForTelegram } from "./split.js";
import { toRichMessage, type RichConversion } from "./rich-message.js";
import { convertMarkdownToTelegramHtml, escapeTelegramHtml, flattenMarkdownTables, type TelegramHtmlConversion } from "./markdown-html.js";
import {
  classifySendFailure,
  decideSendRetry,
  type SendFailure,
  type SendGiveUpReason,
} from "./send-retry.js";
import { httpErrorCause } from "./http-error-cause.js";
import { errorMessage } from "../../../contracts/errors.js";

/**
 * Send budget. Passed to `SerialReplySender` **explicitly**.
 *
 * It used to rely implicitly on the pipeline default (15 seconds), so the adapter could not
 * tell how long it could afford to wait for retries. Changing the default would also silently
 * break the retry policy.
 */
export const SEND_TIMEOUT_MS = 15_000;

/**
 * Share of the budget usable for retry waits. The rest is kept for real network round trips.
 * Waiting out the full budget would make the retry request itself time out.
 */
const RETRY_BUDGET_RATIO = 0.8;

/** Retry wait. The policy function stays pure; the actual waiting happens here. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * `TelegramSender.sendRaw` without the sender: for the parts that hold only `Pick<Api, "sendMessage">` (the
 * approval prompt, the model gate, the resume picker). Same rule, same call shape — see `sendRaw`.
 */
export function sendToDestination(
  api: Pick<Api, "sendMessage">,
  dest: TgDestination,
  text: string,
  extra?: Parameters<Api["sendMessage"]>[2],
): Promise<Message.TextMessage> {
  const options = { ...extra, ...threadOptionsOf(dest) };
  if (Object.keys(options).length === 0) return api.sendMessage(dest.chatId, text);
  return api.sendMessage(dest.chatId, text, options);
}

/** One message as Telegram HTML: Markdown stretches converted, plain ones escaped. `undefined` when all of it is plain. */
function toTelegramHtml(pieces: readonly TextSegment[]): TelegramHtmlConversion | undefined {
  if (pieces.every((piece) => piece.format === "plain")) return undefined;
  const converted = pieces.map((piece): TelegramHtmlConversion =>
    piece.format === "markdown" ? convertMarkdownToTelegramHtml(piece.text) : { html: escapeTelegramHtml(piece.text), formatting: "kept" },
  );
  return {
    html: converted.map((piece) => piece.html).join(""),
    formatting: converted.some((piece) => piece.formatting === "dropped") ? "dropped" : "kept",
  };
}

export class TelegramSender {
  private readonly nowMs: () => number;

  constructor(
    private readonly api: Api,
    private readonly logger: StructuredLogger | undefined,
    /** `nowMs` is the clock for the retry budget; tests inject one to exhaust the budget without waiting. */
    options: { readonly nowMs?: () => number } = {},
  ) {
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  /**
   * Splits the **raw Markdown** at the 4096-character limit, then converts each chunk to Telegram HTML before
   * sending (ISSUE-R3). The legacy Markdown parse mode differs in syntax from standard LLM Markdown, so it
   * caused frequent 400s (2026-09-29).
   *
   * A text with a table is first tried as one rich message (`sendAsRich`); the rest of this comment is about the
   * text that did not go out that way.
   *
   * When Telegram answers with an error code (a parse error, a 400 for exceeding the length after conversion,
   * etc.), the **raw chunk** is retried once as plain text. A transport failure, where the request never
   * reached Telegram, is not retried because dropping parse_mode would give the same result, and if the first
   * request was already processed by the server, the same message would be sent twice.
   *
   * If the retry also fails, or on a transport failure, it throws so that the upper layer
   * (SerialReplySender)
   * onAbort takes over.
   *
   * `onSent` hears the id of each chunk as soon as that chunk is on screen, not once at the end: when a later
   * chunk throws, the earlier ones are already visible, and a caller that has to delete them later (an
   * abandoned failover attempt, T-1358) would otherwise never learn their ids.
   *
   * `text` is Markdown, or segments that say their own format (none of them empty). A chunk that is plain throughout is
   * sent without a parse mode and has no plain retry: there is no formatting to drop. `onProgress` hears after each
   * chunk what is still to send (`SegmentedPart.rest`, tables already as list lines), `[]` after the last, so a caller
   * that keeps unsent text keeps exactly that. Once `signal` aborts, no further request starts — no next chunk, and
   * no retry of the one that was in flight, whose text the caller has taken back by then.
   */
  async sendText(
    dest: TgDestination,
    text: string | readonly TextSegment[],
    options: {
      readonly onSent?: (messageId: number) => void;
      readonly onProgress?: (rest: readonly TextSegment[]) => void;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<void> {
    // **All** split chunks **share one budget**. The upper pipeline's timeout wraps
    // one `deliver` call (`SerialReplySender`), so if an earlier chunk spends time on retries, later chunks get less room.
    // To match the actual budget structure, the deadline is set once, outside the loop.
    const deadline = this.nowMs() + SEND_TIMEOUT_MS * RETRY_BUDGET_RATIO;

    const segments: readonly TextSegment[] = typeof text === "string" ? [{ text, format: "markdown" }] : text;
    const rich = toRichMessage(segments);
    if (rich.kind !== "no_table" && (await this.sendAsRich(dest, rich, deadline, options))) return;

    // Tables become list lines before the split, so a table cut at 4096 characters does not leave later
    // chunks with headerless rows that would show raw pipes (T-445). The plain fallback sends these lines too.
    const flattened = segments.map((s): TextSegment => (s.format === "markdown" ? { ...s, text: flattenMarkdownTables(s.text) } : s));
    for (const { pieces, rest } of splitSegmentsForTelegram(flattened)) {
      const part = pieces.map((piece) => piece.text).join("");
      let attempt = 0;
      /** Error code of the formatted send Telegram rejected, once the chunk fell back to plain text. */
      let rejectedCode: number | undefined;
      // Converts each raw chunk separately. Cutting after converting to HTML would split tags in half.
      const converted = toTelegramHtml(pieces);
      let html = converted?.html;
      if (converted?.formatting === "dropped") this.logFormatDropped(dest.chatId, "unbalanced");

      for (;;) {
        options.signal?.throwIfAborted();
        try {
          // A plain send passes no options argument at all: passing `undefined` would change the call shape,
          // and omitting it keeps the existing call contract unchanged.
          const sent = html !== undefined
            ? await this.sendRaw(dest, html, { parse_mode: "HTML" })
            : await this.sendRaw(dest, part);
          if (options.onSent) options.onSent(sent.message_id);
          options.onProgress?.(rest);
          // Logged only once the plain chunk is on screen: that is when its formatting is actually gone.
          if (converted !== undefined && html === undefined) this.logFormatDropped(dest.chatId, "rejected", rejectedCode);
          break;
        } catch (err) {
          attempt += 1;
          const failure = classifySendFailure(err);
          const decision = decideSendRetry(failure, {
            remainingBudgetMs: deadline - this.nowMs(),
            attempt,
            ...(converted === undefined ? { alreadyPlain: true } : {}),
          });

          if (decision.action === "retry_plain") {
            this.logger?.warn("telegram.send.markdown_fallback", {
              chatId: dest.chatId,
              kind: failure.kind,
              ...(failure.errorCode !== undefined ? { errorCode: failure.errorCode } : {}),
            });
            html = undefined;
            rejectedCode = failure.errorCode;
            continue;
          }

          if (decision.action === "retry_after") {
            this.logger?.warn("telegram.send.rate_limited", {
              chatId: dest.chatId,
              waitMs: decision.waitMs,
              attempt,
              ...(failure.errorCode !== undefined ? { errorCode: failure.errorCode } : {}),
            });
            await sleep(decision.waitMs);
            continue;
          }

          this.logSendGiveUp(dest.chatId, decision.reason, failure, err, deadline - this.nowMs());
          throw err;
        }
      }
    }
  }

  /**
   * Sends a text with a table as one rich message; `false` means nothing went out and the old way should send it:
   * past the limits, or Telegram refused the form. Retries follow the same policy and budget as a chunk.
   * A failure the old way could not fix either (blocked, topic gone, budget spent), or after which the message may
   * have arrived (a lost connection), is thrown, exactly as for a chunk.
   */
  private async sendAsRich(
    dest: TgDestination,
    converted: Exclude<RichConversion, { kind: "no_table" }>,
    deadline: number,
    options: NonNullable<Parameters<TelegramSender["sendText"]>[2]>,
  ): Promise<boolean> {
    const where = { chatId: dest.chatId, path: "send" };
    if (converted.kind === "over_limit") {
      this.logger?.info("telegram.rich.over_limit", where);
      return false;
    }
    for (let attempt = 1; ; attempt += 1) {
      options.signal?.throwIfAborted();
      let messageId: number;
      try {
        messageId = (await this.api.sendRichMessage(dest.chatId, converted.message, threadOptionsOf(dest))).message_id;
      } catch (err) {
        const failure = classifySendFailure(err);
        const errorCode = failure.errorCode !== undefined ? { errorCode: failure.errorCode } : {};
        const decision = decideSendRetry(failure, { remainingBudgetMs: deadline - this.nowMs(), attempt });
        if (decision.action === "retry_after") {
          this.logger?.warn("telegram.send.rate_limited", { chatId: dest.chatId, waitMs: decision.waitMs, attempt, ...errorCode });
          await sleep(decision.waitMs);
          continue;
        }
        this.logger?.warn("telegram.rich.failed", { ...where, kind: failure.kind, ...errorCode });
        if (decision.action === "retry_plain" || decision.reason === "attempts_exhausted") return false;
        this.logSendGiveUp(dest.chatId, decision.reason, failure, err, deadline - this.nowMs());
        throw err;
      }
      options.onSent?.(messageId);
      options.onProgress?.([]);
      this.logger?.info("telegram.rich.sent", where);
      return true;
    }
  }

  /**
   * The one place a message is sent with its destination: topic routing comes from `dest`, `extra` carries the
   * rest (parse mode, keyboard, notification flag). The options argument is attached only when something is
   * set — passing `undefined` or `{}` and omitting the argument **differ in call shape**, and in a plain chat
   * without topics the call stays exactly as before. The destination's topic wins over a thread id in `extra`.
   */
  async sendRaw(
    dest: TgDestination,
    text: string,
    extra?: Parameters<Api["sendMessage"]>[2],
  ): Promise<Message.TextMessage> {
    return sendToDestination(this.api, dest, text, extra);
  }

  /** A chunk went out without its formatting. Same event as the live reply's final edit, so one grep finds both. */
  private logFormatDropped(chatId: number, reason: "unbalanced" | "rejected", errorCode?: number): void {
    this.logger?.warn("telegram.format.dropped", {
      chatId,
      path: "send",
      reason,
      ...(errorCode !== undefined ? { errorCode } : {}),
    });
  }

  async sendFile(dest: TgDestination, file: OutgoingFile): Promise<MessageOpResult> {
    const read = await readOutgoingFile(file);
    if (!read.ok) {
      this.logger?.warn("telegram.send.file_failed", {
        chatId: dest.chatId,
        kind: file.kind,
        failure: "unreadable",
        code: read.code,
      });
      return { ok: false, reason: `the file could not be read (${read.code})` };
    }
    const upload = new InputFile(read.bytes, file.name);
    const options = { ...threadOptionsOf(dest), ...(file.caption !== undefined ? { caption: file.caption } : {}) };
    try {
      if (file.kind === "photo") await this.api.sendPhoto(dest.chatId, upload, options);
      else await this.api.sendDocument(dest.chatId, upload, options);
      return { ok: true };
    } catch (err) {
      const failure = classifySendFailure(err);
      this.logger?.warn("telegram.send.file_failed", {
        chatId: dest.chatId,
        kind: file.kind,
        failure: failure.kind,
        ...(failure.errorCode !== undefined ? { errorCode: failure.errorCode } : {}),
      });
      return { ok: false, reason: errorMessage(err) };
    }
  }

  async sendWithThread(dest: TgDestination, text: string, base?: { parse_mode?: "HTML" }): Promise<unknown> {
    return this.sendRaw(dest, text, base);
  }

  /**
   * Command reply. A failure still ends command processing, so only a log is kept.
   *
   * Link previews are off for every command reply: these are lists and notices sponge builds itself, and a
   * preview card makes Telegram load a site named in them (e.g. a blocked one in the browser history). Not
   * chosen per command, so a new command cannot forget it.
   */
  async replyToCommand(dest: TgDestination, body: string): Promise<void> {
    try {
      await this.sendRaw(dest, body, NO_LINK_PREVIEW);
    } catch (err) {
      this.logger?.warn("telegram.command.reply_failed", { chatId: dest.chatId, error: errorMessage(err) });
    }
  }

  async typing(dest: TgDestination): Promise<unknown> {
    const thread = threadOptionsOf(dest);
    return thread.message_thread_id !== undefined
      ? this.api.sendChatAction(dest.chatId, "typing", { message_thread_id: thread.message_thread_id })
      : this.api.sendChatAction(dest.chatId, "typing");
  }

  /**
   * Records why the retry was abandoned.
   *
   * **Does not include the error message or `description`**, because Telegram can echo request content back
   * and leak conversation text into the logs. A lost connection adds only what `httpErrorCause` takes from `err`.
   */
  private logSendGiveUp(
    chatId: number,
    reason: SendGiveUpReason,
    failure: SendFailure,
    err: unknown,
    remainingMs: number,
  ): void {
    const base = {
      chatId,
      kind: failure.kind,
      ...(failure.errorCode !== undefined ? { errorCode: failure.errorCode } : {}),
    };
    if (reason === "transport") {
      this.logger?.warn("telegram.send.transport_error", { ...base, ...httpErrorCause(err) });
      return;
    }
    if (reason === "thread_gone") {
      this.logger?.warn("telegram.send.thread_gone", base);
      return;
    }
    if (reason === "fatal") {
      this.logger?.warn("telegram.send.forbidden", base);
      return;
    }
    if (reason === "budget_exceeded") {
      this.logger?.warn("telegram.send.retry_budget_exceeded", {
        ...base,
        remainingMs,
        ...(failure.retryAfterMs !== undefined ? { requiredMs: failure.retryAfterMs } : {}),
      });
      return;
    }
    this.logger?.warn("telegram.send.attempts_exhausted", base);
  }
}

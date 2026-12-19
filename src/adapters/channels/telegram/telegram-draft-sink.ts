/**
 * adapters/channels/telegram/telegram-draft-sink.ts
 *
 * Pushes the text produced by `DraftStream` into **one** Telegram message.
 * The first render creates the message with `sendMessage`; afterwards the same `message_id`
 * is overwritten continuously with `editMessageText`.
 *
 * Why the preview is sent without parse_mode: mid-stream text is expected to have incomplete
 * Markdown (an open `**`, an unclosed code fence). Sending with a formatting mode would risk
 * conversion and parse failures on every edit, and adding the plain fallback would double the API calls,
 * giving back what the throttle saved. Formatting is applied only in the final render.
 *
 * A body with a table is finished as a rich message instead (`renderFinalRich`, T-2013): the same message is edited once
 * into Telegram's own table. Anything that goes wrong there falls back to the formatted final render.
 *
 * Why grammy is not imported: by injecting `send`/`edit`, this module can be fully tested with mocks alone.
 * It follows the same principle that `send-retry.ts` uses to avoid depending on grammy.
 */
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { classifySendFailure, decideSendRetry } from "./send-retry.js";
import { convertMarkdownToTelegramHtml } from "./markdown-html.js";
import { toRichMessage, type RichMessage } from "./rich-message.js";
import { errorMessage } from "../../../contracts/errors.js";

/** Whether converted HTML carries any tag; escaped text never contains a raw `<`. */
const TAG = /<[a-z]/;

export type SendMessageFn = (
  chatId: number,
  text: string,
  options?: { parse_mode?: "HTML" },
) => Promise<unknown>;

export type EditMessageTextFn = (
  chatId: number,
  messageId: number,
  text: string,
  options?: { parse_mode?: "HTML" },
) => Promise<unknown>;

export type EditRichMessageFn = (chatId: number, messageId: number, message: RichMessage) => Promise<unknown>;

export type TelegramDraftSinkOptions = {
  chatId: number;
  runId: string;
  send: SendMessageFn;
  edit: EditMessageTextFn;
  /** Absent for a message that never carries model text (the tool status board). */
  editRich?: EditRichMessageFn;
  logger?: StructuredLogger;
};

/** Extracts message_id from a grammy response. It is an external boundary, so its shape must be checked. */
function extractMessageId(result: unknown): number | undefined {
  if (typeof result === "object" && result !== null) {
    const shape = result as { message_id?: unknown };
    if (typeof shape.message_id === "number") return shape.message_id;
  }
  return undefined;
}

export class TelegramDraftSink {
  private readonly chatId: number;
  private readonly runId: string;
  private readonly send: SendMessageFn;
  private readonly edit: EditMessageTextFn;
  private readonly editRich: EditRichMessageFn | undefined;
  private readonly logger: StructuredLogger | undefined;

  private msgId: number | undefined;

  constructor(options: TelegramDraftSinkOptions) {
    this.chatId = options.chatId;
    this.runId = options.runId;
    this.send = options.send;
    this.edit = options.edit;
    this.editRich = options.editRich;
    this.logger = options.logger;
  }

  /** The message id this sink is editing (undefined before the first send). */
  get messageId(): number | undefined {
    return this.msgId;
  }

  /**
   * Forgets the message being edited.
   *
   * Call this after the message is deleted. Later renders become **new sends** rather than edits,
   * so the remaining response keeps its destination; this recovers naturally, with no special branch.
   */
  forgetMessage(): void {
    this.msgId = undefined;
  }

  /**
   * Preview render — always plain. Failures are rethrown: whether to give up on streaming is
   * decided by `DraftStream` (this module does not decide).
   *
   * Exception: "not modified" is not a failure — the screen already shows the desired state.
   * If a tool starts and ends within one throttle window, the render text matches the previous one.
   */
  async render(text: string): Promise<void> {
    try {
      if (this.msgId === undefined) {
        const result = await this.send(this.chatId, text);
        this.msgId = extractMessageId(result);
        this.logger?.info("telegram.stream.start", { chatId: this.chatId, runId: this.runId });
        return;
      }
      await this.edit(this.chatId, this.msgId, text);
    } catch (err) {
      if (this.absorbNotModified(err)) return;
      this.logFailure(err);
      throw err;
    }
  }

  /**
   * Final render of a body with a table: edits the message into a rich one holding the **whole** body, past 4096
   * characters too. Returns whether the body is on screen that way; `false` means the caller finishes it with
   * `renderFinal` and sends the rest, whatever the reason — no table, past the limits, or a failed edit.
   *
   * Even a lost connection is answered with `false`: the old way edits the same message, so it overwrites a rich edit
   * that did land instead of showing the text twice. Nothing is waited for, as in `renderFinal`.
   */
  async renderFinalRich(text: string): Promise<boolean> {
    if (!this.editRich || this.msgId === undefined) return false;
    const converted = toRichMessage([{ text, format: "markdown" }]);
    if (converted.kind === "no_table") return false;
    const where = { chatId: this.chatId, runId: this.runId, path: "final_edit" };
    if (converted.kind === "over_limit") {
      this.logger?.info("telegram.rich.over_limit", where);
      return false;
    }
    try {
      await this.editRich(this.chatId, this.msgId, converted.message);
    } catch (err) {
      const failure = classifySendFailure(err);
      if (failure.notModified !== true) {
        this.logger?.warn("telegram.rich.failed", {
          ...where,
          kind: failure.kind,
          ...(failure.errorCode !== undefined ? { errorCode: failure.errorCode } : {}),
        });
        return false;
      }
    }
    this.logger?.info("telegram.rich.sent", where);
    return true;
  }

  /**
   * Final render — converts LLM Markdown to Telegram HTML (`convertMarkdownToTelegramHtml`) and sends it.
   * On an error code, it retries **the original Markdown** once as plain text (as `TelegramSender.sendText` does).
   * Using the converted output for the fallback would show entities like `&lt;` as-is.
   * A transport failure where the request never reached Telegram is not retried: removing parse_mode
   * would give the same result, and a processed first request would send the same content twice.
   */
  async renderFinal(text: string): Promise<void> {
    const converted = convertMarkdownToTelegramHtml(text);
    if (converted.formatting === "dropped") this.logFormatDropped("unbalanced");
    try {
      await this.write(converted.html, { parse_mode: "HTML" });
    } catch (err) {
      // A body with no formatting elements matches the preview, so delivery is already complete. Logged at
      // info, not debug: when the HTML did carry tags, Telegram keeping the plain preview means the
      // formatting never landed, and that must be visible in the production log (T-1398).
      if (classifySendFailure(err).notModified === true) {
        this.logger?.info("telegram.stream.final_not_modified", {
          chatId: this.chatId,
          runId: this.runId,
          formatted: TAG.test(converted.html),
        });
        return;
      }
      const failure = classifySendFailure(err);
      this.logFailure(err);
      // The budget is set to 0: by this point the body has already reached the user, and only formatting
      // remains. Waiting several seconds on a 429 would delay run completion for no benefit.
      // The policy decides the split: 400 has no wait, so it retries as plain (keeps existing behavior);
      // 403, transport, 429, and 5xx are abandoned.
      const decision = decideSendRetry(failure, { remainingBudgetMs: 0, attempt: 1 });
      if (decision.action !== "retry_plain") throw err;
      try {
        await this.write(text);
      } catch (plainErr) {
        // A plain retry equal to the preview leaves that plain preview on screen, so formatting is lost too.
        if (!this.absorbNotModified(plainErr)) throw plainErr;
      }
      // Logged only once the plain text is on screen: that is when the formatting is actually gone.
      this.logFormatDropped("rejected", failure.errorCode);
    }
  }

  /** The final render shows the body without its formatting. One event name for every cause, so it greps. */
  private logFormatDropped(reason: "unbalanced" | "rejected", errorCode?: number): void {
    this.logger?.warn("telegram.format.dropped", {
      chatId: this.chatId,
      runId: this.runId,
      path: "final_edit",
      reason,
      ...(errorCode !== undefined ? { errorCode } : {}),
    });
  }

  /** On a not-modified 400, logs one debug line and returns true; the caller treats it as success. */
  private absorbNotModified(err: unknown): boolean {
    if (classifySendFailure(err).notModified !== true) return false;
    this.logger?.debug("telegram.stream.not_modified", { chatId: this.chatId, runId: this.runId });
    return true;
  }

  private async write(text: string, options?: { parse_mode?: "HTML" }): Promise<void> {
    if (this.msgId === undefined) {
      const result = await this.send(this.chatId, text, options);
      this.msgId = extractMessageId(result);
      return;
    }
    await this.edit(this.chatId, this.msgId, text, options);
  }

  private logFailure(err: unknown): void {
    const failure = classifySendFailure(err);
    this.logger?.warn("telegram.stream.edit_failed", {
      chatId: this.chatId,
      runId: this.runId,
      kind: failure.kind,
      ...(failure.errorCode !== undefined ? { errorCode: failure.errorCode } : {}),
      error: errorMessage(err),
    });
  }
}

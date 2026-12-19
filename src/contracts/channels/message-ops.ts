/**
 * contracts/channels/message-ops.ts
 *
 * A narrow port for the model to act on messages it has already sent.
 *
 * Why no `messageId`: the model has **never seen a message id.** It is in neither the transcript
 * nor the system context, and the model never calls a tool to send replies (the runtime delivers them
 * automatically). A tool taking an id as an argument would force the model to make one up.
 * So the target is **implicitly named by `runId`** — "the messages I sent in this run",
 * "the user message I am replying to now". The channel adapter already knows that context.
 *
 * Why the result is a `Result` shape: a tool failure must not break the run. Failures come back
 * as values, not exceptions, and reach the model as a tool_result.
 */

export type MessageOpResult = { ok: true } | { ok: false; reason: string };

export interface ChannelMessageOps {
  /** Adds an emoji reaction to the user message currently being answered. */
  reactToIncoming(runId: string, emoji: string): Promise<MessageOpResult>;
  /**
   * Replaces the content of the message I sent in this run.
   *
   * ⚠️ Implementations must not call the send API directly; they must **ask the owner of the message
   * content to replace it**. If something else periodically redraws the same message, such as a live
   * preview, any content edited directly is overwritten on the next render.
   */
  replaceOwnMessage(runId: string, text: string): Promise<MessageOpResult>;
  /** Deletes the message I sent in this run. The target is limited to that scope. */
  deleteOwnMessage(runId: string): Promise<MessageOpResult>;
}

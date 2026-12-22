import type Anthropic from "@anthropic-ai/sdk";

export type AnthropicToolUseBlock = {
  type: "tool_use";
  id: string;
  name: string;
  input: unknown;
  /** Why the streamed argument text was not valid JSON; `input` is then `{}` and the call must not run. */
  inputError?: string;
};
/**
 * Every stop reason the Messages API sends. The SDK's stable union does not have `model_context_window_exceeded`
 * yet (only its beta one does): models from 4.5 on send it when the answer runs into the context window.
 */
export type AnthropicStopReason = Anthropic.Messages.StopReason | "model_context_window_exceeded";

export type StreamUsage = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** `cacheWriteTokens` split by cache lifetime, when the server reports the split. */
  cacheWrite5mTokens?: number;
  cacheWrite1hTokens?: number;
};

export type StreamCollectResult = {
  text: string;
  toolUseBlocks: AnthropicToolUseBlock[];
  /** The `message_delta` stop reason; null when the stream ended without one. */
  stopReason: AnthropicStopReason | null;
  usage?: StreamUsage;
  /**
   * The response's `thinking` / `redacted_thinking` blocks, in stream order and in the shape the server sent
   * (a block without a signature carries none). Empty when the server sent none. sponge never asks for thinking, but
   * the models from 5.5 on think without being asked, and those tokens count toward `max_tokens`.
   */
  reasoningBlocks: Anthropic.Messages.ContentBlockParam[];
  /**
   * The response's reasoning, text and tool_use blocks as one list, in stream order, ready to send back. A reasoning
   * block is only valid after exactly what preceded it, so text blocks are not joined and nothing is moved. Two things
   * the API refuses are not repeated: an empty text block is left out, and tool arguments that are not an object are `{}`.
   */
  receivedBlocks: Anthropic.Messages.ContentBlockParam[];
};

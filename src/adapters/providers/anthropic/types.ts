import type Anthropic from "@anthropic-ai/sdk";

export type AnthropicToolUseBlock = {
  type: "tool_use";
  id: string;
  name: string;
  input: unknown;
  /** Why the streamed argument text was not valid JSON; `input` is then `{}` and the call must not run. */
  inputError?: string;
};
export type StreamUsage = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
};

export type StreamCollectResult = {
  text: string;
  toolUseBlocks: AnthropicToolUseBlock[];
  /** The `message_delta` stop reason; null when the stream ended without one. */
  stopReason: Anthropic.Messages.StopReason | null;
  usage?: StreamUsage;
  /**
   * The response's `thinking` / `redacted_thinking` blocks, in stream order and in the shape the server sent
   * (a block without a signature carries none). Sent back at the head of the tool-call assistant message;
   * empty when the server sent none (the Anthropic API sends none unless thinking is requested).
   */
  reasoningBlocks: Anthropic.Messages.ContentBlockParam[];
};

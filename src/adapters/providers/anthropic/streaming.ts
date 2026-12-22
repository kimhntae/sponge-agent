import type Anthropic from "@anthropic-ai/sdk";
import type { AnthropicStopReason, StreamCollectResult, StreamUsage, AnthropicToolUseBlock } from "./types.js";
import { errorMessage } from "../../../contracts/errors.js";
import { parseToolCallInput } from "../../../contracts/execution.js";

type InputStream = AsyncIterable<Anthropic.Messages.RawMessageStreamEvent>;

type PartialReasoning =
  | { kind: "thinking"; thinking: string; signature: string | undefined }
  | { kind: "redacted"; data: string };

/**
 * The block to send back, as the server sent it. A compatible server may stream a thinking block without a
 * signature; the SDK type requires one, so that wire shape is cast here, at the stream boundary, instead of
 * inventing a signature value the server never gave.
 */
function toReasoningParam(partial: PartialReasoning): Anthropic.Messages.ContentBlockParam {
  if (partial.kind === "redacted") return { type: "redacted_thinking", data: partial.data };
  if (partial.signature !== undefined) {
    return { type: "thinking", thinking: partial.thinking, signature: partial.signature };
  }
  const unsigned = { type: "thinking", thinking: partial.thinking };
  return unsigned as unknown as Anthropic.Messages.ContentBlockParam;
}

/**
 * The tool call to send back. The wire needs an object here. Whether the call runs is the loop's decision
 * (`run-loop.ts`), which refuses arguments that are not an object; this only keeps the request well-formed.
 */
export function toToolUseParam(block: AnthropicToolUseBlock): Anthropic.Messages.ToolUseBlockParam {
  const parsed = parseToolCallInput(block.input);
  return { type: "tool_use", id: block.id, name: block.name, input: parsed.ok ? parsed.input : {} };
}

/**
 * collectStream
 *
 * Iterates an Anthropic SDK raw stream, calling `onChunk` on each text delta.
 * Collects tool_use blocks and returns them alongside the full text and stop reason, plus every block in the order
 * it arrived (`receivedBlocks`).
 *
 * Respects the provided AbortSignal: throws an AbortError if aborted mid-stream.
 */
export async function collectStream(
  stream: InputStream,
  onChunk: ((text: string) => void) | undefined,
  signal: AbortSignal,
  onThinkingChunk?: (text: string) => void,
): Promise<StreamCollectResult> {
  let text = "";
  const toolUseBlocks: AnthropicToolUseBlock[] = [];
  const reasoningBlocks: Anthropic.Messages.ContentBlockParam[] = [];
  // Reasoning blocks being streamed, by content-block index; finished on `content_block_stop`.
  const partialReasoning = new Map<number, PartialReasoning>();
  const receivedBlocks: Anthropic.Messages.ContentBlockParam[] = [];
  // Text blocks by content-block index. Each is in `receivedBlocks` from its first delta and grows there, so an
  // empty one never enters the list.
  const textBlocks = new Map<number, Anthropic.Messages.TextBlockParam>();
  // Stays null unless a `message_delta` says why the turn stopped: no default reads a cut stream as finished.
  let stopReason: AnthropicStopReason | null = null;
  let usage: StreamUsage | undefined;

  // Partial tool_use accumulator (input arrives as JSON delta chunks)
  const partialTools = new Map<
    number,
    { id: string; name: string; inputJson: string }
  >();

  for await (const event of stream) {
    if (signal.aborted) {
      throw new DOMException("Stream aborted", "AbortError");
    }

    if (event.type === "message_start" && event.message.usage) {
      const u = event.message.usage;
      usage = {
        inputTokens: u.input_tokens,
        outputTokens: u.output_tokens,
        // The SDK types these as `number | null`; null means "not reported", the same as absent.
        cacheReadTokens: u.cache_read_input_tokens ?? undefined,
        cacheWriteTokens: u.cache_creation_input_tokens ?? undefined,
        cacheWrite5mTokens: u.cache_creation?.ephemeral_5m_input_tokens ?? undefined,
        cacheWrite1hTokens: u.cache_creation?.ephemeral_1h_input_tokens ?? undefined,
      };
    } else if (event.type === "content_block_start") {
      const block = event.content_block;
      if (block.type === "tool_use") {
        partialTools.set(event.index, {
          id: block.id,
          name: block.name,
          inputJson: "",
        });
      } else if (block.type === "thinking") {
        partialReasoning.set(event.index, {
          kind: "thinking",
          thinking: block.thinking ?? "",
          signature: block.signature ? block.signature : undefined,
        });
      } else if (block.type === "redacted_thinking") {
        // No readable text, so nothing goes to the user; the block is only sent back.
        partialReasoning.set(event.index, { kind: "redacted", data: block.data });
      }
    } else if (event.type === "content_block_delta") {
      const delta = event.delta;
      if (delta.type === "text_delta") {
        text += delta.text;
        const open = textBlocks.get(event.index);
        if (open) {
          open.text += delta.text;
        } else if (delta.text !== "") {
          const block: Anthropic.Messages.TextBlockParam = { type: "text", text: delta.text };
          textBlocks.set(event.index, block);
          receivedBlocks.push(block);
        }
        onChunk?.(delta.text);
      } else if (delta.type === "input_json_delta") {
        const partial = partialTools.get(event.index);
        if (partial) {
          partial.inputJson += delta.partial_json;
        }
      } else if (delta.type === "thinking_delta") {
        onThinkingChunk?.(delta.thinking);
        const partial = partialReasoning.get(event.index);
        if (partial?.kind === "thinking") partial.thinking += delta.thinking;
      } else if (delta.type === "signature_delta") {
        const partial = partialReasoning.get(event.index);
        if (partial?.kind === "thinking") partial.signature = (partial.signature ?? "") + delta.signature;
      }
    } else if (event.type === "content_block_stop") {
      const reasoning = partialReasoning.get(event.index);
      if (reasoning) {
        const block = toReasoningParam(reasoning);
        reasoningBlocks.push(block);
        receivedBlocks.push(block);
        partialReasoning.delete(event.index);
      }
      const partial = partialTools.get(event.index);
      if (partial) {
        // No argument text at all is a call without arguments. Text that is not JSON (a stream cut
        // mid-call, a malformed model output) is reported, not turned into empty arguments.
        let input: unknown = {};
        let inputError: string | undefined;
        if (partial.inputJson !== "") {
          try {
            input = JSON.parse(partial.inputJson);
          } catch (err) {
            inputError = errorMessage(err);
          }
        }
        const block: AnthropicToolUseBlock = {
          type: "tool_use",
          id: partial.id,
          name: partial.name,
          input,
          ...(inputError !== undefined ? { inputError } : {}),
        };
        toolUseBlocks.push(block);
        receivedBlocks.push(toToolUseParam(block));
        partialTools.delete(event.index);
      }
    } else if (event.type === "message_delta") {
      if (event.delta.stop_reason) {
        stopReason = event.delta.stop_reason;
      }
      if (event.usage) {
        // Output tokens accumulate via message_delta usage
        if (usage) {
          usage.outputTokens = event.usage.output_tokens;
        }
      }
    }
  }

  return { text, toolUseBlocks, stopReason, usage, reasoningBlocks, receivedBlocks };
}

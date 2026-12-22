import type Anthropic from "@anthropic-ai/sdk";

type RawEvent = Anthropic.Messages.RawMessageStreamEvent;

/** Creates a fake async iterable stream of text chunks ending with end_turn */
export async function* makeTextStream(
  chunks: string[],
  stopReason = "end_turn",
): AsyncIterable<RawEvent> {
  yield {
    type: "content_block_start",
    index: 0,
    content_block: { type: "text", text: "" },
  } as RawEvent;

  for (const chunk of chunks) {
    yield {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: chunk },
    } as RawEvent;
  }

  yield { type: "content_block_stop", index: 0 } as RawEvent;

  yield {
    type: "message_delta",
    delta: { stop_reason: stopReason, stop_sequence: null },
    usage: { output_tokens: chunks.length },
  } as RawEvent;
}

/** Creates a stream with a tool_use block */
export async function* makeToolUseStream(
  tools: Array<{ id: string; name: string; input: unknown }>,
  textBefore = "",
): AsyncIterable<RawEvent> {
  let index = 0;

  if (textBefore) {
    yield {
      type: "content_block_start",
      index,
      content_block: { type: "text", text: "" },
    } as RawEvent;
    yield {
      type: "content_block_delta",
      index,
      delta: { type: "text_delta", text: textBefore },
    } as RawEvent;
    yield { type: "content_block_stop", index } as RawEvent;
    index++;
  }

  for (const tool of tools) {
    yield {
      type: "content_block_start",
      index,
      content_block: { type: "tool_use", id: tool.id, name: tool.name, input: {} },
    } as RawEvent;
    yield {
      type: "content_block_delta",
      index,
      delta: { type: "input_json_delta", partial_json: JSON.stringify(tool.input) },
    } as RawEvent;
    yield { type: "content_block_stop", index } as RawEvent;
    index++;
  }

  yield {
    type: "message_delta",
    delta: { stop_reason: "tool_use", stop_sequence: null },
    usage: { output_tokens: 10 },
  } as RawEvent;
}

/** Creates a slow stream (delays between chunks for abort testing) */
export async function* makeSlowStream(
  chunks: string[],
  delayMs: number,
): AsyncIterable<RawEvent> {
  yield {
    type: "content_block_start",
    index: 0,
    content_block: { type: "text", text: "" },
  } as RawEvent;

  for (const chunk of chunks) {
    await new Promise((r) => setTimeout(r, delayMs));
    yield {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: chunk },
    } as RawEvent;
  }

  yield { type: "content_block_stop", index: 0 } as RawEvent;
  yield {
    type: "message_delta",
    delta: { stop_reason: "end_turn", stop_sequence: null },
    usage: { output_tokens: chunks.length },
  } as RawEvent;
}

/** One content block of a reasoning-model response, in the order the server streams it. */
export type ReasoningStreamBlock =
  | { type: "thinking"; chunks: string[]; signature?: string }
  | { type: "redacted_thinking"; data: string }
  /** `chunks` splits the text into several deltas; `text` is then their concatenation. */
  | { type: "text"; text: string; chunks?: string[] }
  /** `rawJson` replaces the argument text, for arguments that are not valid JSON. */
  | { type: "tool_use"; id: string; name: string; input: unknown; rawJson?: string };

/**
 * Creates a stream of mixed blocks: thinking (thinking_delta chunks, then an optional signature_delta —
 * omitted to mimic a compatible server that sends no signature), redacted_thinking, text and tool_use.
 * Stop reason is `tool_use` when any tool_use block is present, otherwise `end_turn`.
 */
export async function* makeReasoningStream(
  blocks: ReasoningStreamBlock[],
): AsyncIterable<RawEvent> {
  let index = 0;
  let hasTool = false;

  for (const block of blocks) {
    if (block.type === "thinking") {
      yield {
        type: "content_block_start",
        index,
        content_block: { type: "thinking", thinking: "" },
      } as RawEvent;
      for (const chunk of block.chunks) {
        yield {
          type: "content_block_delta",
          index,
          delta: { type: "thinking_delta", thinking: chunk },
        } as RawEvent;
      }
      if (block.signature !== undefined) {
        yield {
          type: "content_block_delta",
          index,
          delta: { type: "signature_delta", signature: block.signature },
        } as RawEvent;
      }
    } else if (block.type === "redacted_thinking") {
      yield {
        type: "content_block_start",
        index,
        content_block: { type: "redacted_thinking", data: block.data },
      } as RawEvent;
    } else if (block.type === "text") {
      yield {
        type: "content_block_start",
        index,
        content_block: { type: "text", text: "" },
      } as RawEvent;
      for (const chunk of block.chunks ?? [block.text]) {
        yield {
          type: "content_block_delta",
          index,
          delta: { type: "text_delta", text: chunk },
        } as RawEvent;
      }
    } else {
      hasTool = true;
      yield {
        type: "content_block_start",
        index,
        content_block: { type: "tool_use", id: block.id, name: block.name, input: {} },
      } as RawEvent;
      yield {
        type: "content_block_delta",
        index,
        delta: { type: "input_json_delta", partial_json: block.rawJson ?? JSON.stringify(block.input) },
      } as RawEvent;
    }
    yield { type: "content_block_stop", index } as RawEvent;
    index++;
  }

  yield {
    type: "message_delta",
    delta: { stop_reason: hasTool ? "tool_use" : "end_turn", stop_sequence: null },
    usage: { output_tokens: 10 },
  } as RawEvent;
}

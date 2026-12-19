import type OpenAI from "openai";

type ChatCompletionChunk = OpenAI.Chat.ChatCompletionChunk;

/** Creates a fake async iterable stream of text chunks ending with stop */
export async function* makeTextStream(
  chunks: string[],
  usage?: { prompt_tokens: number; completion_tokens: number; prompt_tokens_details?: { cached_tokens?: number } },
): AsyncIterable<ChatCompletionChunk> {
  for (const chunk of chunks) {
    yield {
      id: "chatcmpl-test",
      object: "chat.completion.chunk",
      created: 0,
      model: "gpt-4o",
      choices: [{ index: 0, delta: { content: chunk }, finish_reason: null, logprobs: null }],
    } as ChatCompletionChunk;
  }

  yield {
    id: "chatcmpl-test",
    object: "chat.completion.chunk",
    created: 0,
    model: "gpt-4o",
    choices: [{ index: 0, delta: {}, finish_reason: "stop", logprobs: null }],
    usage: usage ?? null,
  } as ChatCompletionChunk;
}

/** Creates a stream with tool_calls */
export async function* makeToolCallStream(
  tools: Array<{ id: string; name: string; input: unknown }>,
  usage?: { prompt_tokens: number; completion_tokens: number; prompt_tokens_details?: { cached_tokens?: number } },
): AsyncIterable<ChatCompletionChunk> {
  // First chunk: id and name arrive
  yield {
    id: "chatcmpl-test",
    object: "chat.completion.chunk",
    created: 0,
    model: "gpt-4o",
    choices: [{
      index: 0,
      delta: {
        tool_calls: tools.map((t, i) => ({
          index: i,
          id: t.id,
          type: "function" as const,
          function: { name: t.name, arguments: "" },
        })),
      },
      finish_reason: null,
      logprobs: null,
    }],
  } as ChatCompletionChunk;

  // Second chunk: arguments arrive
  yield {
    id: "chatcmpl-test",
    object: "chat.completion.chunk",
    created: 0,
    model: "gpt-4o",
    choices: [{
      index: 0,
      delta: {
        tool_calls: tools.map((t, i) => ({
          index: i,
          function: { arguments: JSON.stringify(t.input) },
        })),
      },
      finish_reason: null,
      logprobs: null,
    }],
  } as ChatCompletionChunk;

  yield {
    id: "chatcmpl-test",
    object: "chat.completion.chunk",
    created: 0,
    model: "gpt-4o",
    choices: [{ index: 0, delta: {}, finish_reason: "tool_calls", logprobs: null }],
    usage: usage ?? null,
  } as ChatCompletionChunk;
}

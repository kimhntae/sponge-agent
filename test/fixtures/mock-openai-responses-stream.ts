import type OpenAI from "openai";

/**
 * Fake streams of the Responses API. Event shapes follow OpenAI's published examples (read 2026-12-19): the streaming
 * example of "Create a model response" and the `response.failed`, `response.incomplete` and `error` event examples in
 * https://github.com/openai/openai-openapi (openapi.yaml), and the reasoning items of a `store: false` response in
 * https://developers.openai.com/api/docs/guides/reasoning. Written as the SDK's own event type, so typecheck holds
 * them to the SDK; no real OpenAI response was recorded (no key).
 */
export type StreamEvent = OpenAI.Responses.ResponseStreamEvent;
export type OutputItem = OpenAI.Responses.ResponseOutputItem;
type Response = OpenAI.Responses.Response;
export type Usage = { input: number; output: number; cached?: number; reasoning?: number };

export const reasoning = (n: number): OpenAI.Responses.ResponseReasoningItem => ({
  id: `rs_${String(n)}`,
  type: "reasoning",
  summary: [],
  encrypted_content: `ENC-${String(n)}`,
});

export const message = (
  text: string,
  phase?: "commentary" | "final_answer",
  id = "msg_1",
): OpenAI.Responses.ResponseOutputMessage => ({
  id,
  type: "message",
  status: "completed",
  role: "assistant",
  content: [{ type: "output_text", text, annotations: [], logprobs: [] }],
  ...(phase ? { phase } : {}),
});

export const call = (callId: string, args: unknown = {}, name = "echo"): OpenAI.Responses.ResponseFunctionToolCall => ({
  id: callId.replace("call", "fc"),
  type: "function_call",
  status: "completed",
  call_id: callId,
  name,
  arguments: typeof args === "string" ? args : JSON.stringify(args),
});

export const usageOf = (u: Usage): OpenAI.Responses.ResponseUsage => ({
  input_tokens: u.input,
  input_tokens_details: { cached_tokens: u.cached ?? 0 },
  output_tokens: u.output,
  output_tokens_details: { reasoning_tokens: u.reasoning ?? 0 },
  total_tokens: u.input + u.output,
});

export function responseOf(overrides: Partial<Response> = {}): Response {
  return {
    id: "resp_1",
    object: "response",
    created_at: 1741290958,
    status: "completed",
    error: null,
    incomplete_details: null,
    instructions: null,
    metadata: {},
    model: "gpt-6-luna",
    output: [],
    output_text: "",
    parallel_tool_calls: true,
    temperature: 1,
    tool_choice: "auto",
    tools: [],
    top_p: 1,
    ...overrides,
  };
}

/** The events one output item arrives in: its start, its pieces, and the finished item. */
export function itemEvents(item: OutputItem, index: number, pieces?: string[]): StreamEvent[] {
  const at = { output_index: index, sequence_number: 0 };
  const done: StreamEvent = { type: "response.output_item.done", item, ...at };
  if (item.type === "message") {
    const whole = item.content.map((part) => (part.type === "output_text" ? part.text : "")).join("");
    const part = { ...at, item_id: item.id, content_index: 0, logprobs: [] };
    return [
      { type: "response.output_item.added", item: { ...item, status: "in_progress", content: [] }, ...at },
      ...(pieces ?? [whole]).map((delta): StreamEvent => ({ type: "response.output_text.delta", delta, ...part })),
      { type: "response.output_text.done", text: whole, ...part },
      done,
    ];
  }
  if (item.type === "function_call") {
    const part = { ...at, item_id: item.id ?? "" };
    return [
      { type: "response.output_item.added", item: { ...item, status: "in_progress", arguments: "" }, ...at },
      { type: "response.function_call_arguments.delta", delta: item.arguments, ...part },
      { type: "response.function_call_arguments.done", arguments: item.arguments, name: item.name, ...part },
      done,
    ];
  }
  return [{ type: "response.output_item.added", item, ...at }, done];
}

export const completed = (output: OutputItem[] = [], usage?: Usage): StreamEvent => ({
  type: "response.completed",
  sequence_number: 0,
  response: responseOf({ output, ...(usage ? { usage: usageOf(usage) } : {}) }),
});

export const incomplete = (details: Response["incomplete_details"], usage?: Usage): StreamEvent => ({
  type: "response.incomplete",
  sequence_number: 0,
  response: responseOf({ status: "incomplete", incomplete_details: details, ...(usage ? { usage: usageOf(usage) } : {}) }),
});

export const failed = (error: Response["error"]): StreamEvent => ({
  type: "response.failed",
  sequence_number: 0,
  response: responseOf({ status: "failed", error }),
});

export const errorEvent = (code: string | null, text: string): StreamEvent => ({
  type: "error",
  code,
  message: text,
  param: null,
  sequence_number: 0,
});

/** A whole turn: every item in order, then `response.completed`. */
export const turn = (output: OutputItem[], usage?: Usage): StreamEvent[] => [
  { type: "response.created", sequence_number: 0, response: responseOf({ status: "in_progress" }) },
  ...output.flatMap((item, index) => itemEvents(item, index)),
  completed(output, usage),
];

export async function* streamOf(events: readonly StreamEvent[]): AsyncIterable<StreamEvent> {
  for (const event of events) yield event;
}

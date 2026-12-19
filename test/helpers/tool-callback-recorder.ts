/**
 * Records what an executor reports through `onToolCall`/`onToolResult` — the only way tool calls leave an
 * attempt (T-1248 removed the returned `toolCalls` array). Spread `callbacks` into the `AttemptInput`.
 */
export type RecordedToolCall = { id: string; name: string; input: unknown; result: unknown; isError: boolean };

export function recordToolCallbacks() {
  const started = new Map<string, { name: string; input: unknown }>();
  const calls: RecordedToolCall[] = [];
  return {
    calls,
    callbacks: {
      onToolCall: (id: string, name: string, input: unknown) => {
        started.set(id, { name, input });
      },
      onToolResult: (id: string, result: unknown, isError: boolean) => {
        const call = started.get(id);
        calls.push({ id, name: call?.name ?? "", input: call?.input, result, isError });
      },
    },
  };
}

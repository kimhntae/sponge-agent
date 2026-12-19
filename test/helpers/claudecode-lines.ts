// `claude` 의 stream-json 줄 — 실패 줄의 모양은 2026-12-13 실측(claude 2.1.346, T-1982)이다.

/** What the CLI says when its connection was refused. */
export const CLI_REFUSED_TEXT = "API Error: Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED)";

/** A failed `result` line. `subtype` is "success" on a failure too. */
export const failedResultLine = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: true,
    api_error_status: null,
    result: CLI_REFUSED_TEXT,
    ...over,
  });

/** The `result` line of a run whose connection failed. */
export const connectionFailedLine = (): string => failedResultLine({ api_error: "connection_failed" });

export const successResultLine = (result: string): string =>
  JSON.stringify({ type: "result", subtype: "success", is_error: false, api_error_status: null, result, usage: { input_tokens: 1, output_tokens: 1 } });

/** The assistant line the CLI writes itself for a failed call; it stays in the stream when the CLI then recovers. */
export const syntheticErrorLine = (text: string = CLI_REFUSED_TEXT, message: Record<string, unknown> = {}): string =>
  JSON.stringify({
    type: "assistant",
    message: { model: "<synthetic>", content: [{ type: "text", text }], ...message },
    error: "server_error",
    is_api_error_message: true,
    api_error: "connection_failed",
  });

export const assistantTextLine = (text: string): string =>
  JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } });

export const toolUseLine = (id: string, name = "mcp__sponge__bash"): string =>
  JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input: {} }] } });

export const toolResultLine = (id: string, text: string): string =>
  JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text }] }] } });

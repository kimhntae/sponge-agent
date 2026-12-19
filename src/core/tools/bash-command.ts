/**
 * core/tools/bash-command.ts — The shell command a `bash` tool call carries. Pure function. No IO.
 *
 * One rule for every place that reads a call's command (the provider tool loop, the project write guard,
 * the cron dry run): only the internal tool name `bash` counts, and only a string `command`. Anything else
 * is "no command". MCP prefixes are stripped before this point (`core/mcp/tool-name.ts`).
 */

/** The `command` string of a `bash` call, or `undefined` for any other tool or input shape. */
export function bashCommandOf(toolName: string, input: unknown): string | undefined {
  if (toolName !== "bash") return undefined;
  if (typeof input === "object" && input !== null && "command" in input) {
    const command = input.command;
    return typeof command === "string" ? command : undefined;
  }
  return undefined;
}

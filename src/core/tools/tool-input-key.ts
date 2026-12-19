/**
 * core/tools/tool-input-key.ts — a comparison key for a tool call's input.
 *
 * On the claudecode path one tool call is seen twice: once in the CLI stream (its `tool_use`) and once at sponge's
 * MCP server, which runs it under its own call id. The two are matched by tool name and input, and the MCP server
 * and the CLI stream may serialize the same arguments with their object keys in a different order. Both consumers
 * that match — the cron pre-check's refusals (`app/cron/dry-run.ts`) and the runtime's tool lines
 * (`app/agent/runtime.ts`, T-1933) — use this one key, so they cannot disagree on what "the same input" is.
 *
 * Object keys are sorted at every depth; array order is kept (it is part of the value).
 */
export function stableKey(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v !== null && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  ) ?? "undefined";
}

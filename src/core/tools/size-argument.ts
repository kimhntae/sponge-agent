/**
 * core/tools/size-argument.ts — whether a tool lets the model choose how much it returns.
 *
 * A tool whose input has a size argument — `maxChars` (characters, `web_fetch` and the browser tools that return
 * page text) or
 * `limit` (lines or entries, `read_file`, `glob`, `grep`, `tool_output`) — already returns as much as the model asked for, or the tool's
 * own default. Cutting that result again at the shared limit for this turn's results (`TOOL_RESULT_REF_LIMIT`) undid
 * the model's choice: in real use most long `web_fetch` answers used text past that cut and the model fetched again
 * (T-1957). So the shorter limit is for tools without a size argument only.
 *
 * The input schema is where a tool states its arguments, so it is read here instead of keeping a second list of tool
 * names: a new tool, an MCP tool included, with one of these two arguments follows the rule without being listed.
 * Only top-level properties count — a nested `limit` is not the call's size.
 */
const SIZE_ARGUMENTS = ["maxChars", "limit"] as const;

export function hasSizeArgument(inputSchema: Record<string, unknown>): boolean {
  const properties = inputSchema["properties"];
  if (properties === null || typeof properties !== "object" || Array.isArray(properties)) return false;
  return SIZE_ARGUMENTS.some((name) => Object.hasOwn(properties, name));
}

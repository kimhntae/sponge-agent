/**
 * core/tools/tool-name-placeholder.ts — Fills tool-name placeholders in model-facing text. Pure.
 *
 * Model copy names another tool as `{{tool:<internal name>}}` instead of the bare name (T-1181). The model
 * on the MCP bridge can call sponge tools only as `mcp__sponge__<name>`; a model that copies a bare name from
 * a tool description or result gets "No such tool available" from the Claude Code CLI. Which name a model
 * calls a tool by is the provider's knowledge, so the sentence builders leave the placeholder alone and the
 * provider boundary fills it: the MCP server with `spongeMcpToolName`, the API providers with the bare name.
 *
 * The syntax differs from value placeholders (`{{name}}`, `core/text/template.ts`) on purpose: `fillTemplate`
 * at each build site passes it through untouched, so a sentence can carry both kinds.
 */
import type { AdvertisedToolDefinition, ToolDefinition } from "../../contracts/tools/registry.js";

/** How a provider's model calls a tool, given its internal name. */
export type ToolNaming = (internalName: string) => string;

/** The API providers' naming: tools are advertised and called by their internal names. */
export const bareToolName: ToolNaming = (name) => name;

const TOOL_PLACEHOLDER_RE = /\{\{tool:([a-z][a-z0-9_]*)\}\}/g;

export function renderToolNames(text: string, naming: ToolNaming): string {
  return text.replace(TOOL_PLACEHOLDER_RE, (_whole, name: string) => naming(name));
}

/**
 * Whether `filled` is `template` with every tool placeholder filled by some provider's naming — the bare name
 * or a `<prefix>__<name>` form. For code that holds the unfilled copy and meets the filled text without knowing
 * the provider (the CLI matching a notice's lines against the tool result it duplicates).
 */
export function matchesFilledToolNames(template: string, filled: string): boolean {
  if (!template.includes("{{tool:")) return template === filled;
  let pattern = "";
  let last = 0;
  for (const match of template.matchAll(TOOL_PLACEHOLDER_RE)) {
    pattern += escapeRegExp(template.slice(last, match.index)) + `(?:[A-Za-z0-9_]+__)?${match[1] ?? ""}`;
    last = match.index + match[0].length;
  }
  pattern += escapeRegExp(template.slice(last));
  return new RegExp(`^${pattern}$`).test(filled);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Fills placeholders in every string inside a JSON-like value (a tool result may be an object). Only values
 * change — keys, numbers, booleans and the shape stay as they were — and the input is never mutated. A value
 * with no placeholder anywhere is returned as the same reference.
 */
export function renderToolNamesDeep(value: unknown, naming: ToolNaming): unknown {
  if (typeof value === "string") return value.includes("{{tool:") ? renderToolNames(value, naming) : value;
  if (Array.isArray(value)) {
    const items = value.map((item) => renderToolNamesDeep(item, naming));
    return items.every((item, index) => item === value[index]) ? value : items;
  }
  if (isPlainRecord(value)) return renderRecord(value, naming);
  return value;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
}

/** Copies with spread first so own symbol keys (TypeBox's schema markers) survive a changed copy. */
function renderRecord(record: Record<string, unknown>, naming: ToolNaming): Record<string, unknown> {
  let out: Record<string, unknown> | undefined;
  for (const [key, item] of Object.entries(record)) {
    const rendered = renderToolNamesDeep(item, naming);
    if (rendered === item) continue;
    out ??= { ...record };
    out[key] = rendered;
  }
  return out ?? record;
}

/** A tool definition as a provider's model reads it: description and schema text filled, name unchanged. */
export function renderToolDefinition(tool: ToolDefinition, naming: ToolNaming): AdvertisedToolDefinition {
  return {
    name: tool.name,
    description: renderToolNames(tool.description, naming),
    inputSchema: renderRecord(tool.inputSchema, naming),
  };
}

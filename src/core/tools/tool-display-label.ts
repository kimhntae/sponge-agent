/**
 * core/tools/tool-display-label.ts
 *
 * Tool call **display label**: the tool name plus an argument summary, e.g. `web_search("Seoul weather")`.
 * Pure function, no IO. Channel-independent display policy, kept in core; Telegram is the first consumer.
 *
 * The **per-tool allowlist** (`DISPLAY_FIELDS`) decides what to show; tools outside it show only the name. It
 * keeps new tools from exposing arguments without review. This function does not judge who may see it; the
 * caller decides if the chat (owner DM) may show args.
 */
import path from "node:path";
import { isRecord } from "../../contracts/parse.js";
import { maskCredentials } from "../security/credential-patterns.js";

export const TOOL_LABEL_MAX_LENGTH = 40;

type DisplayContext = { workspaceRoot: string | undefined };
/** Maps args to the summary to display. `undefined` if nothing to show (name only). */
type Extractor = (args: Record<string, unknown>, ctx: DisplayContext) => string | undefined;

const str = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value : undefined;

/** Free text the user wrote (search terms, patterns) is wrapped in quotes to show its boundary. */
const quoted = (value: string | undefined): string | undefined => (value === undefined ? undefined : `"${value}"`);

/**
 * Path display: root-relative inside the project; otherwise the file name only (`…/<name>`) (spec D6).
 * Without a root, every absolute path counts as outside; when unsure, it falls back to showing less.
 */
function displayPath(raw: string, root: string | undefined): string {
  const outside = `…/${path.basename(raw)}`;
  if (root === undefined) {
    if (path.isAbsolute(raw)) return outside;
    const normalized = path.normalize(raw);
    return normalized === ".." || normalized.startsWith(`..${path.sep}`) ? outside : normalized;
  }
  const absolute = path.isAbsolute(raw) ? path.normalize(raw) : path.join(root, raw);
  const relative = path.relative(root, absolute);
  if (relative === "") return ".";
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return outside;
  return relative;
}

/** Shows only the URL host: tokens often ride in paths and queries. Unparseable URLs show nothing. */
function hostOf(raw: string): string | undefined {
  if (!URL.canParse(raw)) return undefined;
  return new URL(raw).host || undefined;
}

const pathField: Extractor = (args, ctx) => {
  const p = str(args["path"]);
  return p === undefined ? undefined : displayPath(p, ctx.workspaceRoot);
};

/**
 * What each tool shows, **the single source of the allowlist.** Unlisted tools show only their name.
 * `bash` shows only the program name (first word): secrets often ride in arguments or headers (D5-bash).
 */
const DISPLAY_FIELDS: Readonly<Record<string, Extractor>> = {
  web_search: (args) => quoted(str(args["query"])),
  web_fetch: (args) => {
    const url = str(args["url"]);
    return url === undefined ? undefined : hostOf(url);
  },
  read_file: pathField,
  write_file: pathField,
  edit_file: pathField,
  delete_file: pathField,
  move_file: (args, ctx) => {
    const from = str(args["from"]);
    const to = str(args["to"]);
    if (from === undefined || to === undefined) return undefined;
    return `${displayPath(from, ctx.workspaceRoot)} → ${displayPath(to, ctx.workspaceRoot)}`;
  },
  // Only a copy says where it goes; the id of a read tells the user nothing.
  received_file: (args, ctx) => {
    const to = str(args["copy_to"]);
    return to === undefined ? undefined : `→ ${displayPath(to, ctx.workspaceRoot)}`;
  },
  glob: (args) => quoted(str(args["pattern"])),
  grep: (args) => quoted(str(args["pattern"])),
  bash: (args) => {
    const command = str(args["command"]);
    if (command === undefined) return undefined;
    const words = command.trim().split(/\s+/);
    return words.length > 1 ? `${words[0]} …` : words[0];
  },
  skill_view: (args) => str(args["name"]),
  skill_status: (args) => str(args["name"]),
};

/**
 * Tool display label. Returns only the name if outside the allowlist, missing a field, or type-mismatched.
 * Newlines and repeated spaces collapse to one space, and **credentials are masked before** the
 * text is cut to the max length; masking after cutting would leave truncated key fragments unmatched.
 */
export function toolDisplayLabel(
  toolName: string,
  args: unknown,
  options: { workspaceRoot?: string | undefined; maxLength?: number } = {},
): string {
  const maxLength = options.maxLength ?? TOOL_LABEL_MAX_LENGTH;
  const extract = DISPLAY_FIELDS[toolName];
  const summary =
    extract && isRecord(args)
      ? extract(args, { workspaceRoot: options.workspaceRoot })
      : undefined;
  const raw = summary === undefined ? toolName : `${toolName}(${summary})`;
  const oneLine = raw.replace(/\s+/g, " ").trim();
  const { masked } = maskCredentials(oneLine);
  return masked.length > maxLength ? `${masked.slice(0, maxLength - 1)}…` : masked;
}

/**
 * core/sessions/tool-output-ref.ts — the reference to one tool line of a conversation (T-1152).
 *
 * The history sent to the model cuts long tool inputs and results (`app/agent/transcript-history.ts`). A cut
 * line carries a reference, and the `tool_output` tool resolves it against the same conversation's session
 * record, where the line is stored whole. Both sides use this module, so the reference format and "what the
 * full text of a line is" are written once: a renderer and a resolver that disagreed would leave references
 * that silently never resolve.
 *
 * Shape: `<first 8 chars of the runId>#<callNo>`, where `callNo` is the number written into the tool line when it
 * was recorded — its place among the run's tool calls (T-1225). Both sides read that one field. Counting the run's
 * lines at read time instead had the renderer (memory) and the resolver (files) count different things: a write
 * that failed, a backup deleted by rotation or a torn line shifted every later number, and the resolver quietly
 * returned another line.
 * A line recorded before `callNo` existed gets no reference: resolving it by counting would bring the second way
 * back, and an old count could equal a new line's number.
 * It is deliberately not written as a call (`tool_output("…")`): on claudecode the tool is named
 * `mcp__sponge__tool_output`, and a model that copies a written name gets "No such tool".
 *
 * Two different runs of one conversation whose ids start with the same 8 characters make a reference
 * ambiguous; it then resolves to nothing rather than to the wrong run's line.
 */
import type { TranscriptEntryShape } from "../../contracts/runtime.js";

type ToolEntry = Extract<TranscriptEntryShape, { role: "tool" }>;

const RUN_PREFIX_CHARS = 8;
const REF_PATTERN = /^([A-Za-z0-9_-]{1,8})#([1-9][0-9]{0,8})$/;

export type ToolOutputPart = "input" | "result";

export type ParsedToolOutputRef = { readonly runPrefix: string; readonly callNo: number };

/** The reference of a tool line, or `undefined` for a line recorded without a `callNo`. */
export function toolOutputRef(entry: Pick<ToolEntry, "runId" | "callNo">): string | undefined {
  if (entry.callNo === undefined) return undefined;
  return `${entry.runId.slice(0, RUN_PREFIX_CHARS)}#${entry.callNo}`;
}

/** The reference's parts, or `undefined` for anything that is not one (paths, calls, numbers below 1). */
export function parseToolOutputRef(ref: string): ParsedToolOutputRef | undefined {
  const match = REF_PATTERN.exec(ref.trim());
  if (!match) return undefined;
  return { runPrefix: match[1]!, callNo: Number(match[2]) };
}

/**
 * The line a reference points at: the tool line with that `callNo` of the one run whose id starts with the prefix.
 * A line without a `callNo` is never found — it was rendered without a reference.
 */
export function findToolEntry(entries: readonly TranscriptEntryShape[], ref: ParsedToolOutputRef): ToolEntry | undefined {
  let runId: string | undefined;
  let found: ToolEntry | undefined;
  for (const entry of entries) {
    if (entry.role !== "tool" || entry.runId.slice(0, RUN_PREFIX_CHARS) !== ref.runPrefix) continue;
    if (runId === undefined) runId = entry.runId;
    else if (entry.runId !== runId) return undefined; // ambiguous prefix
    if (found === undefined && entry.callNo === ref.callNo) found = entry;
  }
  return found;
}

/** The full text of one part of a tool line — what the history renders before cutting it. */
export function toolEntryText(entry: ToolEntry, part: ToolOutputPart): string {
  if (part === "input") return JSON.stringify(entry.input ?? null);
  const raw = entry.result;
  return typeof raw === "string" ? raw : JSON.stringify(raw ?? null);
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

/**
 * `limit` characters of `text` from `offset`, with both ends moved back so a surrogate pair is never split.
 * `end` is where the next piece starts; consecutive pieces join back into the text.
 */
export function sliceChars(text: string, offset: number, limit: number): { readonly text: string; readonly start: number; readonly end: number } {
  const clampEdge = (at: number): number => {
    if (at <= 0) return 0;
    if (at >= text.length) return text.length;
    return isHighSurrogate(text.charCodeAt(at - 1)) ? at - 1 : at;
  };
  const start = clampEdge(offset);
  let end = clampEdge(start + limit);
  // A limit of one landing inside a pair would never advance; take the whole pair instead.
  if (end === start && start < text.length) end = Math.min(text.length, start + 2);
  return { text: text.slice(start, end), start, end };
}

/**
 * contracts/sessions/tool-output.ts
 *
 * Input of the `tool_output` tool (T-1152): a reference written on a cut history line, which part of that
 * line to read, and which piece. There is no path and no conversation id — the conversation is the current
 * run's, fixed by the assembly code, so a reference can never reach another conversation's record (PM-10)
 * or open the sealed data folder by path (PM-06).
 *
 * One call returns at most `TOOL_OUTPUT_MAX_CHARS` characters. Claude Code cuts large MCP tool results, so a
 * larger piece would be cut again on claudecode; the API providers use the same cap so the tool behaves the
 * same everywhere.
 */
import { Type } from "@sinclair/typebox";
import { MODEL_COPY } from "../model-copy/catalog.js";
import { parserFor, type ParseResult } from "../parse.js";

export const TOOL_OUTPUT_TOOL_NAME = "tool_output";
export const TOOL_OUTPUT_MAX_CHARS = 10_000;

const fields = MODEL_COPY.fields.tool_output;

export const ToolOutputInputSchema = Type.Object(
  {
    ref: Type.String({ minLength: 1, maxLength: 64, description: fields.ref }),
    part: Type.Optional(Type.Union([Type.Literal("input"), Type.Literal("result")], { description: fields.part })),
    offset: Type.Optional(Type.Integer({ minimum: 0, description: fields.offset })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: TOOL_OUTPUT_MAX_CHARS, description: fields.limit })),
  },
  { additionalProperties: false },
);

export type ToolOutputInput = {
  readonly ref: string;
  readonly part: "input" | "result";
  readonly offset: number;
  readonly limit: number;
};

const parseRaw = parserFor(ToolOutputInputSchema);

/** The validated input with defaults filled: the result part, from the start, the largest piece. */
export function parseToolOutputInput(input: unknown): ParseResult<ToolOutputInput> {
  const parsed = parseRaw(input);
  if (!parsed.ok) return parsed;
  const { ref, part = "result", offset = 0, limit = TOOL_OUTPUT_MAX_CHARS } = parsed.value;
  return { ok: true, value: { ref, part, offset, limit } };
}

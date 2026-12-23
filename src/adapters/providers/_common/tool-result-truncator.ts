import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { TOOL_OUTPUT_TOOL_NAME } from "../../../contracts/sessions/tool-output.js";
import { cutToolResult, HEAD_RATIO, type ResultReader } from "../../../core/sessions/cut-tool-result.js";

const TOOL_RESULT_LIMITS: Readonly<Record<string, number>> = {
  bash: 100_000,
  web_fetch: 200_000,
  web_search: 200_000,
};

const DEFAULT_TOOL_RESULT_LIMIT = 200_000;

/** Room for the line that marks the gap in a cut result (its numbers, the reference and the tool's name). */
const GAP_LINE_ROOM = 1_000;

/**
 * The longest text `truncateToolResult` returns for any tool. The MCP server declares it to the claude CLI, which
 * otherwise measures the result again with a smaller limit of its own (T-2193, `adapters/mcp/server/index.ts`).
 */
export const TOOL_RESULT_TEXT_MAX_CHARS =
  Math.max(DEFAULT_TOOL_RESULT_LIMIT, ...Object.values(TOOL_RESULT_LIMITS)) + GAP_LINE_ROOM;

/**
 * How much of this run's tool result the model reads when the result's tool line has a `tool_output` reference
 * (T-1933). Measured on claudecode with a 12k-character file read: the cut kept every answer the same while each
 * later turn of the conversation carried about 4,000 tokens less; asking about the part past the cut cost one or two
 * `tool_output` reads.
 */
export const TOOL_RESULT_REF_LIMIT = 8_000;

/** The reference of the tool line a result was recorded as, and the attempt's naming for the gap's tool name. */
export type RecordedResultRef = ResultReader;

/**
 * The tool result as the model reads it in this run.
 *
 * With the reference of its recorded tool line, a result over its limit keeps its start (`HEAD_RATIO` of the limit)
 * and its end (the rest), the same split as the path without a reference, and the gap between them says how many
 * characters are missing, the full length, the reference and the offset the missing part starts at
 * (`cutToolResult`, T-1956) — so the model sees what a tool prints last (an exit code, stderr, a page's element
 * list) and can read exactly the missing part with `tool_output`. The tools do not know about the cut. `tool_output`'s
 * own result is never cut this way: its gap would point back at itself, and the tool already returns its text in
 * pieces.
 *
 * Without a reference (nothing was recorded, so `tool_output` could not find the rest) the result is cut only at the
 * per-tool limit, keeping its start and end.
 *
 * `sizedByArgument` says the tool has a size argument (`hasSizeArgument`, T-1957): it already returned what the
 * model asked for, so its result is not held to `TOOL_RESULT_REF_LIMIT` — only the per-tool limit, cut the same way
 * (start, gap with the reference, end), stays as the last guard.
 */
export function truncateToolResult(
  content: string,
  toolName: string,
  logger?: StructuredLogger,
  recorded?: RecordedResultRef,
  sizedByArgument = false,
): string {
  const toolLimit = TOOL_RESULT_LIMITS[toolName] ?? DEFAULT_TOOL_RESULT_LIMIT;
  if (recorded !== undefined && toolName !== TOOL_OUTPUT_TOOL_NAME) {
    const refLimit = sizedByArgument ? toolLimit : TOOL_RESULT_REF_LIMIT;
    if (content.length <= refLimit) return content;
    const truncated = cutToolResult(content, refLimit, recorded);
    logger?.info("tool_result_truncated", {
      toolName,
      originalSize: content.length,
      truncatedSize: truncated.length,
      limit: refLimit,
      ref: recorded.ref,
    });
    return truncated;
  }

  const limit = toolLimit;
  if (content.length <= limit) return content;

  const headChars = Math.floor(limit * HEAD_RATIO);
  const tailChars = limit - headChars;
  const omitted = content.length - headChars - tailChars;
  const truncated = `${content.slice(0, headChars)}\n… [${omitted} chars omitted] …\n${content.slice(content.length - tailChars)}`;

  logger?.warn("tool_result_truncated", {
    toolName,
    originalSize: content.length,
    truncatedSize: truncated.length,
    limit,
  });

  return truncated;
}

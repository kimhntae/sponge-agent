/**
 * core/sessions/cut-tool-result.ts — the shape a long tool result is cut to before a model reads it.
 *
 * Both places that cut a result use it: a result of this run (`adapters/providers/_common/tool-result-truncator.ts`,
 * T-1956) and a tool line of an earlier turn (`app/agent/transcript-history.ts`, T-1970). They differ only in how many
 * characters they keep. Written twice, one of them kept the start alone, so an exit code or stderr the model had seen
 * in one turn was gone from the record in the next.
 */
import { MODEL_COPY } from "../../contracts/model-copy/catalog.js";
import { fillTemplate } from "../text/template.js";
import { renderToolNames, type ToolNaming } from "../tools/tool-name-placeholder.js";
import { sliceChars } from "./tool-output-ref.js";

/** The share of the kept characters taken from the start; the end gets the rest. */
export const HEAD_RATIO = 0.6;

/** How the model can read the missing part: the tool line's reference and the attempt's name for `tool_output`. */
export type ResultReader = { readonly ref: string; readonly naming: ToolNaming };

/**
 * `text` whole when it fits in `limit`, otherwise its start and its end with a gap between them. The gap says how many
 * characters are missing and the full length, and with a `reader` also the reference and the offset the missing part
 * starts at, so `tool_output` can read exactly that part. The kept characters never pass `limit`, and neither edge
 * splits a surrogate pair.
 */
export function cutToolResult(text: string, limit: number, reader: ResultReader | undefined): string {
  if (text.length <= limit) return text;
  const head = sliceChars(text, 0, Math.floor(limit * HEAD_RATIO));
  const tailStart = text.length - (limit - head.end);
  // `sliceChars` moves an edge inside a surrogate pair back; for the end part that would keep one character over the
  // limit, so start after the pair instead.
  const tailAt = sliceChars(text, tailStart, text.length);
  const tail = tailAt.start < tailStart ? sliceChars(text, tailStart + 1, text.length) : tailAt;
  const copy = MODEL_COPY.messages.toolHistory;
  const missing = { omitted: tail.start - head.end, total: text.length };
  const gap =
    reader === undefined
      ? fillTemplate(copy.gapNoRef, missing)
      : renderToolNames(fillTemplate(copy.gap, { ...missing, ref: reader.ref, offset: head.end }), reader.naming);
  return `${head.text}\n${gap}\n${tail.text}`;
}

/**
 * Cuts one line of terminal text to a number of display cells, ending it with an ellipsis. For the places that show
 * output of unknown length on exactly one row (a tool block's input and result tail, a running shell command's tail).
 * Widths are counted by `string-width`, so tabs and cursor-moving control sequences are not accounted for.
 */
import stringWidth from "string-width";

const ELLIPSIS = "…";

/** Callers never shrink the visible text below this, however narrow the terminal reports itself. */
export const MIN_VISIBLE_WIDTH = 10;

export function truncateToWidth(text: string, width: number): string {
  if (stringWidth(text) <= width) return text;
  let out = "";
  for (const char of text) {
    if (stringWidth(out + char) + stringWidth(ELLIPSIS) > width) break;
    out += char;
  }
  return out + ELLIPSIS;
}

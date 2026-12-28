/**
 * Reads what an Ink app in debug mode shows now (T-2265).
 *
 * In debug mode Ink writes the whole screen in one write per frame, so the last write is the screen — except that Ink
 * also writes terminal mode codes on their own (bracketed paste on/off when a picker opens, the cursor). Those draw
 * nothing: taking one for the screen makes it read as empty. Colours are kept; a caller that wants plain text strips them.
 * For what stays on a real terminal after many writes, use `TerminalScreen`.
 */
import type { Readable } from "node:stream";

// eslint-disable-next-line no-control-regex
const MODE_CODES_ONLY = /^(?:\u001B\[\?[0-9;]*[hl])+$/;

/** Starts listening to `stdout` and returns a reader of its last screen, exactly as written; "" before the first one. */
export function lastScreen(stdout: Readable): () => string {
  let last = "";
  stdout.on("data", (chunk: Buffer | string) => {
    const text = chunk.toString();
    if (!MODE_CODES_ONLY.test(text)) last = text;
  });
  return () => last;
}

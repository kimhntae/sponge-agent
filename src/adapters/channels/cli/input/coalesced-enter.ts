/**
 * Splits a stdin chunk that holds both typed characters and an Enter.
 *
 * Ink does not split a `\r` inside a chunk read at once into a key, because the `\r` may be part
 * of pasted text. So `/exit\r` arriving as one chunk never fires `key.return`, and the `\r` comes
 * through as a typed character. This is the path for tmux `send-keys "/exit" Enter` and for a
 * one-line paste that ends with a newline. Input handlers that buffer typed characters run this
 * function first.
 *
 * The Enter may also arrive as `\n`: keys typed before the screen appears are buffered by the
 * terminal while it is still in cooked mode, which turns Enter into `\n`, and the whole line
 * comes through as one chunk once Ink switches to raw mode (`/help\n`). Without this, the `\n`
 * stays in the input and the next Enter sends `/help\n` as an unknown command, i.e. a message.
 *
 * The only thing split off as Enter is **the single `\r` or `\n` at the very end of the chunk, and only
 * when no newline precedes it**. A chunk with a newline in the middle is a multi-line paste, so it is
 * left alone. This holds only for a whole paste: a long one arrives in chunks, and a chunk whose only newline is
 * its last character looks like text plus Enter. `MultilineInput` therefore takes pastes through Ink's `usePaste`,
 * which collects the chunks first. A lone `\r` is already passed as `key.return`
 * by Ink, so a one-character chunk is not a target here.
 */
export type SplitInput = { text: string; enter: boolean };

export function splitTrailingEnter(input: string): SplitInput {
  if (input.length < 2 || !(input.endsWith("\r") || input.endsWith("\n"))) return { text: input, enter: false };
  const text = input.slice(0, -1);
  if (text.includes("\r") || text.includes("\n")) return { text: input, enter: false };
  return { text, enter: true };
}

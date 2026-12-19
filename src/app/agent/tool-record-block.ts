/**
 * app/agent/tool-record-block.ts — the shape of the tool record in the history sent to a model (T-2022, T-2020).
 *
 * A past run's tool lines go out as one block at the end of the user message that run answered. The block is written
 * by sponge, sits in the user's seat and carries text from outside (web pages, files, command output, names and
 * arguments of MCP tools). So its shape is built here and nowhere else, and it keeps these promises:
 * - only sponge writes the block's tag. Text from outside, and the user's own text in the history, loses the bracket
 *   of anything that reads as that tag, so it can neither close the block nor open another one;
 * - a line that starts at the margin is sponge's. Every line break in text from outside is followed by `| `, so it
 *   cannot pass for a user message, a system notice or another call;
 * - the opening of a call inside such text loses its bracket too, so a call cannot be faked in the middle of a line.
 * Nothing else in the text changes, and the stored line is never touched: `tool_output` reads it as it was recorded.
 *
 * This keeps the block's borders. It does not make a model ignore what the text says; the note in front of the lines
 * says it is data, and the tool-result funnel has scanned it before it was recorded.
 */
import { MODEL_COPY } from "../../contracts/model-copy/catalog.js";

const TAG = "tool_record";
const CALL_OPEN = "[tool use: ";

/** Line breaks as any reader may see them, not only `\n`. */
const LINE_BREAK = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/g;

/** Characters that read as `<`, and its HTML entities. */
const TAG_OPENERS = /[<＜﹤‹〈〈⟨《⟪«˂ᐸ❮❰⧼]|&lt;|&#0*60;|&#x0*3c;/giu;
/** Characters that read as `[`. */
const CALL_OPENERS = /[[［【〔⟦]/gu;

/** Letters and digits drawn like the ones in the two marks and left apart by Unicode normalization. */
const LOOKALIKES: Readonly<Record<string, string>> = {
  "0": "o", "о": "o", "ο": "o", "օ": "o", "ᴏ": "o",
  "1": "l", "|": "l", i: "l", "ӏ": "l", "і": "l", "ι": "l", "ʟ": "l",
  "т": "t", "τ": "t", "ᴛ": "t",
  "с": "c", "ϲ": "c", "ᴄ": "c",
  "е": "e", "ᴇ": "e",
  "г": "r", "ʀ": "r",
  "ԁ": "d", "ᴅ": "d",
  "υ": "u", "ᴜ": "u",
  "ѕ": "s", "ꜱ": "s",
};

const isLetterOrDigit = /[\p{L}\p{N}|]/u;

/**
 * Whether the text from `at` reads as `word` (lower-case letters), followed by `after` when given. Case, width,
 * accents, invisible characters, spaces and punctuation between the letters do not count. Another opening bracket
 * ends the reading: what follows it is looked at from there.
 */
function readsAs(text: string, at: number, word: string, openers: RegExp, after?: string): boolean {
  let matched = 0;
  for (let i = at; i < text.length; ) {
    const char = String.fromCodePoint(text.codePointAt(i)!);
    i += char.length;
    if (char.search(openers) === 0) return false;
    for (const raw of char.normalize("NFKD").toLowerCase()) {
      if (matched === word.length) {
        if (raw === after) return true;
        if (isLetterOrDigit.test(raw)) return false;
        continue;
      }
      if (!isLetterOrDigit.test(raw)) continue;
      if (raw !== word[matched] && LOOKALIKES[raw] !== word[matched]) return false;
      matched += 1;
      if (matched === word.length && after === undefined) return true;
    }
  }
  return false;
}

/**
 * The text with the opening bracket of everything that reads as the record's tag turned into `(`. For text that keeps
 * its own lines, such as the user's messages: what is left tagged in a message is sponge's block.
 */
export function withoutRecordTags(text: string): string {
  return text.replace(TAG_OPENERS, (open: string, at: number) =>
    readsAs(text, at + open.length, "toolrecord", TAG_OPENERS) ? "(" : open,
  );
}

/** Text from outside as it may stand inside a record line. */
function insideRecordLine(text: string): string {
  const untagged = withoutRecordTags(text);
  return untagged
    .replace(CALL_OPENERS, (open: string, at: number) =>
      readsAs(untagged, at + open.length, "tooluse", CALL_OPENERS, ":") ? "(" : open,
    )
    .replace(LINE_BREAK, (lineBreak) => `${lineBreak}| `);
}

/** One call of the record: the tool's name, its input and what came of it (`result: …`, or why there is none). */
export function toolRecordLine(name: string, input: string, outcome: string): string {
  return `${CALL_OPEN}${insideRecordLine(name)}(${insideRecordLine(input)}) → ${insideRecordLine(outcome)}]`;
}

/** The block holding a run's calls, each from `toolRecordLine`. */
export function toolRecordBlock(lines: readonly string[]): string {
  return `<${TAG}>\n${MODEL_COPY.messages.toolRecord.note}\n\n${lines.join("\n")}\n</${TAG}>`;
}

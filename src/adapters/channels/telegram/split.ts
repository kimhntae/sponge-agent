/**
 * adapters/channels/telegram/split.ts
 *
 * Pure split function for the Telegram message length limit (4096 chars). It prefers newline
 * boundaries and hard-cuts any single line over the limit. No IO, so it is testable.
 *
 * `splitSegmentsForTelegram` cuts a message of several formats at the same places, so there is one splitting rule.
 */
import type { TextSegment } from "../../../contracts/channels/text-format.js";

/** Telegram sendMessage text limit. */
export const TELEGRAM_MAX_MESSAGE_LENGTH = 4096;

/**
 * Splits text into pieces at or below the Telegram limit. Returns an empty array for an empty string.
 * Prefers newline boundaries, but hard-cuts a line without newlines that exceeds maxLength.
 */
export function splitForTelegram(
  text: string,
  maxLength: number = TELEGRAM_MAX_MESSAGE_LENGTH,
): string[] {
  if (text.length === 0) return [];
  if (text.length <= maxLength) return [text];

  const parts: string[] = [];
  let current = "";

  for (const line of text.split("\n")) {
    // A single line that exceeds the limit: flush the current buffer, then hard-cut the line.
    if (line.length > maxLength) {
      if (current.length > 0) {
        parts.push(current);
        current = "";
      }
      for (let i = 0; i < line.length; i += maxLength) {
        parts.push(line.slice(i, i + maxLength));
      }
      continue;
    }

    const candidate = current.length === 0 ? line : `${current}\n${line}`;
    if (candidate.length > maxLength) {
      parts.push(current);
      current = line;
    } else {
      current = candidate;
    }
  }

  if (current.length > 0) parts.push(current);
  return parts;
}

/** One message of a split text: its stretches by format, and what is still to send after it. */
export type SegmentedPart = { readonly pieces: readonly TextSegment[]; readonly rest: readonly TextSegment[] };

/**
 * `splitForTelegram` over the joined text, each message keeping the format of every stretch. `rest` is always the tail
 * of `segments`: its last `rest.length` ones, the first of them possibly cut at the front — so a caller can tell which
 * of its segments went out. That holds only for segments that are not empty; pass none that are.
 */
export function splitSegmentsForTelegram(segments: readonly TextSegment[]): SegmentedPart[] {
  const whole = segments.map((segment) => segment.text).join("");
  let at = 0;
  return splitForTelegram(whole).map((part) => {
    // Only line breaks between messages are dropped, and no message after the first starts with one.
    const start = whole.indexOf(part, at);
    at = start + part.length;
    let next = at;
    while (whole[next] === "\n") next += 1;
    return { pieces: sliceSegments(segments, start, at), rest: sliceSegments(segments, next, whole.length) };
  });
}

/** The segments of `[from, to)` of the joined text, cut at both ends; a segment outside it is left out. */
function sliceSegments(segments: readonly TextSegment[], from: number, to: number): TextSegment[] {
  const out: TextSegment[] = [];
  let offset = 0;
  for (const { text, format } of segments) {
    const end = offset + text.length;
    if (offset < to && end > from) out.push({ text: text.slice(Math.max(0, from - offset), to - offset), format });
    offset = end;
  }
  return out;
}

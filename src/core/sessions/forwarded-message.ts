/**
 * core/sessions/forwarded-message.ts — how a forwarded message is written for the model (T-2256).
 *
 * A message the owner passes on arrives as a user turn, so without a word about it the model takes someone else's
 * request for the owner's and carries it out (measured 2026-12-25: cc-haiku 10 of 10, none of 10 with the mark).
 *
 * - **The mark is part of the turn's text**, so the record keeps it and later turns, other channels and the compaction
 *   read the message the same way. Nothing else is stored.
 * - **Every line of the message starts with `> `.** Where the forwarded part ends must not depend on words, because the
 *   message can write the same words: with only a notice in front, a line imitating the end of the forwarded part made
 *   cc-haiku carry out what followed (20 of 20, whatever the notice said about it), and none of 10 with the prefix.
 * - **Every character a reader may take for a new line gets the prefix after it**, not only `\n`; one left out would
 *   start a line with no prefix.
 * - **The mark also decides a permission** (T-2269): `core/security/web-address-origins.ts` does not count an address in a
 *   forwarded message as one the user gave. It is not the only sign there: a line also has to be known as typed
 *   (T-2289). Rewording the notice still means recognizing the old one in `isForwarded`, as `conversation-list.ts`
 *   shows such a message without its mark.
 */
import { MODEL_COPY } from "../../contracts/model-copy/catalog.js";

const PREFIX = "> ";
const NOTICE = `${MODEL_COPY.messages.forwardedMessage.notice}\n`;
const HEAD = NOTICE + PREFIX;
/** CRLF is one break. */
const LINE_BREAK = "\r\n|[\n\r\v\f\x1c-\x1e\u0085\u2028\u2029]";
const BREAKS = new RegExp(LINE_BREAK, "g");
const PREFIXED_BREAKS = new RegExp(`(${LINE_BREAK})${PREFIX}`, "g");

/** `text` as the model gets it when the user forwarded it. */
export function markForwarded(text: string): string {
  return HEAD + text.replace(BREAKS, (lineBreak) => lineBreak + PREFIX);
}

/**
 * Whether a turn's text is a forwarded message. Only the head is read, not the exact shape `withoutForwardedMark`
 * needs: if anything after it was altered, the text still counts as someone else's.
 */
export function isForwarded(text: string): boolean {
  return text.startsWith(HEAD);
}

/** The message `markForwarded` made `text` from, for a place that shows the message itself. Any other text is unchanged. */
export function withoutForwardedMark(text: string): string {
  if (!isForwarded(text)) return text;
  const message = text.slice(HEAD.length).replace(PREFIXED_BREAKS, "$1");
  return markForwarded(message) === text ? message : text;
}

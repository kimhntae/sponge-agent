/**
 * core/setup/owner-claim.ts
 *
 * Who the setup wizard may offer as the Telegram owner. Pure functions.
 *
 * Being the owner means having commands run on this computer, and what already ran cannot be undone. So a message
 * makes its sender a candidate only when it carries the one-time code shown on the setup screen, typed by a person
 * in a 1:1 chat; the user then confirms that person before anything is saved. The code replaces any look at the
 * clock: messages that were waiting before setup cannot contain it.
 *
 * Names are chosen by the sender, so they are cleaned before they reach the terminal.
 */
import stringWidth from "string-width";
import { USERNAME_PATTERN, type ClaimMessage } from "../../contracts/channels/owner-claim.js";

/** 32 characters, so five bits pick one evenly. `I`, `O`, `0` and `1` are left out because they look alike. */
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/** Random bytes one code takes: 40 bits, exactly eight characters. */
export const CLAIM_CODE_BYTES = 5;

/** Turns `CLAIM_CODE_BYTES` random bytes into a code. Throws on any other length rather than make a weaker code. */
export function claimCodeFrom(bytes: Uint8Array): string {
  if (bytes.length !== CLAIM_CODE_BYTES) throw new RangeError(`a claim code takes ${CLAIM_CODE_BYTES} bytes`);
  let code = "";
  let pending = 0;
  let bits = 0;
  for (const byte of bytes) {
    pending = (pending << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      code += CODE_ALPHABET.charAt((pending >> bits) & 31);
    }
    pending &= (1 << bits) - 1;
  }
  return code;
}

/** The code as the screen shows it, in two groups of four. */
export function formatClaimCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

export function claimLink(botUsername: string, code: string): string {
  return `https://t.me/${botUsername}?start=${code}`;
}

/**
 * Whether the whole text is the code, alone or after `/start ` (what the link sends). Case, spaces and hyphens are
 * ignored. ASCII is required first: upper-casing turns some other letters into the ones the codes use.
 */
function isClaimCode(text: string, code: string): boolean {
  // eslint-disable-next-line no-control-regex
  if (!/^[\x00-\x7F]*$/.test(text)) return false;
  return text.replace(/^\s*\/start\s+/i, "").replace(/[\s-]/g, "").toUpperCase() === code;
}

export interface OwnerCandidate {
  readonly id: number;
  /** Present only when it can be shown (`shownUsername`). */
  readonly username?: string;
  readonly name: DisplayName;
}

/** The person to offer as the owner, or `undefined` when any condition is not met. */
export function candidateFrom(message: ClaimMessage, code: string): OwnerCandidate | undefined {
  const { chat, from } = message;
  if (chat.type !== "private" || chat.id !== from.id || from.isBot) return undefined;
  if (message.markers.length > 0 || !isClaimCode(message.text, code)) return undefined;
  const username = shownUsername(from.username);
  return {
    id: from.id,
    ...(username !== undefined ? { username } : {}),
    name: displayName(from.firstName, from.lastName),
  };
}

/** The username if it has only the characters Telegram allows. */
export function shownUsername(username: string | undefined): string | undefined {
  return username !== undefined && new RegExp(USERNAME_PATTERN).test(username) ? username : undefined;
}

const MAX_NAME_COLUMNS = 40;
const MAX_MARKS_PER_CHARACTER = 2;
const REPLACEMENT = "�";
const ELLIPSIS = "…";
/** Picks the emoji form of the character before it. Common in ordinary names, so it is dropped silently. */
const EMOJI_VARIATION = "\uFE0F";
/** Control, line-breaking, formatting (bidirectional ones included), unpaired surrogate and invisible characters. */
const HIDDEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/u;
const COMBINING_MARK = /\p{M}/u;

export interface DisplayName {
  readonly text: string;
  /** Characters were replaced or cut, so the screen must say the name is not exactly what was sent. */
  readonly changed: boolean;
}

/**
 * The name as it may be shown: one line, nothing hidden, at most `MAX_NAME_COLUMNS` terminal columns. Columns are
 * added up per character, not per cluster, because a long cluster can be counted as two columns and drawn wider.
 */
export function displayName(firstName: string, lastName: string | undefined): DisplayName {
  let changed = false;
  let marks = 0;
  const shown: string[] = [];
  for (const char of lastName ? `${firstName} ${lastName}` : firstName) {
    if (char === EMOJI_VARIATION) continue;
    if (HIDDEN.test(char)) {
      shown.push(REPLACEMENT);
      changed = true;
      marks = 0;
      continue;
    }
    marks = COMBINING_MARK.test(char) ? marks + 1 : 0;
    if (marks > MAX_MARKS_PER_CHARACTER) changed = true;
    else shown.push(char);
  }

  const columns = (chars: readonly string[]) => chars.reduce((sum, char) => sum + stringWidth(char), 0);
  if (columns(shown) <= MAX_NAME_COLUMNS) return { text: shown.join(""), changed };
  while (columns(shown) + stringWidth(ELLIPSIS) > MAX_NAME_COLUMNS) shown.pop();
  return { text: shown.join("") + ELLIPSIS, changed: true };
}

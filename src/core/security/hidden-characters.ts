/**
 * core/security/hidden-characters.ts
 *
 * The characters a page or the model can put into text that the user does not see, and which of them belong there (an
 * emoji's joiner, a script that needs joiners). One list for two readers (T-2039): an approval window shows or drops
 * them (`approval-display.ts`), and the press judgment must not be fooled by them (`readable-label.ts`). With a list
 * each, a character would vanish from the window while still splitting the word the judgment looks for.
 *
 * Pure.
 */

/** Characters that break a line, draw nothing, or change the order text is read in. */
const HIDDEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/u;
/** The hidden characters that break a line or are controls: a blank stands for them, not nothing. */
export const LINE_BREAKING = /[\p{Cc}\p{Zl}\p{Zp}]/u;
/** Scripts that need no joiner between letters: one there is only something unseen. */
const UNJOINED = /[\p{ASCII}\p{Script=Latin}\p{Script=Hangul}\p{Script=Han}]/u;
const JOINABLE = /[\p{L}\p{M}]/u;
const PICTURE = /\p{Extended_Pictographic}/u;
/** What an emoji may end with before a joiner: the picture itself, a skin tone, or the emoji-form selector. */
const PICTURE_END = /[\p{Extended_Pictographic}\p{Emoji_Modifier}\ufe0f]/u;
const BLACK_FLAG = "\u{1F3F4}";

function joinsScript(before: string, after: string): boolean {
  return JOINABLE.test(before) && JOINABLE.test(after) && !UNJOINED.test(before) && !UNJOINED.test(after);
}

/** Whether the hidden character at `i` is part of what an ordinary name looks like. `kept`: the character before it, as kept. */
function belongs(characters: readonly string[], i: number, kept: string): boolean {
  const code = characters[i]!.codePointAt(0)!;
  const after = characters[i + 1] ?? "";
  if (code === 0x200c || code === 0x200d) {
    if (code === 0x200d && PICTURE_END.test(kept) && PICTURE.test(after)) return true;
    return joinsScript(kept, after);
  }
  // Variation selectors follow something visible.
  if (code >= 0xfe00 && code <= 0xfe0f) return kept !== "" && !/\s/u.test(kept) && !HIDDEN.test(kept);
  // Tag characters spell the region of a subdivision flag.
  if (code >= 0xe0020 && code <= 0xe007f) return kept === BLACK_FLAG || /^[\u{E0020}-\u{E007E}]$/u.test(kept);
  return false;
}

/** `text` with each hidden character that does not belong replaced by `replace`, a run of the same one at once. */
export function reveal(text: string, replace: (character: string, count: number) => string): string {
  const characters = Array.from(text);
  let out = "";
  let kept = "";
  for (let i = 0; i < characters.length; i++) {
    const character = characters[i]!;
    if (!HIDDEN.test(character) || belongs(characters, i, kept)) {
      out += character;
      kept = character;
      continue;
    }
    let count = 1;
    while (characters[i + 1] === character) {
      i++;
      count++;
    }
    out += replace(character, count);
    kept = "";
  }
  return out;
}

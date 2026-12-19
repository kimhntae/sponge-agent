/**
 * core/security/readable-label.ts
 *
 * Reads the text of a web element the way a person sees it, to find the words of `DANGER_WORDS` in it (spec PM-29,
 * T-2039). A page chooses its own characters: `pay` can be written with a character nobody sees in the middle, in
 * full-width or Cyrillic letters, or as Korean letters that never join into syllables. All of that is undone here, in
 * one place, before the words are compared.
 *
 * | Written | Read as |
 * |---|---|
 * | characters that draw nothing between letters | nothing; also `obscured` |
 * | full-width, circled, squared, mathematical letters; accents and marks | the plain letter |
 * | look-alike letters of Cyrillic, Greek and phonetic Latin, `0` and `1` | the Latin letter |
 * | a Korean word whose letters stand apart | its letters in order |
 * | an English word with blanks between its letters | the word |
 *
 * **It only adds to the plain comparison** (Korean words anywhere once blanks are removed, English words whole): text
 * the plain comparison catches is caught whatever the rest makes of it.
 *
 * `obscured` is for text that is suspicious although no word was found, so the press is asked about (user decision,
 * 2026-12-14). What ordinary labels hold never counts: emoji sequences, a Han variant selector, blanks of scripts that
 * mark word ends with an unseen character, Korean or Japanese next to Latin, and a pair of letters such as a unit.
 *
 * Not read: letters swapped for other signs (`p@y`), punctuation between letters, and words outside the list.
 *
 * Pure.
 */
import { DANGER_WORDS } from "../../contracts/security/browser-danger-words.js";
import { LINE_BREAKING, reveal } from "./hidden-characters.js";

export type LabelReading = {
  /** The words of the list it holds, however they are written; the same word always comes back as the same string. */
  readonly dangerWords: ReadonlySet<string>;
  /** Written in a way ordinary labels are not. */
  readonly obscured: boolean;
  /** Whether a person sees any letter or digit. */
  readonly hasText: boolean;
};

/** The plain comparison, kept as it was before T-2039. */
const EN_PLAIN = new RegExp(`\\b(?:${DANGER_WORDS.en.join("|")})\\b`, "gi");

/** Stands for a dropped character while its neighbours are looked at; `reveal` lets no NUL of the text itself through. */
const GAP = "\u0000";
const JOINERS = new RegExp(`[${GAP}\\u200c\\u200d]`, "g");
/** A Han character with the selector of its variant: ordinary Japanese names. */
const HAN_VARIANT = /(\p{Script=Han})[︀-️\u{E0100}-\u{E01EF}]/gu;
/** Scripts that have no use for an unseen character between two letters. */
const SEEN_ONLY = "\\p{Script=Latin}\\p{Script=Cyrillic}\\p{Script=Greek}\\p{Script=Hangul}\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{N}";
const GAP_IN_WORD = new RegExp(`[${SEEN_ONLY}]\\p{M}*${GAP}+[\\p{L}\\p{N}]|[\\p{L}\\p{N}]\\p{M}*${GAP}+[${SEEN_ONLY}]`, "u");
/** Force the order letters are drawn in, whatever they are. */
const ORDER_FORCED = /[‭‮]/;

/** Alphabets whose letters look like each other's; a word of ordinary text stays within one. */
const ALPHABETS = [/\p{Script=Latin}/u, /\p{Script=Cyrillic}/u, /\p{Script=Greek}/u, /\p{Script=Armenian}/u];
const ALPHABET_RUN = /(?:[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Armenian}]\p{M}*){3,}/gu;
/** Scripts full of Latin look-alikes that no label in use is written in. */
const LOOKALIKE_SCRIPT = /[\p{Script=Cherokee}\p{Script=Lisu}\p{Script=Coptic}]/u;

/** Look-alike letters after NFKD, as they are drawn — capitals apart, since some look like another letter than the small one. */
const LOOKALIKES: ReadonlyMap<string, string> = new Map(
  [
    // Cyrillic
    ["АВЕКМНОРСТУХІЈЅԀԚԜҮӀҺ", "abekmhopctyxijsdqwylh"],
    ["авекмнорстухіјѕԁԛԝүӏһгпиѵьґ", "abekmhopctyxijsdqwylhrnuvbr"],
    // Greek
    ["ΑΒΕΖΗΙΚΜΝΟΡΤΥΧϹ", "abezhikmnoptyxc"],
    ["αβεηικμνορστυχγωϲ", "abenikuvopotuxywc"],
    // Latin letters that do not come apart into a plain letter and a mark
    ["ıɩɑɡøđłðħŧɛʀɴʏʙʟɪʜɢ", "iiagodldhternyblihg"],
    ["ᴀᴄᴅᴇᴊᴋᴍᴏᴘꜱᴛᴜᴠᴡᴢꜰ", "acdejkmopstuvwzf"],
  ].flatMap(([from, to]) => Array.from(from!, (letter, i): [string, string] => [letter, to![i]!])),
);

/** Runs of 26 letters in circles and squares, and the letters flags are made of, that NFKD leaves alone or puts in brackets. */
const LETTER_RUNS = [0x249c, 0x1f110, 0x1f130, 0x1f150, 0x1f170, 0x1f1e6] as const;

function latinOf(letter: string): string {
  const code = letter.codePointAt(0)!;
  const run = LETTER_RUNS.find((first) => code >= first && code < first + 26);
  return run === undefined ? letter : String.fromCharCode(0x61 + code - run);
}

/** Letters that look alike written one way, in the text and in the words alike: `i`, `1` and `l`; `0` and `o`; `rn` and `m`. */
const merged = (letters: string): string => letters.replace(/[i1|]/g, "l").replace(/0/g, "o").replace(/m/g, "rn");

/** The letters of `text` as plain small Latin ones where they look like them. */
function latinReading(text: string): string {
  const apart = Array.from(text, latinOf).join("").normalize("NFKD").replace(/\p{M}/gu, "");
  return merged(Array.from(apart, (letter) => LOOKALIKES.get(letter) ?? letter).join("").toLowerCase());
}

const EN_MERGED = DANGER_WORDS.en.map(merged);
const EN_SOLID = new RegExp(`(?<![a-z0-9_])(?:${EN_MERGED.join("|")})(?![a-z0-9_])`, "g");
/** The same words with blanks between letters; not right after a letter's apostrophe, where an ordinary `s` stands alone. */
const EN_SPACED = new RegExp(
  `(?<![a-z0-9_]|[a-z]['’])(?:${EN_MERGED.map((word) => Array.from(word).join("\\s*")).join("|")})(?![a-z0-9_])`,
  "g",
);
/** Two ordinary words that make a word of the list once joined. */
const TWO_WORDS = /^check\s+out$/;

function englishWords(text: string): string[] {
  const reading = latinReading(text);
  const spaced = Array.from(reading.matchAll(EN_SPACED), ([found]) => found).filter((found) => !TWO_WORDS.test(found));
  return [...Array.from(reading.matchAll(EN_SOLID), ([found]) => found), ...spaced.map((found) => found.replace(/\s+/g, ""))];
}

/** Korean letters that stand apart after composing: what never joined into a syllable. */
const LOOSE_JAMO = /[ᄀ-ᇿ]/;
const FIRST_CONSONANT = 0x1100;
const VOWEL = 0x1161;
const LAST_CONSONANT = 0x11a7;
/** The first consonants (by their index) each last consonant is made of. */
const LAST_AS_FIRST: readonly (readonly number[])[] = [
  [], [0], [1], [0, 9], [2], [2, 12], [2, 18], [3], [5], [5, 0], [5, 6], [5, 7], [5, 9], [5, 16], [5, 17], [5, 18],
  [6], [7], [7, 9], [9], [10], [11], [12], [14], [15], [16], [17], [18],
];
/** The plain vowels (by their index) each vowel is drawn with. */
const VOWEL_PARTS: readonly (readonly number[])[] = [
  [0], [0, 20], [2], [2, 20], [4], [4, 20], [6], [6, 20], [8], [8, 0], [8, 0, 20], [8, 20], [12],
  [13], [13, 4], [13, 4, 20], [13, 20], [17], [18], [18, 20], [20],
];

/** Korean text as its letters in order, whether they were joined or not; anything else stays. */
function jamoReading(text: string): string {
  return Array.from(text.normalize("NFKD"), (letter) => {
    const code = letter.codePointAt(0)!;
    const vowel = VOWEL_PARTS[code - VOWEL];
    if (vowel !== undefined) return vowel.map((index) => String.fromCharCode(VOWEL + index)).join("");
    const last = LAST_AS_FIRST[code - LAST_CONSONANT];
    if (last !== undefined) return last.map((index) => String.fromCharCode(FIRST_CONSONANT + index)).join("");
    return letter;
  }).join("");
}

const KO_JAMO = DANGER_WORDS.ko.map(jamoReading);

function koreanWords(text: string): string[] {
  const reading = text.normalize("NFKD").replace(/\p{M}|\s/gu, "").normalize("NFC");
  const joined = DANGER_WORDS.ko.filter((word) => reading.includes(word));
  // Letters in order lose where a syllable ends, so one word can show up inside another: only for text written apart.
  if (!LOOSE_JAMO.test(reading)) return joined;
  const letters = jamoReading(reading);
  return [...joined, ...DANGER_WORDS.ko.filter((_word, i) => letters.includes(KO_JAMO[i]!))];
}

function plainWords(text: string): string[] {
  const squeezed = text.replace(/\s+/g, "");
  return [
    ...DANGER_WORDS.ko.filter((word) => squeezed.includes(word)),
    ...Array.from(text.matchAll(EN_PLAIN), ([found]) => merged(found.toLowerCase())),
  ];
}

function mixesAlphabets(text: string): boolean {
  return Array.from(text.normalize("NFC").matchAll(ALPHABET_RUN)).some(
    ([word]) => ALPHABETS.filter((alphabet) => alphabet.test(word)).length > 1,
  );
}

export function readLabel(text: string): LabelReading {
  const gapped = reveal(text.replace(HAN_VARIANT, "$1"), (character) => (LINE_BREAKING.test(character) ? " " : GAP));
  // A joiner `reveal` left in place belongs to the script, not to a word of the list.
  const seen = gapped.replace(JOINERS, "").replace(/\s+/g, " ");
  const hasText = /[\p{L}\p{N}]/u.test(seen);
  return {
    dangerWords: new Set([...plainWords(text), ...koreanWords(seen), ...englishWords(seen)]),
    obscured: GAP_IN_WORD.test(gapped) || (hasText && ORDER_FORCED.test(text)) || LOOKALIKE_SCRIPT.test(seen) || mixesAlphabets(seen),
    hasText,
  };
}

/** How much of the text around a word of the list is shown with it. */
const AROUND = 30;

/**
 * The part of `text` that holds a word of the list, for a window that cannot show all of it: filler in
 * front must not push the word out (T-2039). The whole text when it is short or holds no such word.
 */
export function aroundDangerWord(text: string): string {
  const characters = Array.from(text);
  if (characters.length <= AROUND * 3) return text;
  const holds = (from: number, to: number): boolean => readLabel(characters.slice(from, to).join("")).dangerWords.size > 0;
  if (!holds(0, characters.length)) return text;
  // The last start, then the first end, that still hold a word; a cut inside a word may only find it sooner.
  let from = 0;
  for (let step = characters.length; step >= 1; step = Math.floor(step / 2)) {
    while (from + step < characters.length && holds(from + step, characters.length)) from += step;
  }
  let to = characters.length;
  for (let step = to - from; step >= 1; step = Math.floor(step / 2)) {
    while (to - step > from && holds(from, to - step)) to -= step;
  }
  const start = Math.max(0, from - AROUND);
  const end = Math.min(characters.length, to + AROUND);
  return `${start > 0 ? "…" : ""}${characters.slice(start, end).join("")}${end < characters.length ? "…" : ""}`;
}

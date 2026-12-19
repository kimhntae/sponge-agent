/**
 * contracts/security/browser-danger-words.ts — The words that make a logged-in press ask even under the session
 * scope (spec PM-29, user decision 2026-12-03, T-1859).
 *
 * The list is data, not code: it lives in `browser-danger-words.json` next to this module (Korean and English in one
 * file) so that tuning it opens one data file, and Korean words stay out of `src/` code (`test/tooling/ui-copy-hangul.test.ts`).
 * The file is checked against `DangerWordsSchema` when this module loads; a malformed file throws at boot instead of
 * quietly asking less. How the words are matched is the judgment's business (`core/security/readable-label.ts`).
 *
 * Common words of reading screens (confirm, next, save, register, change) are left out on purpose — a list that asks
 * on every step brings back the eleven questions per lookup the scope exists to end.
 */
import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import raw from "./browser-danger-words.json" with { type: "json" };

const WordList = Type.Array(Type.String({ minLength: 1, pattern: "^\\S+$" }), { minItems: 1 });

/** Korean words match inside a label; English words are ASCII letters only, matched as whole words. */
export const DangerWordsSchema = Type.Object(
  {
    ko: WordList,
    en: Type.Array(Type.String({ pattern: "^[a-z]+$" }), { minItems: 1 }),
  },
  { additionalProperties: false },
);

export type DangerWords = Static<typeof DangerWordsSchema>;

function checked(value: unknown): DangerWords {
  if (!Value.Check(DangerWordsSchema, value)) {
    const where = [...Value.Errors(DangerWordsSchema, value)].map((e) => e.path || "/").join(", ");
    throw new Error(`browser-danger-words.json does not match its schema: ${where}`);
  }
  return value;
}

export const DANGER_WORDS: Readonly<DangerWords> = checked(raw);

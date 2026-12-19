/**
 * core/projects/output-language.ts
 *
 * The language of what a model writes for the user — the structure review's "reason"/"purpose", distilled
 * memory, the daily summary and the compaction summary. One rule for all four: the user's own note in the
 * profile (`Language and tone` in USER.md), and the display language setting when that note is empty.
 *
 * Why not "the language of the logs": the logs mix languages, and the compaction summary is read back by the
 * model, so the output drifted from what the user reads and writes. The note is what the user said they use;
 * the display language is chosen in the first step of setup, so there is always one to fall back to.
 *
 * The note is the user's own words and may name a tone too ("Korean, casual"); the sentence asks for the
 * language in it. It goes in quoted, with the characters that could end the quote or the line removed, so
 * it stays data. Whether a session may read the note at all (spec PM-25) is decided by the caller.
 */
import type { Locale } from "../../contracts/config/locale.js";
import { RESPONSE_LANGUAGE } from "./response-language.js";

export type OutputLanguage = {
  /** What fills `{{outputLanguage}}`: a language name, or a pointer to the user's note. */
  readonly text: string;
  /** Where it came from. */
  readonly source: "profile" | "display";
};

export function outputLanguage(input: { readonly preference: string | undefined; readonly locale: Locale }): OutputLanguage {
  const note = (input.preference ?? "").replace(/["\r\n]/g, " ").replace(/\s+/g, " ").trim();
  if (note === "") return { text: RESPONSE_LANGUAGE[input.locale], source: "display" };
  return { text: `the language named in the user's note "${note}"`, source: "profile" };
}

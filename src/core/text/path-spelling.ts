/**
 * core/text/path-spelling.ts
 *
 * Folds spellings of the same location to one — pure, no IO.
 *
 * Repeated separators and `/./` name the same folder (`projects//alpha`, `projects/./alpha`), but the path checks
 * match location-invariant segment patterns that expect **one** separator between segments. Every such check folds
 * its input here first, so a new pattern follows without spelling out separators again (T-1272 put this in
 * `core/security/protected-paths.ts` only; T-1277 moved it here for `core/projects/write-guard.ts` and the
 * skeleton rules too).
 *
 * It lives in `core/text`, a leaf both sides already import, so neither `write-guard.ts` nor `protected-paths.ts`
 * has to import the other for it (`write-guard.ts` imports nothing from `core/security`).
 *
 * `..` is left alone: folding it needs the path's meaning, not its spelling. A leading `./` is left alone too
 * (`./x` has a single separator); callers that read relative paths drop it themselves.
 */

/**
 * A separator followed by any run of separators or `.`+separator steps — `//`, `/./`, `/.//./`, and the
 * backslash forms. `..` never matches (the step after the separator is a single `.`). Not exported: a `g` regex
 * carries `lastIndex` between `.test` calls, so callers go through `foldPathSpelling`.
 */
const REDUNDANT_SEPARATORS_RE = /([/\\])(?:\.?[/\\])+/g;

/** Folds spellings of the same location (`a//b`, `a/./b`) to one separator, keeping the first one. */
export function foldPathSpelling(text: string): string {
  return text.replace(REDUNDANT_SEPARATORS_RE, "$1");
}

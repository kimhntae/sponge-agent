/**
 * adapters/tools/fs/glob-pattern.ts
 *
 * Compiles the glob pattern the model passes **once** and applies limits to it (shared by glob and grep).
 *
 * Why: calling `minimatch(path, pattern)` for every file repeats brace expansion and parsing each time.
 * A pattern like `{1..9999}{1..9999}…` costs ~0.5s per call, which multiplies with the file count and
 * freezes the whole gateway (a single process whose synchronous loop cannot be interrupted). Compilation
 * moves to once before the walk, and the length and expansion count are capped to bound the cost itself.
 *
 * Also splits a full-path pattern (`splitAnchoredGlob`). Patterns are matched against paths relative to the
 * search root, so a full path in one used to match nothing and said so as if no file existed (T-2056).
 */
import { Minimatch, braceExpand } from "minimatch";
import { MODEL_COPY } from "../../../contracts/model-copy/catalog.js";
import { errorMessage } from "../../../contracts/errors.js";
import { fillTemplate } from "../../../core/text/template.js";

/** Pattern length limit (characters). */
export const MAX_GLOB_PATTERN_LENGTH = 1024;
/** Brace expansion count limit — real-world patterns such as `*.{ts,tsx}` need only a single digit. */
export const MAX_BRACE_EXPANSIONS = 100;

/** Input error the model can fix — the message includes the limit. */
export class GlobPatternError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GlobPatternError";
  }
}

/** Where a path pattern searches: as given, split into folder and pattern, or a full path that cannot be split. */
export type AnchoredGlob =
  | { readonly kind: "relative" }
  | { readonly kind: "split"; readonly folder: string; readonly pattern: string }
  | { readonly kind: "unsplittable" };

/**
 * A segment with any of these is left to the pattern. A wrong "not literal" only makes the search folder one
 * level higher — the folder that gets judged and the folder that gets walked are still the same one.
 */
const GLOB_SYNTAX = /[*?[{\\]|[+@!]\(/;

/**
 * Splits a pattern that names a full path (`/…`, `~`, `~/…`) into the leading literal folders and the rest.
 * The last segment always stays in the pattern, so a full file name finds that file.
 *
 * Declarers and tool execution **must both use this one function**: the folder is then judged exactly as if
 * it had been passed as `path`. It cannot be split when `path` is also given (one of the two would be
 * dropped silently), when nothing is left to match, or when the pattern part holds `.` or `..` (no relative
 * path contains them).
 */
export function splitAnchoredGlob(pattern: string, path: string | undefined): AnchoredGlob {
  if (!pattern.startsWith("/") && pattern !== "~" && !pattern.startsWith("~/")) return { kind: "relative" };
  if (path !== undefined || pattern.endsWith("/")) return { kind: "unsplittable" };

  const home = pattern.startsWith("~");
  const segments = pattern.slice(home ? 1 : 0).split("/").filter((segment) => segment !== "");
  let cut = 0;
  while (cut < segments.length - 1 && !GLOB_SYNTAX.test(segments[cut]!)) cut++;
  const rest = segments.slice(cut);
  if (rest.length === 0 || rest.some((segment) => segment === "." || segment === "..")) {
    return { kind: "unsplittable" };
  }
  const folder = (home ? ["~", ...segments.slice(0, cut)] : ["", ...segments.slice(0, cut)]).join("/") || "/";
  return { kind: "split", folder, pattern: rest.join("/") };
}

/** The error for an `unsplittable` pattern; `argument` is the tool argument that held it. */
export function anchoredPatternError(argument: "pattern" | "glob"): GlobPatternError {
  return new GlobPatternError(fillTemplate(MODEL_COPY.results.fsErrors.globAnchored, { argument }));
}

/**
 * Compiles the pattern. A pattern over a limit, or one that cannot be compiled, throws `GlobPatternError`.
 * Reuses the returned `Minimatch`'s `.match(relativePath)` for each file.
 *
 * `literalStart` is for the rest of a split full path: a leading `!` or `#` there was in the middle of what
 * the model wrote, so it must not turn into negation or a comment.
 */
export function compileGlob(pattern: string, options: { readonly literalStart?: boolean } = {}): Minimatch {
  if (pattern.length > MAX_GLOB_PATTERN_LENGTH) {
    throw new GlobPatternError(
      fillTemplate(MODEL_COPY.results.fsErrors.globTooLong, { length: pattern.length, limit: MAX_GLOB_PATTERN_LENGTH }),
    );
  }
  try {
    // Expand only up to limit+1 to detect overflow — minimatch silently truncates past the limit,
    // which changes the meaning, so report an error instead of truncating.
    const expanded = braceExpand(pattern, { braceExpandMax: MAX_BRACE_EXPANSIONS + 1 });
    if (expanded.length > MAX_BRACE_EXPANSIONS) {
      throw new GlobPatternError(fillTemplate(MODEL_COPY.results.fsErrors.globTooManyBraces, { limit: MAX_BRACE_EXPANSIONS }));
    }
    return new Minimatch(pattern, {
      dot: true,
      nonegate: options.literalStart === true,
      nocomment: options.literalStart === true,
      braceExpandMax: MAX_BRACE_EXPANSIONS,
      maxGlobstarRecursion: 16,
      // No extglob depth cap: minimatch 11 matches extglobs without regex or recursion, so the old option is gone.
    });
  } catch (err) {
    if (err instanceof GlobPatternError) throw err;
    // Includes the RangeError minimatch throws on deep nesting — converted to a model input error.
    throw new GlobPatternError(`invalid glob pattern — ${errorMessage(err)}`);
  }
}

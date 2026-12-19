/**
 * platform/fs/json-lines.ts
 *
 * The one way a JSON-lines file under the state folder is read line by line (T-1546). Every such file is
 * append-only, so a crash mid-append leaves at most a torn last line — and one bad line must not hide the
 * rest. The rule shared by every reader lives here: blank lines are not lines; a line that is not JSON, or
 * JSON the injected parser rejects, is skipped and counted; a line the parser marks `IGNORE_LINE` (another
 * kind of record sharing the file) is neither kept nor counted.
 *
 * This works on text, not files: callers read differently (main file plus backups joined, several files
 * under one limit, a single file) and each keeps its own "absent / unreadable" handling. The caller logs
 * one warning per read when `skipped > 0` — a read may span several files, so only the caller knows
 * where "once" ends. The single-document counterpart is `json-file.ts`.
 *
 * Every line is read with its file's version (`JsonLineFormat`, T-1737 — the rule is `newerLineOf` in
 * `contracts/persisted-format.ts`): a line of a higher version is not handed to the parser, is not kept, and is
 * counted as `newer`, apart from `skipped`, so the caller can say "lines a newer build wrote" instead of "broken
 * lines". The version is required, so a new line file cannot forget to read it.
 *
 * A line of a lower version is moved to the format's version in memory (`upgradeLine`, T-1755) and only then parsed,
 * so a parser knows one shape; the text it came from is not touched. A line that cannot be moved — a step throws, or
 * the parser refuses the moved value — is counted as `older`, apart from the other two. Why it failed is not
 * returned: a step's error text may quote the line. A format is made only by `jsonLineFormat`, which throws when a
 * step is missing, so a version raised without its step fails as soon as the format's module loads.
 */
import type { ParseResult } from "../../contracts/parse.js";
import { isOlderLine, missingLineSteps, newerLineOf, upgradeLine, type UpgradeSteps } from "../../contracts/persisted-format.js";

/** What the parser returns for a line that belongs in the file but is not a record of this reader. */
export const IGNORE_LINE = Object.freeze({ ignore: true } as const);

/** Reads one JSON value (already parsed from a line) into a record, or marks it as not this reader's. */
export type JsonLineParser<T> = (value: unknown) => ParseResult<T> | typeof IGNORE_LINE;

/** What a line format is made of. */
export type JsonLineFormatParts<T> = {
  /** The highest line version this build knows. */
  readonly version: number;
  /** One step for each version below `version`; `{}` while it is 1. */
  readonly steps: UpgradeSteps;
  /** Reads a line of `version`. */
  readonly parse: JsonLineParser<T>;
};

/**
 * Not exported as a value, and its protected field is in no object literal and not copied by a spread: neither is a
 * `JsonLineFormat`, so neither can skip the check below. A plain object type with a symbol field would let
 * `{ ...format, version: 2 }` through.
 */
class CheckedJsonLineFormat<T> {
  readonly version: number;
  readonly steps: UpgradeSteps;
  readonly parse: JsonLineParser<T>;
  protected readonly checked = true;

  constructor(parts: JsonLineFormatParts<T>) {
    const missing = missingLineSteps(parts.version, parts.steps);
    if (missing.length > 0) {
      throw new Error(`line format version ${parts.version} has no upgrade step from version ${missing.join(", ")}`);
    }
    this.version = parts.version;
    this.steps = parts.steps;
    this.parse = parts.parse;
  }
}

/** How one line file is read. Made only by `jsonLineFormat`. */
export type JsonLineFormat<T> = CheckedJsonLineFormat<T>;

/** Makes a line format; throws when a version below `version` has no step. */
export function jsonLineFormat<T>(parts: JsonLineFormatParts<T>): JsonLineFormat<T> {
  return new CheckedJsonLineFormat(parts);
}

export type JsonLine<T> =
  | { readonly kind: "ok"; readonly value: T }
  /** Not JSON (a torn line), or JSON the parser rejects. */
  | { readonly kind: "bad" }
  /** Written in a higher line version than `format.version` — left to the build that wrote it. */
  | { readonly kind: "newer" }
  /** Written in a lower line version and could not be moved to `format.version`. */
  | { readonly kind: "older" }
  /** Blank, or marked `IGNORE_LINE` by the parser. */
  | { readonly kind: "ignored" };

/** One line. What the parser throws (a parser bug) is thrown on, not counted; a step that throws is `older`. */
export function parseJsonLine<T>(raw: string, format: JsonLineFormat<T>): JsonLine<T> {
  if (raw.trim() === "") return { kind: "ignored" };
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    // A torn or corrupted line: the caller counts it; its text is not worth logging.
    if (!(error instanceof SyntaxError)) throw error;
    return { kind: "bad" };
  }
  if (newerLineOf(value, format.version) !== undefined) return { kind: "newer" };
  const refused = isOlderLine(value, format.version) ? "older" : "bad";
  const current = upgradeLine(value, format.version, format.steps);
  if (!current.ok) return { kind: refused };
  const parsed = format.parse(current.value);
  if ("ignore" in parsed) return { kind: "ignored" };
  return parsed.ok ? { kind: "ok", value: parsed.value } : { kind: refused };
}

export type JsonLinesOptions = {
  /** Walk from the last line to the first; `values` is then newest first. */
  readonly newestFirst?: boolean;
  /** Stop once this many records are kept. Lines after the stop are not read, so they are not counted. */
  readonly limit?: number;
};

/**
 * What a read kept, and how many lines it left out: broken (`skipped`), a newer build's (`newer`), and older ones that
 * could not be moved forward (`older`).
 */
export type JsonLinesRead<T> = { values: T[]; skipped: number; newer: number; older: number };

export function parseJsonLines<T>(
  text: string,
  format: JsonLineFormat<T>,
  options: JsonLinesOptions = {},
): JsonLinesRead<T> {
  const raws = text.split("\n");
  if (options.newestFirst) raws.reverse();
  const values: T[] = [];
  let skipped = 0;
  let newer = 0;
  let older = 0;
  for (const raw of raws) {
    if (options.limit !== undefined && values.length >= options.limit) break;
    const line = parseJsonLine(raw, format);
    if (line.kind === "ok") values.push(line.value);
    else if (line.kind === "bad") skipped += 1;
    else if (line.kind === "newer") newer += 1;
    else if (line.kind === "older") older += 1;
  }
  return { values, skipped, newer, older };
}

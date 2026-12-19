/**
 * contracts/persisted-format.ts
 *
 * The one rule for a persisted JSON file that this build does not fully understand (T-1542, user decision
 * 2026-11-26). A value that does not fit its schema is one of two things:
 *
 * - **newer** — it fails only because a newer build wrote it: its `version` is above the highest version this
 *   build knows, or every mismatch is a field the schema does not know (`additionalProperties: false`).
 * - **broken** — anything else, including an unknown field mixed with a real mismatch.
 *
 * A newer file is never moved aside as broken and never written over: the store keeps it read-only and the
 * Gateway tells the owner at start (`platform/config/persisted-format-scan.ts`). What the store may still read
 * of it is the **known view**: the value with its unknown *top-level* fields left out. A top-level field is a
 * feature this build does not have, so ignoring it keeps this build's meaning. An unknown field *inside* an
 * item may qualify that item (a grant's expiry, a revoked approval), so reading the item without it could
 * widen what the item allows — such a file, and a file of a higher version, has no known view. Leaving a
 * top-level field out is right only while the field merely widens meaning: a field that narrows what an existing
 * field means (one that revokes, expires or disables it) raises the file's `version` wherever it sits — rule 2
 * below, the same as widening a value.
 *
 * Every state file reads a version marker (T-1737, user decision 2026-11-29); a file without one is version 1.
 * The highest known version is read from the schema's own `version` literal (one or a union of literals),
 * so the limit is written once, where the format is.
 *
 * A file whose top level is an open map of names (`skill-approvals.json`: skill name → approval; `sessions.json`:
 * seat → entry; `profiles.json`: profile → usage state) cannot use `version`, which is itself a valid name. Its
 * marker is `$version` (T-1657, user decision 2026-11-27), a key no name can be; the schema declares it like
 * `version`, and `versionKeyOf` finds which one a schema uses. Read, not written: absent means 1, the parser leaves
 * it out of the map it returns, and only a build that raises the version writes it.
 *
 * ## Line files (T-1737, user decision 2026-11-29)
 *
 * A JSON-lines file (transcripts, system job run history, browser visits) has no header a rotation or a prune would
 * keep, and may hold lines of several builds — so each line carries its own version, `v` (`LINE_VERSION_KEY`),
 * absent meaning 1 (`newerLineOf`). A line of a higher version is newer: it is skipped like a line this build cannot
 * read (left in the file, never rewritten — rule 1 below), but counted apart from broken lines, so the owner is
 * told "lines a newer build wrote", not "broken lines". Existing lines are never moved to another version in the
 * file. Where a writer leaves `v` out, the change that raises the version starts writing it, or its new lines would
 * read as version 1. The reader is `platform/fs/json-lines.ts`, which takes each file's version.
 *
 * **A line of a lower version is moved forward while it is read** (T-1755, user decision 2026-11-30): in memory, one
 * step per version (`upgradeLine`), then handed to the parser, which knows only the current shape. The file is not
 * changed, unlike "Older files" below. A build that is rolled back still finds the old lines in their own version;
 * had they been rewritten, all of them would be newer to it and a whole conversation would not load. Mixed versions
 * are normal in these files, and the copy and start-notice rules need no second home.
 *
 * - A line that cannot be moved (a step throws, or the parser refuses the result) is skipped, stays in the file, and
 *   is counted apart from broken and newer lines.
 * - A step gets **every** line of its version, also the kinds the parser passes over (the transcript's debug prompt
 *   lines); it returns a line it does not change as it is.
 * - A value that is not an object, or a `v` that is not an integer of at least 1, has no version to move from: no
 *   step runs and the parser judges it.
 * - A version cannot be raised without its steps: a line format that lacks one cannot be made (`missingLineSteps`).
 *
 * ## Widening a value (T-1627, user decision 2026-11-26)
 *
 * A value outside a schema's literals (a new channel, schedule kind, notification kind, grant mode) is a mismatch
 * like any other, so the rule above reads it as broken. Two rules keep an older build from losing it:
 *
 * 1. **List files keep items they cannot read.** In `cron.json` and `conversations.json` an item that does not fit
 *    — a newer build's value or a hand edit, which a schema cannot tell apart — is not used, stays in the file as
 *    it is (every save writes it back) and the owner is told. Widening a value *inside such an item* therefore needs
 *    no version bump: a bump would make the older build read the whole file as newer and use none of its items.
 *    In `cron.json` a job whose only mismatch is unknown fields is kept the same way, not read as a newer file
 *    (T-1635, user decision 2026-11-27).
 *    `projects.json` keeps its entries whose name breaks the naming rule the same way.
 * 2. **Anywhere else, widening a value raises the file's `version`**, so an older build reads the file as newer
 *    (read-only, told at start) instead of broken. User data files that had no version marker (`projects.json`,
 *    `project.json`, the missed-notification inbox) read one, absent meaning 1.
 *
 *    **Removing a field also raises the file's `version`** (T-1732, user decision 2026-11-29): the upgrade that
 *    removes it (below) leaves no trace an older build could read, and an older build would read the missing field
 *    as its default. One rule for every field, so no field's "absent" meaning has to be argued.
 *
 * `test/contracts/persisted-format-literals.test.ts` holds each file's literals per version, so a value added
 * without the bump that rule 2 asks for fails there.
 *
 * ## Older files (T-1732, user decision 2026-11-28/29)
 *
 * A file whose version is below the lowest one its schema accepts (an integer, at least 1; an absent marker where
 * the schema makes it optional counts as 1) is **older**, the third kind of `NewerFormat`: not broken, never moved
 * aside. Each file is judged by its own version — there is no marker for the data folder as a whole — so a file put
 * back by hand is judged again on the next start.
 *
 * The build that changes a format moves older files forward **once, at Gateway start**, before any store reads
 * them (`platform/config/persisted-upgrade.ts`), so every reader knows only the current shape. The steps that do it
 * belong to the format (`PersistedUpgrade`, one step per version, computed by `upgradePersisted`). Before writing,
 * the original is copied beside the file as `<file>.v<old version>.bak`. An existing copy of that name is never
 * replaced: when it holds the same bytes it serves as the copy and the move goes on (a copy put back by hand is
 * moved again, T-1767), otherwise the move stops there. A file that could not be moved (no step, a step that failed,
 * a result that does not fit, the copy refused) stays as it is and takes the newer-file road: read-only, no known
 * view, named in the start notice as an older file that was not moved. So "newer" in this module's names means "a
 * file this build keeps read-only" — a newer build's, or an older one not moved.
 *
 * **The version is judged before the shape** (`versionMismatchOf`, T-1766), because an old value may fit the new
 * shape when only its meaning changed (a unit, a default). A file kind born without a marker keeps the marker
 * optional when its version is raised: that is what says "absent means 1", so its unmarked files are older whether
 * or not they fit. Making the marker required would turn every one of them into a broken file. `persistedFormatWith`
 * holds this order, and a reader goes through a format object or asks `newerFormatOf` before its own shape check.
 * The change that raises the version writes the marker in **every** write of that file and in the upgraded value —
 * a file written without it is older again on the next start.
 *
 * Line files are judged per line (a line's own `v`), and their older lines are moved forward while they are read,
 * never in the file (see "Line files").
 *
 * Format changes made before the first release do not raise the version: the one pre-release install is
 * migrated by hand instead of every build carrying the old shapes (user decision 2026-10-11, T-1731).
 */
import type { Static, TSchema } from "@sinclair/typebox";
import { Value, ValueErrorType } from "@sinclair/typebox/value";
import { errorMessage } from "./errors.js";
import { isRecord, parserFor, type ParseResult, type SchemaIssue } from "./parse.js";

/** Why a file reads as written by a newer build. `paths` are the schema library's paths of the unknown fields. */
export type NewerFormat =
  | { readonly kind: "version"; readonly found: number; readonly known: number }
  | { readonly kind: "fields"; readonly paths: readonly string[] }
  /** Below the lowest version the schema accepts, and not moved forward (see "Older files"). */
  | { readonly kind: "older"; readonly found: number; readonly known: number };

/**
 * What else a newer file means, beyond "changes to it are not saved", when that is something the owner would not
 * guess from the file name — the notice says it on that file's line. `project_skills_off`: the skill approval
 * record approves nothing while it is read-only, so every skill of that project is off (T-1616).
 */
export type NewerFileConsequence = "project_skills_off";

/** A parse failure because the file is newer; `known` is the known view when there is one. */
export type NewerParse<T> = {
  readonly ok: false;
  readonly issues: readonly SchemaIssue[];
  readonly newer: NewerFormat;
  readonly known?: T;
};

export type PersistedRead<T> = ParseResult<T> | NewerParse<T>;

/**
 * How one persisted file is read. Stores take this object, never a bare parser, so a store cannot read its
 * file without the newer-file rule.
 */
export type PersistedFormat<T> = { readonly parse: (raw: unknown) => PersistedRead<T> };

/** Whether a parse result is the newer-file failure. */
export function isNewerParse<T>(result: PersistedRead<T>): result is NewerParse<T> {
  return !result.ok && "newer" in result;
}

/** The version field of a file whose top level is a map of names, where `version` could be a name (T-1657). */
export const RESERVED_VERSION_KEY = "$version";

/**
 * The top-level field that holds the schema's file version: `version`, or `$version` for a file whose top level is
 * an open map of names (see the file comment). `undefined` when the schema has neither.
 */
export function versionKeyOf(schema: TSchema): string | undefined {
  const properties: unknown = schema.properties;
  if (!isRecord(properties)) return undefined;
  if (Object.hasOwn(properties, "version")) return "version";
  if (Object.hasOwn(properties, RESERVED_VERSION_KEY)) return RESERVED_VERSION_KEY;
  return undefined;
}

/** The versions the schema's version field accepts, or `undefined` when it has no version literal. */
function versionLiteralsOf(schema: TSchema): number[] | undefined {
  const key = versionKeyOf(schema);
  const properties: unknown = schema.properties;
  if (key === undefined || !isRecord(properties)) return undefined;
  const version = properties[key];
  if (!isRecord(version)) return undefined;
  const literals = Array.isArray(version.anyOf) ? version.anyOf : [version];
  const versions: number[] = [];
  for (const literal of literals) {
    if (!isRecord(literal) || typeof literal.const !== "number") return undefined;
    versions.push(literal.const);
  }
  return versions.length > 0 ? versions : undefined;
}

/** The highest version the schema's version field accepts, or `undefined` when it has no version literal. */
export function knownVersionOf(schema: TSchema): number | undefined {
  const versions = versionLiteralsOf(schema);
  return versions === undefined ? undefined : Math.max(...versions);
}

/** The file's version as the schema reads it: its marker, or 1 when the schema makes the marker optional and it is absent. */
function foundVersionOf(schema: TSchema, key: string | undefined, raw: unknown): unknown {
  if (key === undefined || !isRecord(raw)) return undefined;
  if (Object.hasOwn(raw, key)) return raw[key];
  const required: unknown = schema.required;
  return Array.isArray(required) && required.includes(key) ? undefined : 1;
}

type VersionMismatch = Exclude<NewerFormat, { kind: "fields" }>;

/**
 * Whether the file's version is above or below the ones `schema` accepts, judged by the version alone — a value that
 * fits the schema is judged the same way (see "Older files"). `undefined` when the version is accepted or is not an
 * integer of at least 1.
 */
function versionMismatchOf(schema: TSchema, raw: unknown): VersionMismatch | undefined {
  const versions = versionLiteralsOf(schema);
  const found = foundVersionOf(schema, versionKeyOf(schema), raw);
  if (versions === undefined || typeof found !== "number" || !Number.isInteger(found)) return undefined;
  const known = Math.max(...versions);
  if (found > known) return { kind: "version", found, known };
  if (found >= 1 && found < Math.min(...versions)) return { kind: "older", found, known };
  return undefined;
}

/**
 * Whether a newer build wrote `raw`, or it is an older file not moved forward (see the file comment), and why. The
 * version is judged first, then unknown fields. `undefined` when it is current or broken. A version that is not an
 * integer of at least 1, or one the schema accepts that still fails, is broken.
 */
export function newerFormatOf(schema: TSchema, raw: unknown): NewerFormat | undefined {
  const mismatch = versionMismatchOf(schema, raw);
  if (mismatch !== undefined) return mismatch;
  const errors = [...Value.Errors(schema, raw)];
  if (errors.length === 0) return undefined;
  if (!errors.every((error) => error.type === ValueErrorType.ObjectAdditionalProperties)) return undefined;
  return { kind: "fields", paths: errors.map((error) => error.path) };
}

/** The field that holds a line's version in a JSON-lines file (see the file comment). */
export const LINE_VERSION_KEY = "v";

/**
 * Whether one line of a JSON-lines file was written in a version above `known` (see the file comment). A line without
 * `v` is version 1. A `v` that is not an integer is not newer — the line's own parser judges it.
 */
export function newerLineOf(value: unknown, known: number): { readonly found: number; readonly known: number } | undefined {
  const found = lineVersionOf(value);
  return found !== undefined && found > known ? { found, known } : undefined;
}

/** Whether one line was written in a version below `known`, so it has to be moved forward (`upgradeLine`). */
export function isOlderLine(value: unknown, known: number): boolean {
  const found = lineVersionOf(value);
  return found !== undefined && found < known;
}

/** A line's version: its `v`, or 1 when absent. `undefined` when it has none to move from (see "Line files"). */
function lineVersionOf(value: unknown): number | undefined {
  if (!isRecord(value)) return undefined;
  if (!Object.hasOwn(value, LINE_VERSION_KEY)) return 1;
  const found = value[LINE_VERSION_KEY];
  return typeof found === "number" && Number.isInteger(found) && found >= 1 ? found : undefined;
}

/** `steps[n]` turns a version-`n` value into a version-`n + 1` one. */
export type UpgradeSteps = Readonly<Record<number, (raw: unknown) => unknown>>;

/** The versions from 1 up to `version - 1` that have no step — a line format needs them all (see "Line files"). */
export function missingLineSteps(version: number, steps: UpgradeSteps): number[] {
  const missing: number[] = [];
  for (let from = 1; from < version; from += 1) {
    if (!Object.hasOwn(steps, from)) missing.push(from);
  }
  return missing;
}

/**
 * The line as a version-`known` value (see "Line files"). A line that is not older comes back as it is. Fails —
 * never throws — on a missing step or a step that throws. Unlike `upgradePersisted` it makes no copy: a step may
 * change the value it is given, so pass one no one else holds.
 */
export function upgradeLine(value: unknown, known: number, steps: UpgradeSteps): PersistedUpgradeResult {
  const found = lineVersionOf(value);
  if (found === undefined || found >= known) return { ok: true, value };
  return runSteps(found, known, steps, () => value);
}

/** Whether every unknown field is a direct child of the file's top object (`/name`, not `/items/0/name`). */
function topLevelOnly(newer: NewerFormat): newer is Extract<NewerFormat, { kind: "fields" }> {
  return newer.kind === "fields" && newer.paths.every((p) => /^\/[^/]+$/.test(p));
}

/** The top-level key a schema-library path names (`/a~1b` → `a/b`). */
function topLevelKey(p: string): string {
  return p.slice(1).replace(/~1/g, "/").replace(/~0/g, "~");
}

/**
 * The newer-file failure for `raw`, or `undefined` when it is not newer. `parse` reads the known view (the
 * value without its unknown top-level fields), so a file-specific parser (a version marker read off, extra
 * checks) decides that view the same way it decides a current file.
 */
function newerParseOf<T>(
  schema: TSchema,
  raw: unknown,
  issues: readonly SchemaIssue[],
  parse: (raw: unknown) => ParseResult<T>,
): NewerParse<T> | undefined {
  const newer = newerFormatOf(schema, raw);
  if (newer === undefined) return undefined;
  if (!topLevelOnly(newer) || !isRecord(raw)) return { ok: false, issues, newer };
  const unknown = new Set(newer.paths.map(topLevelKey));
  const view = Object.fromEntries(Object.entries(raw).filter(([key]) => !unknown.has(key)));
  const read = parse(view);
  return read.ok ? { ok: false, issues, newer, known: read.value } : { ok: false, issues, newer };
}

/** The format of a file read by its schema alone. */
export function persistedFormat<S extends TSchema>(schema: S): PersistedFormat<Static<S>> {
  return persistedFormatWith(schema, parserFor(schema));
}

/**
 * The format of a file whose parser does more than the schema check (a version marker read off, extra checks).
 * The newer-file rule is still judged on `schema`, and `parse` reads the known view. A file of another version is
 * never `ok`, even when `parse` accepts it (see "Older files").
 */
export function persistedFormatWith<T>(schema: TSchema, parse: (raw: unknown) => ParseResult<T>): PersistedFormat<T> {
  return {
    parse: (raw) => {
      const mismatch = versionMismatchOf(schema, raw);
      const result = parse(raw);
      if (mismatch !== undefined) {
        return { ok: false, issues: result.ok ? [versionIssue(schema, mismatch)] : result.issues, newer: mismatch };
      }
      if (result.ok) return result;
      return newerParseOf(schema, raw, result.issues, parse) ?? result;
    },
  };
}

/** The mismatch as an issue, for a value whose shape fits and so has no issue of its own. */
function versionIssue(schema: TSchema, mismatch: VersionMismatch): SchemaIssue {
  return {
    path: `/${versionKeyOf(schema) ?? ""}`,
    message: `file version ${mismatch.found}, this build reads version ${mismatch.known}`,
  };
}

/**
 * How a format moves an older file forward (see "Older files"): `steps[n]` turns a version-`n` value into a
 * version-`n + 1` one, and `fits` says whether the result reads as the current format. `fits` is the file kind's own
 * reading (`format.parse(raw).ok`), not a bare schema check: a schema with an optional marker accepts a result that
 * lost its marker, which the next start would judge older again.
 */
export type PersistedUpgrade = {
  readonly steps: UpgradeSteps;
  readonly fits: (raw: unknown) => boolean;
};

export type PersistedUpgradeResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly reason: string };

/**
 * Moves `raw` from version `found` to `known`, one step per version. Fails — never throws — on a missing step, a
 * step that throws, or a result that does not fit. `raw` itself is not changed: the steps work on a copy.
 */
export function upgradePersisted(
  raw: unknown,
  found: number,
  known: number,
  upgrade: PersistedUpgrade,
): PersistedUpgradeResult {
  const moved = runSteps(found, known, upgrade.steps, () => structuredClone(raw));
  if (!moved.ok) return moved;
  if (!upgrade.fits(moved.value)) return { ok: false, reason: `the upgraded file does not fit version ${known}` };
  return moved;
}

/** Runs the steps from `found` to `known` in order on `start()`. No step runs when one is missing. Never throws. */
function runSteps(found: number, known: number, steps: UpgradeSteps, start: () => unknown): PersistedUpgradeResult {
  for (let version = found; version < known; version += 1) {
    if (!Object.hasOwn(steps, version)) return { ok: false, reason: `no upgrade step from version ${version}` };
  }
  let value = start();
  for (let version = found; version < known; version += 1) {
    const step = steps[version];
    if (step === undefined) return { ok: false, reason: `no upgrade step from version ${version}` };
    try {
      value = step(value);
    } catch (error) {
      return { ok: false, reason: `upgrade step from version ${version} failed: ${errorMessage(error)}` };
    }
  }
  return { ok: true, value };
}

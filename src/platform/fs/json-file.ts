/**
 * platform/fs/json-file.ts
 *
 * The one way a single-document JSON store under the state folder reads its file and moves a broken one
 * aside. Reading sorts the file into four kinds so that callers cannot confuse "broken" with "could not
 * look": a file that is there and broken (`corrupt`) can be set aside and rewritten, while a file that
 * could not be read at all (`unreadable` — permissions, a folder in its place) may still hold good data,
 * so nothing may be written over it.
 *
 * The write policy every store follows (T-1229): read again right before writing; on `corrupt` call
 * `quarantineFile` first and write only if it succeeded; on `unreadable` refuse the write. Reading alone
 * never moves a file — that is the writer's step, so a lookup has no hidden side effect.
 *
 * A file a newer build wrote (an unknown version, or unknown fields only — the rule and its "known view" are
 * `contracts/persisted-format.ts`, T-1542) is its own kind, `newer`: it is never moved aside and never written
 * over, so going back to an older build loses nothing. Readers answer with its known view when there is one, and
 * otherwise as they answer for a file they cannot read; writers are refused (`cause: "newer"`). An older file the
 * start-time upgrade could not move forward (T-1732) takes the same road — `newer.kind` is `older` — so it is not
 * moved aside as broken either.
 *
 * Which files are quarantined, and whether their copies hold the user's data (kept by retention) or only
 * rebuildable state (aged out), is listed in `core/config/data-layout.ts` (`quarantinedFiles`).
 */
import fs from "node:fs";
import type { ParseResult } from "../../contracts/parse.js";
import { isNewerParse, type NewerFormat, type PersistedFormat } from "../../contracts/persisted-format.js";
import { errorMessage, hasErrorCode } from "../../contracts/errors.js";
import { describeJsonSyntaxPosition, findJsonSyntaxPosition } from "../../core/text/json-syntax-error.js";
import { isNotFound } from "./errors.js";

export type JsonRead<T> =
  | { readonly kind: "ok"; readonly value: T }
  | { readonly kind: "absent" }
  /** Not JSON, or JSON the parser rejects. A syntax error's `reason` gives only its position, never file content. */
  | { readonly kind: "corrupt"; readonly reason: string }
  /** An IO error other than "not found". */
  | { readonly kind: "unreadable"; readonly reason: string }
  /** Written by a newer build: read-only. `known` is what this build may still read of it, when anything. */
  | { readonly kind: "newer"; readonly reason: string; readonly newer: NewerFormat; readonly known?: T };

export function readJsonFile<T>(file: string, format: PersistedFormat<T>): JsonRead<T> {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf-8");
  } catch (error) {
    // ENOTDIR: a parent on the path is a plain file, so nothing can exist at `file` — absent, not unreadable.
    if (isNotFound(error) || hasErrorCode(error, "ENOTDIR")) return { kind: "absent" };
    return { kind: "unreadable", reason: String(error) };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    // The parser's error is not read: its message quotes the file, and the reason ends up in logs.
    const where = describeJsonSyntaxPosition(findJsonSyntaxPosition(text), "en");
    return { kind: "corrupt", reason: `JSON parse failed: ${where}` };
  }
  const parsed = format.parse(raw);
  if (parsed.ok) return { kind: "ok", value: parsed.value };
  const first = parsed.issues[0];
  const reason = first ? `${first.path || "/"}: ${first.message}` : "schema mismatch";
  if (isNewerParse(parsed)) {
    return { kind: "newer", reason, newer: parsed.newer, ...(parsed.known !== undefined ? { known: parsed.known } : {}) };
  }
  return { kind: "corrupt", reason };
}

/**
 * Moves a broken file aside to `<file>.corrupt-<nowMs>`. Never throws. An existing copy with the same
 * name is never replaced — the move is refused instead, so an earlier copy is not lost.
 */
export function quarantineFile(file: string, nowMs: number): { backupPath?: string; error?: string } {
  const backupPath = `${file}.corrupt-${nowMs}`;
  if (fs.existsSync(backupPath)) return { error: `quarantine copy already exists: ${backupPath}` };
  try {
    fs.renameSync(file, backupPath);
    return { backupPath };
  } catch (error) {
    return { error: errorMessage(error) };
  }
}

/** Adapts a contracts parser that answers `undefined` for a mismatch to the `ParseResult` shape. */
export function optionalParser<T>(parse: (raw: unknown) => T | undefined): (raw: unknown) => ParseResult<T> {
  return (raw) => {
    const value = parse(raw);
    return value === undefined
      ? { ok: false, issues: [{ path: "/", message: "schema mismatch" }] }
      : { ok: true, value };
  };
}

/** What a writer should do with the current file, after quarantining a broken one (the shared write policy). */
export type JsonWriteGate<T> =
  | { readonly kind: "write"; readonly current: T | undefined; readonly backupPath?: string; readonly corruptReason?: string }
  /**
   * `cause` tells a file that could not be read from a broken one that could not be moved aside, and from one a
   * newer build wrote (`newer` — kept read-only, never a damage to report).
   */
  | { readonly kind: "refuse"; readonly reason: string; readonly cause: "unreadable" | "quarantine_failed" | "newer" };

/**
 * Applies the write policy: `ok` → write over `current`; `absent` → write from nothing; `corrupt` → move
 * it aside, then write from nothing (refused if the move failed); `unreadable` → refuse; `newer` → refuse,
 * leaving the file where it is.
 */
export function prepareJsonWrite<T>(file: string, format: PersistedFormat<T>, nowMs: number): JsonWriteGate<T> {
  const read = readJsonFile(file, format);
  switch (read.kind) {
    case "ok":
      return { kind: "write", current: read.value };
    case "absent":
      return { kind: "write", current: undefined };
    case "unreadable":
      return { kind: "refuse", reason: read.reason, cause: "unreadable" };
    case "newer": {
      const why = read.newer.kind === "older" ? "older version not upgraded" : "written by a newer build";
      return { kind: "refuse", reason: `${why} (${read.reason})`, cause: "newer" };
    }
    case "corrupt": {
      const moved = quarantineFile(file, nowMs);
      if (moved.backupPath === undefined) {
        return {
          kind: "refuse",
          reason: `${read.reason}; quarantine failed: ${moved.error ?? "unknown"}`,
          cause: "quarantine_failed",
        };
      }
      return { kind: "write", current: undefined, backupPath: moved.backupPath, corruptReason: read.reason };
    }
  }
}

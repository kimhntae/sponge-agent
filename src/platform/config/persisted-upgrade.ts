/**
 * platform/config/persisted-upgrade.ts
 *
 * Moves older state files forward once, at Gateway start, before any store reads them (T-1732, user decision
 * 2026-11-28/29 — the rule is "Older files" in `contracts/persisted-format.ts`). It walks the same files as the
 * start notice's scan (`coveredFiles` in `persisted-format-scan.ts`) and judges each by the same reading, so the
 * two never disagree about a file.
 *
 * For a file whose kind reads it as `older`:
 * 1. its entry's `upgrade` computes the current-version value (no step, a failing step or a result that does not
 *    fit: the file is left as it is);
 * 2. the original is copied to `<file>.v<old version>.bak`, never over anything of that name. A regular file there
 *    with the same bytes already is that copy (someone put the old file back from it, T-1767) and is used as it is;
 *    anything else stops the move. A link is not a copy even when its bytes match: one that points at the original
 *    would show the new content after step 3;
 * 3. the result is written over the file atomically, keeping its permissions. If that write fails, a copy this run
 *    made (the same bytes as the untouched file) is removed so a failed start leaves nothing behind; a copy that was
 *    already there stays.
 *
 * A file left as it is stays older, so its store keeps it read-only and the start notice names it — this pass
 * passes nothing on. Why it was left is logged (`persisted.upgrade.failed`), a move is logged too
 * (`persisted.upgrade.done`); like the notice, the log carries the file's name under its scope, never a project
 * name (A-06). So a file system error is logged by its `code` alone: its message holds the absolute path, and a
 * project file's path holds the project name (T-1768). Nothing here throws: a failure is logged and the start goes
 * on.
 */
import fs from "node:fs";
import { errorCode, hasErrorCode } from "../../contracts/errors.js";
import { upgradePersisted } from "../../contracts/persisted-format.js";
import type { DataLayout } from "../../core/config/data-layout.js";
import { writeFileAtomic } from "../fs/atomic.js";
import { readJsonFile } from "../fs/json-file.js";
import type { StructuredLogger } from "../observability/structured-logger.js";
import { coveredFiles, RAW_JSON, type CoveredFile, type PersistedFileTables } from "./persisted-format-scan.js";

export type UpgradeOlderFormatFilesDeps = {
  readonly layout: DataLayout;
  readonly logger: StructuredLogger;
  /** Replaces the real tables (tests). */
  readonly tables?: PersistedFileTables;
};

/** The copy of an older file kept before it is moved forward (`contracts/persisted-format.ts`, "Older files"). */
export function upgradeBackupPath(file: string, version: number): string {
  return `${file}.v${version}.bak`;
}

/** Moves every older covered file forward that its format can move. Never throws. */
export function upgradeOlderFormatFiles(deps: UpgradeOlderFormatFilesDeps): void {
  let files: CoveredFile[];
  try {
    files = coveredFiles(deps.layout, deps.tables);
  } catch (error) {
    deps.logger.warn("persisted.upgrade.failed", { reason: `cannot list the state folders: ${codeOf(error)}` });
    return;
  }
  for (const file of files) upgradeOne(file, deps.logger);
}

function upgradeOne(file: CoveredFile, logger: StructuredLogger): void {
  const read = readJsonFile(file.path, RAW_JSON);
  // Missing, unreadable or broken: not this pass's news — the store that reads it reports those.
  if (read.kind !== "ok") return;
  const newer = file.entry.newerOf(read.value);
  if (newer?.kind !== "older") return;
  const failed = (reason: string): void =>
    logger.warn("persisted.upgrade.failed", { file: file.name, from: newer.found, to: newer.known, reason });
  if (file.entry.upgrade === undefined) {
    failed("no upgrade for this file kind");
    return;
  }
  const upgraded = upgradePersisted(read.value, newer.found, newer.known, file.entry.upgrade);
  if (!upgraded.ok) {
    failed(upgraded.reason);
    return;
  }
  const backup = upgradeBackupPath(file.path, newer.found);
  let mode: number;
  let copy: "made" | "kept";
  try {
    mode = fs.statSync(file.path).mode & 0o777;
    copy = ensureCopy(file.path, backup);
  } catch (error) {
    failed(`copy to ${upgradeBackupPath(file.name, newer.found)} refused: ${codeOf(error)}`);
    return;
  }
  try {
    writeFileAtomic(file.path, `${JSON.stringify(upgraded.value, null, 2)}\n`, { mode });
  } catch (error) {
    if (copy === "made") removeOwnCopy(backup, logger, file.name);
    failed(`write failed: ${codeOf(error)}`);
    return;
  }
  logger.info("persisted.upgrade.done", { file: file.name, from: newer.found, to: newer.known });
}

/**
 * Makes the copy, or keeps the one already there when it is a regular file with the same bytes; throws otherwise.
 * The exclusive copy comes first, so "already exists" is decided by that one system call, not by an earlier check.
 */
function ensureCopy(file: string, backup: string): "made" | "kept" {
  try {
    fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
    return "made";
  } catch (error) {
    if (!hasErrorCode(error, "EEXIST")) throw error;
    if (!fs.lstatSync(backup).isFile() || !fs.readFileSync(backup).equals(fs.readFileSync(file))) throw error;
    return "kept";
  }
}

function removeOwnCopy(backup: string, logger: StructuredLogger, name: string): void {
  try {
    fs.rmSync(backup, { force: true });
  } catch (error) {
    logger.warn("persisted.upgrade.copy_left", { file: name, reason: codeOf(error) });
  }
}

/** What a log says of a thrown error: its code, never its message (see the file comment). */
function codeOf(error: unknown): string {
  return errorCode(error) ?? "unknown";
}

// ---------------------------------------------------------------------------
// rotateFile — shared implementation of size-based file rotation
//
// Extracted from the roll-over logic that `FileLogSink` used for gateway logs. The transcript
// jsonl also became append-only (compaction no longer deletes lines), so it needs the same
// size cap. Duplicating this sequence in two places would let a fix land in only one of them.
//
// Naming rule shared by every caller: `<path>.1` is the newest backup and a higher number is older.
// Logs cap the number of backups (`rotateFile`); the transcript is the user's conversation and keeps
// every backup (`rotateFileKeepingAll`, T-1541). Both keep the same names, so a transcript folder an
// older build rotated (`.1`, `.2`) is read in the right order without rewriting anything.
// ---------------------------------------------------------------------------

import fs from "node:fs";
import path from "node:path";
import { isNotFound } from "./errors.js";

const BACKUP_SUFFIX = /^[1-9][0-9]*$/;

function isFile(filePath: string): boolean {
  try {
    return fs.lstatSync(filePath).isFile();
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}

/**
 * Moves `<path>` to `<path>.1` after shifting each backup up one slot, and deletes nothing.
 *
 * Only the run of backups starting at `.1` is shifted; it stops at the first missing number, so every move
 * lands on a free slot and no existing backup is overwritten (one deleted by hand leaves a gap, and the
 * backups past it stay where they are). Does nothing when `<path>` does not exist. Does not swallow
 * exceptions, like `rotateFile`.
 */
export function rotateFileKeepingAll(filePath: string): void {
  if (!fs.existsSync(filePath)) return;
  let top = 0;
  while (isFile(`${filePath}.${top + 1}`)) top += 1;
  for (let i = top; i >= 1; i -= 1) fs.renameSync(`${filePath}.${i}`, `${filePath}.${i + 1}`);
  fs.renameSync(filePath, `${filePath}.1`);
}

/**
 * Every backup file of `<path>` (`<path>.<n>`, n a positive number without leading zeros), oldest first —
 * the highest number first. Found by listing the folder, so backups past a gap are included. A missing
 * folder has no backups.
 */
export function backupPathsOldestFirst(filePath: string): string[] {
  const dir = path.dirname(filePath);
  const prefix = `${path.basename(filePath)}.`;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (isNotFound(error)) return [];
    throw error;
  }
  const numbered: { n: number; file: string }[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.startsWith(prefix)) continue;
    const suffix = entry.name.slice(prefix.length);
    if (BACKUP_SUFFIX.test(suffix)) numbered.push({ n: Number(suffix), file: path.join(dir, entry.name) });
  }
  return numbered.sort((a, b) => b.n - a.n).map((backup) => backup.file);
}

/**
 * Moves `<path>` to `<path>.1` and shifts each existing backup back by one slot.
 * Deletes `<path>.<maxBackups>`, the oldest backup.
 *
 * Does nothing when the target file does not exist: a first rotation attempt, or a file
 * deleted from outside, has no reason to be treated as an error.
 *
 * Does not swallow exceptions. Callers handle them per their own policy (the log sink is fail-soft,
 * the transcript writer is fail-open).
 */
export function rotateFile(filePath: string, maxBackups: number): void {
  if (maxBackups >= 1) {
    const oldest = `${filePath}.${maxBackups}`;
    if (fs.existsSync(oldest)) fs.rmSync(oldest);
    for (let i = maxBackups - 1; i >= 1; i--) {
      const src = `${filePath}.${i}`;
      const dst = `${filePath}.${i + 1}`;
      if (fs.existsSync(src)) fs.renameSync(src, dst);
    }
  }
  if (!fs.existsSync(filePath)) return;
  if (maxBackups < 1) {
    // No backups configured: remove only the main file.
    fs.rmSync(filePath);
    return;
  }
  fs.renameSync(filePath, `${filePath}.1`);
}

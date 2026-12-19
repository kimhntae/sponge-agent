import fs from "node:fs";
import { isNotFound } from "./errors.js";

/**
 * Returns the names of the subfolders directly under `dir`, sorted by name. If `dir`
 * does not exist, returns an empty list (nothing has been written yet, which is normal).
 * Other I/O errors are not swallowed; they are thrown. Shared by the stores that scan
 * per-project state folders (`state/projects/*`).
 */
export function listSubdirectories(dir: string): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (isNotFound(error)) return [];
    throw error;
  }
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

/**
 * Returns the names of **files** (excluding folders) directly under `dir`. If `dir`
 * does not exist, returns an empty list. Called before and after a shell command to find
 * files newly created directly under a project folder (spec WM-03). Errors also yield
 * an empty list, because a failure must not block command execution.
 */
export function listFileNames(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => !entry.isDirectory())
      .map((entry) => entry.name);
  } catch (error) {
    // Missing or unreadable means nothing to report. Notifying is optional and must not block the command.
    void error;
    return [];
  }
}

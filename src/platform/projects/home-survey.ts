/**
 * platform/projects/home-survey.ts
 *
 * Walks a folder and lists what is in it — path, kind, size, modification time. This is the survey
 * the weekly structure review works from (spec WM-04); what the list means is decided in
 * `core/projects/structure-review.ts`.
 *
 * - **Read-only.** It calls `readdir` and `lstat` and nothing else.
 * - **Symbolic links are neither followed nor listed.** A link inside the project folder can point
 *   anywhere; following it would survey, and later let a plan name, files outside the folder. A
 *   link is also not a file the review may move. The same goes for sockets, FIFOs and devices —
 *   only regular files and folders are listed, and nothing is ever opened.
 * - **Dot names are skipped whole**, at every depth: `.git` alone can hold more entries than the cap.
 * - **Capped.** Past `maxEntries` the walk stops and says so; the caller derives nothing from a
 *   partial list (a file missing from it would look like a file that does not exist).
 *
 * A folder that cannot be read is skipped, not fatal: the review of one project must not fail
 * because of one unreadable subfolder.
 */
import fs from "node:fs";
import path from "node:path";
import type { HomeSurvey, SurveyEntry } from "../../core/projects/structure-review.js";
import { errorCode } from "../../contracts/errors.js";

export interface SurveyOptions {
  readonly maxEntries: number;
  /** Top-level folder names that are listed but not walked into (the skeleton folders). */
  readonly shallowTopLevel?: ReadonlySet<string>;
}

export function surveyHome(home: string, options: SurveyOptions): HomeSurvey {
  const entries: SurveyEntry[] = [];
  const queue: string[] = [""];
  while (queue.length > 0) {
    const relDir = queue.shift()!;
    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(path.join(home, relDir), { withFileTypes: true });
    } catch (error) {
      // Gone since it was listed, or not readable: skip this folder and go on.
      if (errorCode(error) !== undefined) continue;
      throw error;
    }
    dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const dirent of dirents) {
      if (dirent.name.startsWith(".")) continue;
      const isDir = dirent.isDirectory();
      if (!isDir && !dirent.isFile()) continue;
      const rel = relDir === "" ? dirent.name : `${relDir}/${dirent.name}`;
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(path.join(home, rel));
      } catch (error) {
        if (errorCode(error) !== undefined) continue;
        throw error;
      }
      // The listing and the stat are two calls; an entry replaced by a link in between is dropped.
      if (stat.isSymbolicLink() || (isDir ? !stat.isDirectory() : !stat.isFile())) continue;
      if (entries.length >= options.maxEntries) return { entries, truncated: true };
      entries.push({ path: rel, kind: isDir ? "dir" : "file", size: isDir ? 0 : stat.size, mtimeMs: stat.mtimeMs });
      if (isDir && !(relDir === "" && options.shallowTopLevel?.has(dirent.name))) queue.push(rel);
    }
  }
  return { entries, truncated: false };
}

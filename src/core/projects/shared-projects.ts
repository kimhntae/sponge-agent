/**
 * core/projects/shared-projects.ts
 *
 * The `<shared_projects>` block — the list of **other** projects that have a shared folder, placed right
 * below the shared zone section of the base prompt (`base-prompt.ts`). Pure function, no IO. The folders are
 * listed by `ProjectStore.listSharedProjects` and `ProjectStore.listSharedFolders`; which entries a session
 * gets is decided by `app/projects/project-context-service.ts`.
 *
 * ## Name, location, and the top-level folder names
 *
 * Nothing a project shared is injected — only where it is and the names of the folders directly under its
 * shared folder, one line per project (the same shape as `<available_skills>` and `<sponge_guide>`, which
 * give one line each). The agent opens the folder itself. The folder names are the only description, and
 * they come from inside the shared zone: reading anything from the other project's home (`STRUCTURE.md`
 * and the like) would cross spec PM-10. A folder name was written by another project, so it sits below
 * the usage sentence that says such text is material, not instructions, and it is cleaned to a single
 * line so it cannot add lines or tags to the block.
 *
 * ## Who gets it
 *
 * Sessions whose output reaches only the owner. A project name is information about the user, and a
 * third-party-input session can read none of these folders anyway (spec PM-10, PM-18).
 *
 * ## Order and size
 *
 * Projects are sorted by code point of the name (not locale-dependent), folder names the same way after
 * cleaning. The block sits in the stable part of the prompt, so the same set must always give the same
 * bytes or the prompt cache breaks on every turn. The caps (`SHARED_FOLDERS_MAX`,
 * `SHARED_FOLDER_NAME_MAX_CHARS`) keep the block bounded however many folders a project makes. It changes
 * when a project first shares something, adds or removes a top-level folder, or is deleted.
 */
import { xmlEscape } from "../text/xml-escape.js";

export interface SharedProjectEntry {
  readonly name: string;
  /** Absolute path of that project's shared folder — the agent reads it as is. */
  readonly location: string;
  /**
   * Names of the folders directly under that shared folder, raw as listed on disk. Cleaning, order and
   * caps are applied here. Absent or empty: the entry has no folders line.
   */
  readonly folders?: readonly string[] | undefined;
}

/** At most this many folder names per project; the rest is shown as a count (`+N`). */
export const SHARED_FOLDERS_MAX = 8;
/** Longest folder name shown, in code points, the ellipsis included. */
export const SHARED_FOLDER_NAME_MAX_CHARS = 40;
const ELLIPSIS = "…";
// Whitespace and control characters (C0, DEL, C1, line and paragraph separators) collapse to one space.
// eslint-disable-next-line no-control-regex
const WHITESPACE_OR_CONTROL = /[\s\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;

function byCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** One display name, or `undefined` when the folder is hidden or nothing is left after cleaning. */
function cleanFolderName(raw: string): string | undefined {
  const oneLine = raw.replace(WHITESPACE_OR_CONTROL, " ").trim();
  // Hidden folders (`.git`, `.cache`) are tooling, not something the project offers.
  if (oneLine === "" || oneLine.startsWith(".")) return undefined;
  const points = Array.from(oneLine);
  if (points.length <= SHARED_FOLDER_NAME_MAX_CHARS) return oneLine;
  return points.slice(0, SHARED_FOLDER_NAME_MAX_CHARS - 1).join("") + ELLIPSIS;
}

/**
 * The folders line's text, or `undefined` when no folder survives cleaning. Names that clean to the same
 * text are shown once. Truncation happens before escaping, so an escaped entity is never cut in half.
 */
function folderLine(folders: readonly string[] | undefined): string | undefined {
  if (!folders || folders.length === 0) return undefined;
  const cleaned = [
    ...new Set(folders.map(cleanFolderName).filter((name): name is string => name !== undefined)),
  ].sort(byCodePoint);
  if (cleaned.length === 0) return undefined;
  const shown = cleaned.slice(0, SHARED_FOLDERS_MAX).map(xmlEscape);
  const rest = cleaned.length - shown.length;
  return (rest > 0 ? [...shown, `+${rest}`] : shown).join(", ");
}

/**
 * The `<shared_projects>` block. Returns an empty string for an empty list — no empty block is emitted.
 * `usage` is the block's fixed sentence, read from `prompts/shared-projects-usage.md`.
 */
export function renderSharedProjects(entries: readonly SharedProjectEntry[], usage: string): string {
  if (entries.length === 0) return "";
  const sorted = [...entries].sort((a, b) => byCodePoint(a.name, b.name));
  const inner = sorted
    .map((entry) => {
      const parts = [
        `    <name>${xmlEscape(entry.name)}</name>`,
        `    <location>${xmlEscape(entry.location)}</location>`,
      ];
      const folders = folderLine(entry.folders);
      if (folders !== undefined) parts.push(`    <folders>${folders}</folders>`);
      return `  <project>\n${parts.join("\n")}\n  </project>`;
    })
    .join("\n");
  return `<shared_projects>\n  <usage>${usage}</usage>\n${inner}\n</shared_projects>`;
}

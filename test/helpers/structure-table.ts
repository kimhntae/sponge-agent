/**
 * A `STRUCTURE.md` whose project-folder table already lists these folders (no descriptions).
 *
 * Production only writes the empty table (`renderStructureMd()`); tests that need rows add them with the
 * same row edit the structure review uses (`applyStructureRows`), so the row format has one source.
 * Folders beyond the table cap are not written.
 */
import { applyStructureRows, renderStructureMd } from "../../src/core/projects/structure-doc.js";

export function structureMdWith(folders: readonly string[]): string {
  return applyStructureRows(
    renderStructureMd(),
    folders.map((folder) => ({ action: "add" as const, folder })),
  ).content;
}

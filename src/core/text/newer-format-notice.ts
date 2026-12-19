/**
 * core/text/newer-format-notice.ts — What the owner is told about the files kept read-only because of their
 * format (`platform/config/newer-format-files.ts`).
 *
 * One wording for every place that tells it: the start notice on the channels, `sponge gateway status`, the lines
 * `sponge chat` prints before its screen, and `sponge doctor` (T-1760). The words are in
 * `contracts/copy/<locale>/gateway.json`; this file only binds them. It is not a facade of its own (a
 * `*-text.ts` file): the namespace is `gateway-text.ts`'s, and like `json-syntax-error.ts` this is one pure rendering
 * more than one facade uses.
 */
import type { Locale } from "../../contracts/config/locale.js";
import { CATALOGS } from "../../contracts/copy/catalogs.js";
import type { NewerFileConsequence, NewerFormat } from "../../contracts/persisted-format.js";
import { fillTemplate } from "../../core/text/template.js";

/** A file to name: its path alone, or with what it means and why it is read-only (only the kind is used). */
export type NewerFormatTextFile =
  | string
  | {
      readonly path: string;
      readonly consequence?: NewerFileConsequence;
      readonly newer?: { readonly kind: NewerFormat["kind"] };
    };

/**
 * Files kept read-only, not moved (T-1542). One line per file path under the lead sentence; a file whose read-only
 * state means more than unsaved changes says so on its line (the skill approval record turns every skill of its
 * project off — T-1616).
 *
 * Two groups (T-1737): a file of a higher version was written by a newer build, but a file whose only mismatch is
 * fields this build does not know (`kind: "fields"`) may as well be a hand edit, so it goes under its own lead
 * that does not say which. Version files first; the groups are joined by a blank line. A file given without its
 * kind is a version file.
 *
 * A third group (T-1732): an older file the start-time upgrade could not move forward (`kind: "older"`) is not a
 * newer build's, so it is not told "upgrade again"; its lead says it is kept as it is and points to the log for
 * why. It comes last.
 */
export function newerFormatFilesText(locale: Locale, files: Iterable<NewerFormatTextFile>): string {
  const c = CATALOGS[locale].gateway;
  const versionLines: string[] = [];
  const fieldsLines: string[] = [];
  const olderLines: string[] = [];
  for (const file of files) {
    if (typeof file === "string") {
      versionLines.push(`- ${file}`);
      continue;
    }
    const line = file.consequence === "project_skills_off" ? `- ${file.path}${c.newerFormatSkillsOff}` : `- ${file.path}`;
    const kind = file.newer?.kind;
    (kind === "fields" ? fieldsLines : kind === "older" ? olderLines : versionLines).push(line);
  }
  const groups: string[] = [];
  if (versionLines.length > 0) {
    groups.push(fillTemplate(c.newerFormatFiles, { count: String(versionLines.length), files: versionLines.join("\n") }));
  }
  if (fieldsLines.length > 0) {
    groups.push(fillTemplate(c.unknownFieldsFiles, { count: String(fieldsLines.length), files: fieldsLines.join("\n") }));
  }
  if (olderLines.length > 0) {
    groups.push(fillTemplate(c.olderFormatFiles, { count: String(olderLines.length), files: olderLines.join("\n") }));
  }
  return groups.join("\n\n");
}

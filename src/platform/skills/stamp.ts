import fs from "node:fs";
import path from "node:path";
import type { SkillApprovalsLocator } from "../../contracts/skills/approval.js";

/**
 * Change stamp of the skill tiers — the key of the skill-list cache (T-1184).
 *
 * It stats, never reads: each tier folder, every direct child folder, each child's `SKILL.md`, and (project
 * tier) the approval record. A skill added or removed moves its tier folder's mtime, an edit moves the
 * `SKILL.md` mtime, an approval moves the project's approval record (in its state folder) — whichever way the
 * change was made (file tool, bash,
 * an outside editor, `/skills approve`). A missing path stamps as `-` so its appearance changes the stamp too.
 * The scan itself still decides which of these folders are skills; the stamp only has to move whenever
 * the scan's input could have moved.
 */
export async function statSkillsStamp(options: {
  bundledSkillsDir: string;
  userSkillsDir: string;
  projectSkillsDir?: string | undefined;
  /** Where the project tier's approval record is — the same locator the loader reads it through. */
  approvalsFileFor: SkillApprovalsLocator;
}): Promise<string> {
  const tiers: Array<[string, { record: string | undefined } | null]> = [
    [options.bundledSkillsDir, null],
    [options.userSkillsDir, null],
  ];
  if (options.projectSkillsDir) {
    tiers.push([options.projectSkillsDir, { record: options.approvalsFileFor(options.projectSkillsDir) }]);
  }
  const parts: string[] = [];
  for (const [dir, approval] of tiers) {
    parts.push(`${dir}=${await stampOf(dir)}`);
    // A folder with no record place stamps its record as absent; the scan then loads no project skill either.
    if (approval) parts.push(`approval=${approval.record === undefined ? "-" : await stampOf(approval.record)}`);
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      // A missing or unreadable tier folder is already stamped `-` above; nothing below it to stat.
      continue;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.name.startsWith(".") || !(entry.isDirectory() || entry.isSymbolicLink())) continue;
      const skillDir = path.join(dir, entry.name);
      parts.push(`${entry.name}:${await stampOf(skillDir)}:${await stampOf(path.join(skillDir, "SKILL.md"))}`);
    }
  }
  return parts.join("|");
}

async function stampOf(target: string): Promise<string> {
  try {
    const stat = await fs.promises.stat(target);
    return `${stat.mtimeMs}/${stat.size}`;
  } catch {
    // Absent path: the stamp records the absence itself.
    return "-";
  }
}

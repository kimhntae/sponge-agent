/**
 * core/skills/read-only-skills.ts
 *
 * Which catalog skills the skill lists (CLI `/skills list`, Telegram `/skills`) show as read-only lines.
 *
 * The lists build their project lines from the project tier (active, needs re-approval, drafts), which is
 * what `/skills` can approve or delete. The model also uses shared and bundled skills, so a project with
 * only those used to read "no active skills" while the model ran them (T-287). The catalog already holds
 * the loader's verdict (gating, one entry per name with the project tier winning), so the read-only lines
 * are the catalog entries from the other tiers, not a second scan of their folders.
 *
 * One function for both channels: what a list shows is the command's meaning, and the two lists drifted
 * before when each added a rule on its own. An entry with no known tier (the field is absent) is left
 * out, so a project skill is never shown twice.
 */
import type { SkillCatalogSource } from "../../contracts/skills/draft-admin.js";

export type ReadOnlySkillSource = Exclude<SkillCatalogSource, "project">;

export type ReadOnlySkill = {
  readonly name: string;
  readonly source: ReadOnlySkillSource;
};

/** The shared and bundled entries of a catalog, in catalog order. */
export function readOnlySkills(
  catalog: readonly { readonly name: string; readonly source?: string }[],
): ReadOnlySkill[] {
  const out: ReadOnlySkill[] = [];
  for (const item of catalog) {
    if (item.source === "user" || item.source === "bundled") out.push({ name: item.name, source: item.source });
  }
  return out;
}

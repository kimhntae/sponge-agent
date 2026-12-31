/**
 * core/skills/unmet-skill-lines.ts
 *
 * The skill list's lines for the project and shared skills that are not used because a requirement is missing. The
 * loader leaves them out without a word, so the list used to show such a project skill as in use and a shared one not
 * at all. One place for the CLI and Telegram, as with the bundled skills' lines (`builtin-skill-report.ts`).
 * Pure; the words are `ownerCommandText().skills`.
 */
import type { BuiltinSkillItem } from "../../contracts/skills/builtin-admin.js";
import type { UnmetSkill } from "../../contracts/skills/draft-admin.js";
import { approvalLine } from "../security/approval-display.js";
import { missingText, type MissingNamesText } from "./builtin-skill-report.js";

export type UnmetSkillText = MissingNamesText & {
  readonly listUnmet: (shared: boolean, name: string, missing: string) => string;
};

export type UnmetSkillLines = {
  /**
   * Active project skill → the line that takes the place of its `✓` line. The list does not count these as active. A
   * skill the approval record keeps off is left out: its own line comes first, as approving is the first step.
   */
  readonly project: ReadonlyMap<string, string>;
  /** Lines to add for shared skills; one that replaces a bundled skill is left out, as that skill's line says the same. */
  readonly shared: readonly string[];
};

export function unmetSkillLines(
  list: {
    readonly active: readonly string[];
    /** Active skills the approval record keeps off. */
    readonly blocked: ReadonlySet<string>;
    readonly unmet: readonly UnmetSkill[];
    readonly builtin: readonly BuiltinSkillItem[];
  },
  text: UnmetSkillText,
): UnmetSkillLines {
  const lineOf = (skill: UnmetSkill): string =>
    text.listUnmet(skill.source === "user", approvalLine(skill.name), missingText(skill, text) ?? "");
  const saidByBuiltin = new Set(
    list.builtin.filter((b) => b.shadowedBy === "user" && b.shadowUnmet !== undefined).map((b) => b.name),
  );
  const inUse = new Set(list.active.filter((name) => !list.blocked.has(name)));
  return {
    project: new Map(
      list.unmet.filter((s) => s.source === "project" && inUse.has(s.name)).map((s) => [s.name, lineOf(s)]),
    ),
    shared: list.unmet.filter((s) => s.source === "user" && !saidByBuiltin.has(s.name)).map(lineOf),
  };
}

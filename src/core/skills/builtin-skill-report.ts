/**
 * core/skills/builtin-skill-report.ts
 *
 * What the owner is told about a bundled skill's state: the answer to `/skills on|off`, and the list lines of the ones
 * that are not in use. One place for the CLI and Telegram, because what a switch leaves out (a missing requirement, a
 * skill of the same name that stays, the web-access caution) is the command's meaning, not a channel's display.
 * Pure; the words are `ownerCommandText().skills.builtin`.
 */
import type { BuiltinSkillItem } from "../../contracts/skills/builtin-admin.js";
import type { OwnerCommandText } from "../commands/owner-command-text.js";
import { approvalLine } from "../security/approval-display.js";
import { turnOffCaution } from "./builtin-skills.js";

export type BuiltinSkillText = OwnerCommandText["skills"]["builtin"];

/** The line of a bundled skill the model does not have, or nothing for one it has or that another tier replaces. */
export function builtinStateLine(skill: BuiltinSkillItem, text: BuiltinSkillText): string[] {
  const missing = missingText(skill, text);
  const name = approvalLine(skill.name);
  if (!skill.enabled) return [text.listBuiltinOff(name) + (missing === undefined ? "" : ` — ${missing}`)];
  return missing === undefined || skill.shadowedBy !== undefined ? [] : [text.listBuiltinUnmet(name, missing)];
}

/** What a bundled skill lacks, as one phrase; `undefined` when it lacks nothing. */
export function missingText(skill: Partial<BuiltinSkillItem>, text: BuiltinSkillText): string | undefined {
  const parts = [
    ...(skill.missingBins?.length ? [text.missingBins(skill.missingBins.join(", "))] : []),
    ...(skill.missingEnvs?.length ? [text.missingEnvs(skill.missingEnvs.join(", "))] : []),
  ];
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

/**
 * Output of `/skills on|off`. The change line, then what the owner would otherwise be surprised by: a skill that is on
 * but still lacks a requirement, a skill of the same name from another tier that the switch does not touch, and the
 * caution for a skill whose absence matters (`turnOffCaution`). `answer` is absent when the reply had no readable state.
 */
export function formatSkillSwitched(
  name: string,
  enabled: boolean,
  answer: (Partial<BuiltinSkillItem> & { readonly changed: boolean }) | undefined,
  text: BuiltinSkillText,
): string {
  const unchanged = answer?.changed === false;
  const lines = [
    enabled
      ? unchanged ? text.alreadyOn(name) : text.turnedOn(name)
      : unchanged ? text.alreadyOff(name) : text.turnedOff(name),
  ];
  const missing = answer && missingText(answer, text);
  if (enabled && missing !== undefined) lines.push(text.onButUnmet(missing));
  if (answer?.shadowedBy !== undefined) lines.push(text.switchShadowed(answer.shadowedBy === "user", name));
  if (!enabled && turnOffCaution(name) === "web_access") lines.push(text.cautionWebAccess);
  return lines.join("\n");
}

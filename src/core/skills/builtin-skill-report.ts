/**
 * core/skills/builtin-skill-report.ts
 *
 * What the owner is told about a bundled skill's state: the answer to `/skills on|off`, and the list lines of the ones
 * that are not in use. One place for the CLI and Telegram, because what a switch leaves out (a missing requirement, a
 * skill of the same name that stays, the web-access caution) is the command's meaning, not a channel's display.
 * Pure; the words are `ownerCommandText().skills.builtin`.
 */
import type { BuiltinSkillItem, MissingNames } from "../../contracts/skills/builtin-admin.js";
import type { UnusedBuiltinState } from "../../contracts/skills/draft-admin.js";
import type { OwnerCommandText } from "../commands/owner-command-text.js";
import { approvalLine } from "../security/approval-display.js";
import { turnOffCaution } from "./builtin-skills.js";

export type BuiltinSkillText = OwnerCommandText["skills"]["builtin"];
export type MissingNamesText = Pick<BuiltinSkillText, "missingBins" | "missingEnvs">;

/**
 * Whether the skill list shows this bundled skill as not in use: turned off, lacking a requirement while no other
 * tier replaces it, or replaced by a skill that lacks one. `/skills show` reads by the same verdict, so a name the list
 * shows can be read.
 */
export function listedAsUnused(skill: BuiltinSkillItem): boolean {
  const lacking = skill.missingBins.length > 0 || skill.missingEnvs.length > 0;
  return !skill.enabled || skill.shadowUnmet !== undefined || (lacking && skill.shadowedBy === undefined);
}

/** What `/skills show` says above the source of a skill that is not in use, whichever tier it is from: that it is not, and why. */
export function unusedBuiltinLines(name: string, state: UnusedBuiltinState, text: BuiltinSkillText): string[] {
  const missing = missingText(state, text);
  return [
    ...(state.enabled ? [] : [text.showOff(approvalLine(name))]),
    ...(missing === undefined ? [] : [text.onButUnmet(missing)]),
  ];
}

/**
 * The lines of a bundled skill the model does not have, or nothing for a name it has. When the skill replacing it lacks
 * a requirement, that one's line is what matters: neither turning the bundled one on nor filling in what the bundled
 * one lacks would bring the name back.
 */
export function builtinStateLine(skill: BuiltinSkillItem, text: BuiltinSkillText): string[] {
  if (!listedAsUnused(skill)) return [];
  const missing = missingText(skill, text);
  const name = approvalLine(skill.name);
  const shadow = shadowUnmetText(skill, text);
  const shadowLine = shadow === undefined ? [] : [text.listShadowUnmet(shadow.shared, name, shadow.missing)];
  if (!skill.enabled) return [text.listBuiltinOff(name) + (missing === undefined ? "" : ` — ${missing}`), ...shadowLine];
  if (shadow !== undefined) return shadowLine;
  return missing === undefined ? [] : [text.listBuiltinUnmet(name, missing)];
}

/** The replacing skill's tier and what it lacks; `undefined` when nothing replaces the bundled one or that one is used. */
function shadowUnmetText(
  skill: Partial<BuiltinSkillItem>,
  text: BuiltinSkillText,
): { readonly shared: boolean; readonly missing: string } | undefined {
  const missing = skill.shadowUnmet && missingText(skill.shadowUnmet, text);
  return missing === undefined ? undefined : { shared: skill.shadowedBy === "user", missing };
}

/**
 * What a skill lacks, as one phrase; `undefined` when it lacks nothing. The names come from a SKILL.md the model may
 * have written, so each stays on the line with nothing hidden, as the skill names do (T-2043).
 */
export function missingText(skill: Partial<MissingNames>, text: MissingNamesText): string | undefined {
  const parts = [
    ...(skill.missingBins?.length ? [text.missingBins(skill.missingBins.map(approvalLine).join(", "))] : []),
    ...(skill.missingEnvs?.length ? [text.missingEnvs(skill.missingEnvs.map(approvalLine).join(", "))] : []),
  ];
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

/**
 * Output of `/skills on|off`. The change line, then what the owner would otherwise be surprised by: a skill that is on
 * but still lacks a requirement, a skill of the same name from another tier that the switch does not touch (used, or
 * itself lacking a requirement — then only what that one lacks is named), and the caution for a skill whose absence matters (`turnOffCaution`). `answer` is absent when the reply had no readable state.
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
  const shadow = answer && shadowUnmetText(answer, text);
  if (enabled && missing !== undefined && shadow === undefined) lines.push(text.onButUnmet(missing));
  if (shadow !== undefined) lines.push(text.switchShadowUnmet(shadow.shared, name, shadow.missing));
  else if (answer?.shadowedBy !== undefined) lines.push(text.switchShadowed(answer.shadowedBy === "user", name));
  if (!enabled && turnOffCaution(name) === "web_access") lines.push(text.cautionWebAccess);
  return lines.join("\n");
}

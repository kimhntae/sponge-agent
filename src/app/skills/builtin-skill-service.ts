/**
 * app/skills/builtin-skill-service.ts
 *
 * Lists the bundled skills with their state and turns them on and off (`BuiltinSkillAdmin`).
 *
 * The list is built from the bundled folder itself, before the eligibility gate: the gate's result no longer holds a
 * skill that is off, lacks a requirement or is replaced by another tier, and those are the ones whose reason the owner
 * needs. Whether a skill is really used stays the loader's verdict (`SkillLoader.selectEligible`).
 */
import type { BuiltinSkillAdmin, BuiltinSkillItem, BuiltinSkillSwitched } from "../../contracts/skills/builtin-admin.js";
import type { SkillServiceResult } from "../../contracts/skills/draft-admin.js";
import type { SkillEntry } from "../../contracts/skills/types.js";
import { bareToolName, renderToolNames } from "../../core/tools/tool-name-placeholder.js";
import { getMissingBins, getMissingEnvs } from "../../platform/skills/gate.js";
import type { SkillLoader } from "../../platform/skills/loader.js";

export type BuiltinSkillServiceOptions = {
  readonly loader: Pick<SkillLoader, "scanBundled" | "scanSkills" | "isSkillTurnedOff">;
  /** Session key → its project's skills folder. Without one only the shared tier can replace a bundled skill. */
  readonly skillsRootFor: (sessionKey: string) => string | undefined;
  /** The same source the loaders read, so the list cannot disagree with what the model sees. */
  readonly disabledSkills: () => Promise<ReadonlySet<string>>;
  /** Saves one switch in the config file (`saveSkillEnabled`). */
  readonly saveEnabled: (name: string, enabled: boolean) => Promise<{ readonly changed: boolean }>;
};

export class BuiltinSkillService implements BuiltinSkillAdmin {
  constructor(private readonly options: BuiltinSkillServiceOptions) {}

  async list(sessionKey: string): Promise<readonly BuiltinSkillItem[]> {
    const { loader, skillsRootFor, disabledSkills } = this.options;
    const projectSkillsDir = skillsRootFor(sessionKey);
    const bundled = await loader.scanBundled();
    const used = new Map(
      (await loader.scanSkills(projectSkillsDir ? { projectSkillsDir } : undefined)).map((s) => [s.name, s.source]),
    );
    const disabled = await disabledSkills();
    return bundled.map((skill) => itemOf(skill, !disabled.has(skill.name), used.get(skill.name)));
  }

  isTurnedOff(sessionKey: string, name: string): Promise<boolean> {
    const projectSkillsDir = this.options.skillsRootFor(sessionKey);
    return this.options.loader.isSkillTurnedOff(name, projectSkillsDir ? { projectSkillsDir } : undefined);
  }

  async setEnabled(
    sessionKey: string,
    name: string,
    enabled: boolean,
  ): Promise<SkillServiceResult<BuiltinSkillSwitched>> {
    const shipped = (await this.options.loader.scanBundled()).some((skill) => skill.name === name);
    // A name left in the list by another version can be taken out, but no unknown name is ever put in.
    const removable = enabled && (await this.options.disabledSkills()).has(name);
    if (!shipped && !removable) return { ok: false, error: { kind: "not_builtin" } };
    const { changed } = await this.options.saveEnabled(name, enabled);
    const item = (await this.list(sessionKey)).find((skill) => skill.name === name);
    return { ok: true, value: { ...item, name, enabled, changed } };
  }
}

function itemOf(skill: SkillEntry, enabled: boolean, usedFrom: SkillEntry["source"] | undefined): BuiltinSkillItem {
  return {
    name: skill.name,
    ...(skill.description ? { description: renderToolNames(skill.description, bareToolName) } : {}),
    enabled,
    missingBins: getMissingBins(skill.metadata),
    missingEnvs: getMissingEnvs(skill.metadata),
    ...(usedFrom !== undefined && usedFrom !== "bundled" ? { shadowedBy: usedFrom } : {}),
  };
}

/**
 * app/skills/builtin-skill-service.ts
 *
 * Lists the bundled skills with their state and turns them on and off (`BuiltinSkillAdmin`).
 *
 * The list is built from the bundled folder itself, before the eligibility gate: the gate's result no longer holds a
 * skill that is off, lacks a requirement or is replaced by another tier, and those are the ones whose reason the owner
 * needs. Whether a skill is really used stays the loader's verdict (`SkillLoader.selectEligible`).
 */
import type {
  BuiltinSkillAdmin,
  BuiltinSkillItem,
  BuiltinSkillSwitched,
  UnusedBuiltin,
} from "../../contracts/skills/builtin-admin.js";
import type { SkillServiceResult } from "../../contracts/skills/draft-admin.js";
import type { SkillEntry } from "../../contracts/skills/types.js";
import { listedAsUnused } from "../../core/skills/builtin-skill-report.js";
import { bareToolName, renderToolNames } from "../../core/tools/tool-name-placeholder.js";
import { getMissingNames } from "../../platform/skills/gate.js";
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
    const bundled = await this.options.loader.scanBundled();
    const winners = new Map((await this.winners(sessionKey)).map((skill) => [skill.name, skill]));
    const disabled = await this.options.disabledSkills();
    return bundled.map((skill) => itemOf(skill, !disabled.has(skill.name), winners.get(skill.name)));
  }

  async unused(sessionKey: string, name: string): Promise<UnusedBuiltin | undefined> {
    const item = (await this.list(sessionKey)).find((skill) => skill.name === name);
    if (item === undefined || !listedAsUnused(item)) return undefined;
    if (item.shadowUnmet !== undefined) {
      const shared = (await this.winners(sessionKey)).find((skill) => skill.name === name && skill.source === "user");
      return shared && { dirPath: shared.dirPath, tier: "user", state: { enabled: true, ...item.shadowUnmet } };
    }
    const entry = (await this.options.loader.scanBundled()).find((skill) => skill.name === name);
    if (entry === undefined) return undefined;
    const { enabled, missingBins, missingEnvs } = item;
    return { dirPath: entry.dirPath, tier: "bundled", state: { enabled, missingBins, missingEnvs } };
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

  /** The skill each name means in this session, before the eligibility gate. */
  private winners(sessionKey: string): Promise<SkillEntry[]> {
    const projectSkillsDir = this.options.skillsRootFor(sessionKey);
    return this.options.loader.scanSkills(projectSkillsDir ? { projectSkillsDir } : undefined);
  }
}

function itemOf(skill: SkillEntry, enabled: boolean, winner: SkillEntry | undefined): BuiltinSkillItem {
  return {
    name: skill.name,
    ...(skill.description ? { description: renderToolNames(skill.description, bareToolName) } : {}),
    enabled,
    ...getMissingNames(skill.metadata),
    ...(winner === undefined ? {} : shadowOf(winner)),
  };
}

function shadowOf({ source, metadata }: SkillEntry): Pick<BuiltinSkillItem, "shadowedBy" | "shadowUnmet"> {
  if (source === "bundled") return {};
  const missing = getMissingNames(metadata);
  const usable = missing.missingBins.length + missing.missingEnvs.length === 0;
  return usable ? { shadowedBy: source } : { shadowedBy: source, shadowUnmet: missing };
}

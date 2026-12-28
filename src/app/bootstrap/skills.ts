import { SkillLoader } from "../../platform/skills/loader.js";
import { renderAvailableSkills, SKILL_LIST_WARN_CHARS, skillListChars } from "../../core/skills/available-skills.js";
import { getDefaultUserSkillsDir } from "../../platform/config/default-paths.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import type { InjectionScanConfig } from "../../contracts/security/content-scan.js";
import { statSkillsStamp } from "../../platform/skills/stamp.js";
import type { SkillEntry } from "../../contracts/skills/types.js";
import type { SkillsPromptSource } from "../projects/project-context-service.js";
import type { SkillApprovalsLocator } from "../../contracts/skills/approval.js";

/**
 * The shared skill loader that `skill_view` and the `skills.*` RPCs read through. It scans nothing at
 * boot: the loader keeps no cache, so every call rescans the disk, and a boot scan would only repeat
 * the warnings the per-run scan (`createSkillsPromptSource`) already logs.
 * System prompt injection is not done here: per-run assembly is handled by
 * ProjectContextService (loop B) (Goal 1, static assembly was abolished).
 *
 * **The project tier is not pinned here.** The gateway serves several projects at once, so
 * there is no "current project" at boot time. This instance scans only the bundled and user
 * tiers. Each session's project tier is passed by tools such as `skill_view` at call time as a
 * `projectSkillsDir` override (`skillsRoot` of `createSkillViewTool`).
 * Previously `path.join(process.cwd(), "skills")` was passed, which made the "project" tier rescan
 * the same path as bundledSkillsDir. Whenever the gateway ran from the repo root, that path equaled
 * bundledSkillsDir, so real project skills were never scanned. This was the cause of `skill_view`
 * answering "Unknown skill" for existing skills.
 *
 * `injectionScan` must match the config passed to `createSkillsPromptSource`, because this loader
 * is the scan basis for `skill_view` and `skills.*`. If omitted, scanning stays on. `disabledSkills` (the bundled
 * skills the owner turned off) must be the same source for the same reason: a skill turned off in only one of the two
 * loaders would be missing from the list and still readable, or the other way around.
 */
export function createSkillLoader(
  bundledSkillsDir: string,
  approvalsFileFor: SkillApprovalsLocator,
  logger: StructuredLogger,
  injectionScan?: InjectionScanConfig,
  disabledSkills?: () => Promise<ReadonlySet<string>>,
): SkillLoader {
  return new SkillLoader({
    bundledSkillsDir,
    userSkillsDir: getDefaultUserSkillsDir(),
    approvalsFileFor,
    logger: logger.child({ component: "skills" }),
    ...(injectionScan ? { injectionScan } : {}),
    ...(disabledSkills ? { disabledSkills } : {}),
  });
}

/**
 * The source of the skill metadata prompt injected into `ProjectContextService`.
 *
 * Two layers (T-1222). The **scan** (folder reads, frontmatter, approval record, content scan) is cached per
 * project skill folder and reused while the change stamp (`statSkillsStamp`, stat only) is unchanged — that is
 * the expensive half (T-1184). The **eligibility** gate (the owner's switches, `requires.bins` on PATH, `requires.env`) and the
 * rendering run on every call, because no stamp can see a program being installed or a variable being set.
 * The cache lives in this closure, which the assembly code creates once.
 * If `injectionScan` is omitted, scanning stays on.
 */
export function createSkillsPromptSource(options: {
  bundledSkillsDir: string;
  /** The block's fixed sentence (`prompts/skills-usage.md`). */
  usage: string;
  userSkillsDir: string;
  /** Where a project skills folder's approval record is — shared by the scan and the stamp. */
  approvalsFileFor: SkillApprovalsLocator;
  logger: StructuredLogger;
  injectionScan?: InjectionScanConfig;
  /** The bundled skills the owner turned off — the same source as the shared loader's (`createSkillLoader`). */
  disabledSkills?: () => Promise<ReadonlySet<string>>;
}): SkillsPromptSource {
  const scans = new Map<string, { stamp: string; entries: SkillEntry[] }>();
  // The size last warned about, per project folder: this runs every turn, so an unchanged list warns once.
  const warnedSizes = new Map<string, number>();
  return async (projectSkillsDir) => {
    const loader = new SkillLoader({
      bundledSkillsDir: options.bundledSkillsDir,
      userSkillsDir: options.userSkillsDir,
      ...(projectSkillsDir ? { projectSkillsDir } : {}),
      approvalsFileFor: options.approvalsFileFor,
      logger: options.logger,
      ...(options.injectionScan ? { injectionScan: options.injectionScan } : {}),
      ...(options.disabledSkills ? { disabledSkills: options.disabledSkills } : {}),
    });
    // Stamp before scan: a change landing mid-scan leaves an older stamp, so the next turn rescans.
    const stamp = await statSkillsStamp({
      bundledSkillsDir: options.bundledSkillsDir,
      userSkillsDir: options.userSkillsDir,
      projectSkillsDir,
      approvalsFileFor: options.approvalsFileFor,
    });
    const key = projectSkillsDir ?? "__none__";
    let cached = scans.get(key);
    if (!cached || cached.stamp !== stamp) {
      cached = { stamp, entries: await loader.scanSkills() };
      scans.set(key, cached);
    }
    const eligible = await loader.selectEligible(cached.entries);
    const block = renderAvailableSkills(eligible, options.usage);
    const chars = block === undefined ? 0 : skillListChars(block);
    if (chars <= SKILL_LIST_WARN_CHARS) warnedSizes.delete(key);
    else if (warnedSizes.get(key) !== chars) {
      warnedSizes.set(key, chars);
      options.logger.warn("skills.list.over_budget", {
        chars,
        limit: SKILL_LIST_WARN_CHARS,
        count: eligible.length,
        ...(projectSkillsDir ? { projectSkillsDir } : {}),
      });
    }
    return block;
  };
}

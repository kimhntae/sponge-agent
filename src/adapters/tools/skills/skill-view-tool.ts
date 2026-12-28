/**
 * adapters/tools/skills/skill-view-tool.ts
 *
 * This tool loads a skill's body into the context.
 *
 * **Why `skill_view`**: this tool does not *execute* a skill. Skills are instructions, not capabilities,
 * and side effects come from bash and file tools.
 * (The name also clashed with Claude Code's native `Skill`, which produced `Unknown skill`,
 * and that is where this work started.)
 *
 * **Lazy-load contract**: only the catalog (name and description) is in the system prompt; the body and its folder
 * enter the context only when this tool is called. The contract in `loader.ts` still holds: the number of
 * skills must not affect the session-start context size.
 *
 * The returned body passes through the `sanitizeToolResult` funnel in `_common/tool-executor.ts`, so
 * **injection scanning also runs when the body is delivered** (one load-time check becomes two).
 */
import { MODEL_COPY } from "../../../contracts/model-copy/catalog.js";
import { SkillViewInputSchema } from "../../../contracts/skills/skill-tool-input.js";
import type { Tool } from "../../../contracts/tools/registry.js";
import { defineTool, implementTool, toolFailure, type ToolInput } from "../define-tool.js";
import type { SkillLoader } from "../../../platform/skills/loader.js";
import type { SkillEntry } from "../../../contracts/skills/types.js";
import { fillTemplate } from "../../../core/text/template.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { turnedOffNotice, unlistedSkillNotice, type SkillApprovalStore } from "./unlisted-skill.js";

export const SKILL_VIEW_TOOL = defineTool("skill_view", MODEL_COPY.tools.skill_view, SkillViewInputSchema, {
  mutates: false,
  shapesLaterSessions: false,
  schedules: false,
  readsOwnerRecords: false,
  administersProjects: false,
  opensSites: false,
  ingestsExternal: false,
  declaresPaths: false,
  probeRunsReal: false,
  sendsFiles: false,
  onlyOnChannel: null,
});

/**
 * @param skillsRoot The session's project skill root (`~/.sponge/projects/<id>/skills/`). `skillLoader`
 * is a single instance created at boot and shared by several projects, so it cannot be trusted to
 * hold its own `projectSkillsDir`, so every call must pass this value to see the session's skills.
 * @param approvalStore Where active folders and drafts are read from; without it every unlisted name is `Unknown skill`.
 */
export function createSkillViewTool(
  skillLoader: SkillLoader,
  skillsRoot?: string,
  logger?: StructuredLogger,
  approvalStore?: SkillApprovalStore,
): Tool {
  /** The skill for this call; a missing one is a failed call (T-1255). Shared by the chat and pre-check paths. */
  async function view(parsed: ToolInput<typeof SKILL_VIEW_TOOL>): Promise<SkillEntry> {
    const skill = await skillLoader.findEligibleSkill(parsed.name, {
      projectSkillsDir: skillsRoot,
    });
    if (!skill) {
      // Missing and gated-out are **not distinguished in the response** — distinguishing them would expose
      // whether the skill exists at all. Only the log records the distinction needed for diagnosis.
      // An unapproved folder or a pending draft is the owner's own file and the owner can act on it, so it
      // gets `skill_status`'s sentence — as a failure, since there is no body (T-1303). So does a bundled skill the
      // owner turned off.
      logger?.info("tool.skill_view.not_found", { requested: parsed.name });
      const off = await turnedOffNotice(skillLoader, skillsRoot, parsed.name);
      if (off !== undefined) throw toolFailure(off);
      if (approvalStore && skillsRoot) {
        const { sentence } = unlistedSkillNotice(approvalStore, skillsRoot, parsed.name);
        if (sentence !== undefined) throw toolFailure(sentence);
      }
      throw toolFailure(`Unknown skill: ${parsed.name}`);
    }

    logger?.info("tool.skill_view.loaded", {
      skill: skill.name,
      source: skill.source,
      bodyChars: skill.body.length,
    });
    return skill;
  }

  const execute = async (input: ToolInput<typeof SKILL_VIEW_TOOL>): Promise<unknown> => shown(await view(input));

  return implementTool(SKILL_VIEW_TOOL, {
    execute,
    /**
     * Pre-check (probe) run: returns the real body, the same as `execute`.
     *
     * Loading a body has no side effect, so there is no final step to skip. Returning only the probe
     * marker made the cron pre-check pass falsely: an instruction like "run skill X" needs the body
     * before the model picks its next tool (bash, writes), so with an empty result the model stopped,
     * nothing was blocked, and the job was then denied at firing time (2026-10-16).
     */
    executeProbe: execute,
  });
}

/**
 * The body and one line naming the skill's folder. The `<available_skills>` list carries no paths (T-1151): the
 * folder is needed only once the model has chosen a skill and wants a file that comes with it, and by then it has
 * called this tool. Both the chat and the pre-check results carry the line, so a pre-check reads the same files
 * the fired run would.
 */
function shown(skill: SkillEntry): string {
  return `${skill.body}\n\n${fillTemplate(MODEL_COPY.results.skillView.folder, { dir: skill.dirPath })}`;
}

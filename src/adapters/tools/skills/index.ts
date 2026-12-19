import { createSkillViewTool } from "./skill-view-tool.js";
import { createSkillStatusTool } from "./skill-status-tool.js";
import { createSkillWriteTools, type SkillWriteToolOptions } from "./skill-write-tools.js";
import type { Locale } from "../../../contracts/config/locale.js";
import type { Tool } from "../../../contracts/tools/registry.js";
import type { SkillLoader } from "../../../platform/skills/loader.js";
import type { SkillDraftStore } from "../../../platform/skills/draft-store.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";

export { createSkillViewTool, SKILL_VIEW_TOOL } from "./skill-view-tool.js";
export { createSkillStatusTool, SKILL_STATUS_TOOL } from "./skill-status-tool.js";
export {
  createSkillWriteTools,
  SKILL_CREATE_TOOL,
  SKILL_UPDATE_TOOL,
} from "./skill-write-tools.js";
export { declareSkillDraftPaths } from "./declare-skill-paths.js";

export type SkillToolsOptions = {
  readonly skillLoader: SkillLoader;
  readonly logger?: StructuredLogger;
  /**
   * Registration condition for the write tools (`skill_create`·`skill_update`) and `skill_status`: **both** must be present.
   *
   * Why not register if either is missing: a tool that fails at run time leads the model to retry
   * without knowing the cause, or to try a bash workaround. Not registering at all is more honest.
   */
  readonly draftStore?: SkillDraftStore;
  readonly skillsRoot?: string;
  /** This run's notice path for "a draft was saved" (`SkillWriteToolOptions.getNotice`). */
  readonly getNotice?: SkillWriteToolOptions["getNotice"];
  /** The display language of that notice. */
  readonly locale?: Locale;
};

/**
 * A tool that makes skill loading **deterministic**.
 *
 * Before this tool, sponge's skill loading was probabilistic: the system prompt only asked the model
 * to read the SKILL.md at `location`, and it could skip it. Only the user's explicit path (`/skillname`)
 * was deterministic, and that gap surfaced as `Unknown skill` in claudecode.
 */
export function createSkillTools(options: SkillToolsOptions): Tool[] {
  const tools: Tool[] = [
    createSkillViewTool(options.skillLoader, options.skillsRoot, options.logger, options.draftStore),
  ];
  if (options.draftStore && options.skillsRoot) {
    // Same pair as the write tools: without the project's skills folder to read, the tool could only fail.
    tools.push(
      createSkillStatusTool({
        skillLoader: options.skillLoader,
        approvalStore: options.draftStore,
        skillsRoot: options.skillsRoot,
        ...(options.logger ? { logger: options.logger } : {}),
      }),
      ...createSkillWriteTools({
        draftStore: options.draftStore,
        skillsRoot: options.skillsRoot,
        ...(options.getNotice ? { getNotice: options.getNotice } : {}),
        ...(options.locale ? { locale: options.locale } : {}),
        ...(options.logger ? { logger: options.logger } : {}),
      }),
    );
  }
  return tools;
}

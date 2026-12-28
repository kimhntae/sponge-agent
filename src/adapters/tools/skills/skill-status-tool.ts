/**
 * adapters/tools/skills/skill-status-tool.ts
 *
 * `skill_status` answers "is this skill approved, why can't I see it, can it be used (now or on a schedule)"
 * without running anything.
 *
 * **Why a tool of its own, next to `skill_view`**: models asked about a skill's state did not call `skill_view`.
 * In a long conversation that had read the approval record file with bash (it sat in the home until T-1559), they kept doing that, and once ran a skill
 * "to check" (crawl topic, 2026-11-09). A tool whose name matches the question changed that (T-1183, measured on
 * `cc-sonnet`).
 *
 * **What the state is (T-1179)**: a project skill is on once a person approved it — the approval record is keyed
 * by folder name and nothing about the content is checked afterwards. The state comes from
 * `readSkillApprovalState` (`platform/skills/approval-state.ts`), the same reader the loader and `/skills list`
 * use; this file only picks the sentence. No sentence asks the model to run anything.
 *
 * **What it does not reveal**: a name the loader does not list and the store has neither as an active folder
 * nor a draft is `Unknown skill`, the same answer `skill_view` gives. An approved skill that gating (`requires`)
 * left out gets that answer too — telling it apart would reveal that a gated-out skill exists.
 * A bundled skill the owner turned off is told apart: that is the owner's own choice, not a hidden fact.
 * The turned-off, unapproved and draft sentences come from `unlisted-skill.ts`, which `skill_view` shares (T-1303).
 */
import { MODEL_COPY } from "../../../contracts/model-copy/catalog.js";
import { SkillStatusInputSchema } from "../../../contracts/skills/skill-tool-input.js";
import type { Tool } from "../../../contracts/tools/registry.js";
import { defineTool, implementTool, toolFailure, type ToolInput } from "../define-tool.js";
import { fillTemplate } from "../../../core/text/template.js";
import { turnedOffNotice, unlistedSkillNotice, type SkillApprovalStore } from "./unlisted-skill.js";
import type { SkillLoader } from "../../../platform/skills/loader.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";

export const SKILL_STATUS_TOOL = defineTool("skill_status", MODEL_COPY.tools.skill_status, SkillStatusInputSchema, {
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

export type SkillStatusToolOptions = {
  readonly skillLoader: SkillLoader;
  /** Where the active folders, drafts and approval record are read from. */
  readonly approvalStore: SkillApprovalStore;
  /** The session's project skill root — passed on every lookup, as `skill_view` does (the loader is shared). */
  readonly skillsRoot: string;
  readonly logger?: StructuredLogger;
};

export function createSkillStatusTool(options: SkillStatusToolOptions): Tool {
  return implementTool(SKILL_STATUS_TOOL, { execute: (input) => run(options, input) });
}

async function run(options: SkillStatusToolOptions, input: ToolInput<typeof SKILL_STATUS_TOOL>): Promise<unknown> {
  const requested = input.name;
  const copy = MODEL_COPY.results.skillStatus;

  const skill = await options.skillLoader.findEligibleSkill(requested, {
    projectSkillsDir: options.skillsRoot,
  });
  if (skill) {
    const state = skill.source === "project" ? "approved" : "not_project";
    options.logger?.info("tool.skill_status.read", { skill: skill.name, state });
    return fillTemplate(state === "approved" ? copy.approved : copy.notProject, { name: skill.name });
  }
  const off = await turnedOffNotice(options.skillLoader, options.skillsRoot, requested);
  if (off !== undefined) {
    options.logger?.info("tool.skill_status.read", { skill: requested, state: "turned_off" });
    return off;
  }
  // Not listed: an unapproved folder or a draft is this project's own file, which the owner's chat can see
  // anyway, so it is named. Anything else stays unknown (see the header).
  const { state, sentence } = unlistedSkillNotice(options.approvalStore, options.skillsRoot, requested);
  options.logger?.info("tool.skill_status.read", { skill: requested, state });
  if (sentence !== undefined) return sentence;
  throw toolFailure(`Unknown skill: ${requested}`);
}

/**
 * Test-only: the file name of each prompt template in `prompts/`, for tests that point at one of them.
 * The loader tests read the real prompt files through `loadPromptTemplates`, so a name that drifts from
 * `FILES` in `platform/prompts/loader.ts` fails them.
 */
import type { PromptTemplates } from "../../src/platform/prompts/loader.js";

export const PROMPT_FILE_NAMES: { readonly [K in keyof PromptTemplates]: string } = {
  base: "base-prompt.md",
  userProfileVerify: "user-profile-verify.md",
  structureReview: "structure-review.md",
  distill: "distill.md",
  dailySummary: "daily-summary.md",
  compaction: "compaction-summary.md",
  guideUsage: "guide-usage.md",
  sharedProjectsUsage: "shared-projects-usage.md",
  skillsUsage: "skills-usage.md",
  projectHealth: "project-health.md",
  projectKickoff: "project-kickoff.md",
  projectNameExtract: "project-name-extract.md",
};

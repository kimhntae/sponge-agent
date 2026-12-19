/**
 * platform/prompts/loader.ts
 *
 * Reads every model prompt file in `prompts/` once, at startup. The rules for each text are owned by the
 * `core` function named in the table below; this file only reads and reports.
 *
 * **Any file that is missing or invalid throws, so the Gateway does not start.** The files ship with sponge,
 * so a missing one is an install defect, and an invalid one is a hand edit that dropped a placeholder. Both
 * must surface at startup: running on with a feature silently turned off (no verifier, no compaction
 * summary) leaves nothing but a warning line nobody reads. The message names the file and the reason.
 */
import fs from "node:fs";
import path from "node:path";
import { COMPACTION_PROMPT_PLACEHOLDERS } from "../../core/compaction/summary-prompt.js";
import { parseBasePrompt, type BasePromptTemplate } from "../../core/projects/base-prompt.js";
import { DAILY_SUMMARY_PROMPT_PLACEHOLDERS } from "../../core/projects/daily-summary.js";
import { DISTILL_PROMPT_PLACEHOLDERS } from "../../core/projects/distill.js";
import { PROJECT_KICKOFF_PLACEHOLDERS } from "../../core/projects/kickoff.js";
import { PROJECT_HEALTH_PLACEHOLDERS } from "../../core/projects/lint.js";
import { parseStructureReviewPrompt } from "../../core/projects/structure-review-prompt.js";
import { parseProjectNameExtractPrompt } from "../../core/projects/project-name-extract.js";
import { parseUserProfileVerifyPrompt } from "../../core/projects/user-profile-verify.js";
import { parsePromptTemplate, type PromptTemplate } from "../../core/text/prompt-template.js";
import { expandSharedCopy } from "../../contracts/model-copy/catalog.js";

export type PromptTemplates = {
  /** Base instructions, first in every session's system prompt. */
  readonly base: BasePromptTemplate;
  /** The check before a user profile slot is written without asking. */
  readonly userProfileVerify: PromptTemplate;
  /** The weekly structure review of a project folder. */
  readonly structureReview: PromptTemplate;
  /** The weekly rewrite of memory.md. */
  readonly distill: PromptTemplate;
  /** One day's log turned into the next day's summary. */
  readonly dailySummary: PromptTemplate;
  /** The summary that replaces a compacted conversation. */
  readonly compaction: PromptTemplate;
  /** The usage line of the `<sponge_guide>` block (no placeholders). */
  readonly guideUsage: PromptTemplate;
  /** The usage line of the `<shared_projects>` block (no placeholders). */
  readonly sharedProjectsUsage: PromptTemplate;
  /** The usage line of the `<available_skills>` block (no placeholders). */
  readonly skillsUsage: PromptTemplate;
  /** The `<project_health>` signal around the list of lint findings. */
  readonly projectHealth: PromptTemplate;
  /** The first run of a new project: the agent drafts the project settings and shows them. */
  readonly projectKickoff: PromptTemplate;
  /** The name of the project the owner asks for, read from one message (Telegram topic mode). */
  readonly projectNameExtract: PromptTemplate;
};

type Parse<T> = (text: string) => { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: string };

/** File name and parser of each prompt. Adding a prompt is one row here and one field above. */
const FILES: { readonly [K in keyof PromptTemplates]: { readonly file: string; readonly parse: Parse<PromptTemplates[K]> } } = {
  base: { file: "base-prompt.md", parse: parseBasePrompt },
  userProfileVerify: { file: "user-profile-verify.md", parse: parseUserProfileVerifyPrompt },
  structureReview: { file: "structure-review.md", parse: parseStructureReviewPrompt },
  distill: { file: "distill.md", parse: (text) => parsePromptTemplate(text, DISTILL_PROMPT_PLACEHOLDERS) },
  dailySummary: { file: "daily-summary.md", parse: (text) => parsePromptTemplate(text, DAILY_SUMMARY_PROMPT_PLACEHOLDERS) },
  // Only the language: the conversation goes along as the transcript, not inside the text.
  compaction: { file: "compaction-summary.md", parse: (text) => parsePromptTemplate(text, COMPACTION_PROMPT_PLACEHOLDERS) },
  // The fixed sentences of the system prompt blocks. The tags and the entries stay in the renderers.
  guideUsage: { file: "guide-usage.md", parse: (text) => parsePromptTemplate(text, []) },
  sharedProjectsUsage: { file: "shared-projects-usage.md", parse: (text) => parsePromptTemplate(text, []) },
  skillsUsage: { file: "skills-usage.md", parse: (text) => parsePromptTemplate(text, []) },
  projectHealth: { file: "project-health.md", parse: (text) => parsePromptTemplate(text, PROJECT_HEALTH_PLACEHOLDERS) },
  projectKickoff: { file: "project-kickoff.md", parse: (text) => parsePromptTemplate(text, PROJECT_KICKOFF_PLACEHOLDERS) },
  projectNameExtract: { file: "project-name-extract.md", parse: parseProjectNameExtractPrompt },
};

function loadOne<T>(dir: string, entry: { readonly file: string; readonly parse: Parse<T> }): T {
  const filePath = path.join(dir, entry.file);
  let text: string;
  try {
    text = fs.readFileSync(filePath, "utf-8");
  } catch (cause) {
    throw new Error(`Cannot read the prompt file: ${filePath}`, { cause });
  }
  // A sentence the JSON catalog also uses is written once in `shared.json` (`{{shared:<key>}}`).
  let expanded: string;
  try {
    expanded = expandSharedCopy(text);
  } catch (cause) {
    throw new Error(`The prompt file is invalid: ${filePath} — ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
  const parsed = entry.parse(expanded);
  if (!parsed.ok) throw new Error(`The prompt file is invalid: ${filePath} — ${parsed.reason}`);
  return parsed.value;
}

export function loadPromptTemplates(dir: string): PromptTemplates {
  return {
    base: loadOne(dir, FILES.base),
    userProfileVerify: loadOne(dir, FILES.userProfileVerify),
    structureReview: loadOne(dir, FILES.structureReview),
    distill: loadOne(dir, FILES.distill),
    dailySummary: loadOne(dir, FILES.dailySummary),
    compaction: loadOne(dir, FILES.compaction),
    guideUsage: loadOne(dir, FILES.guideUsage),
    sharedProjectsUsage: loadOne(dir, FILES.sharedProjectsUsage),
    skillsUsage: loadOne(dir, FILES.skillsUsage),
    projectHealth: loadOne(dir, FILES.projectHealth),
    projectKickoff: loadOne(dir, FILES.projectKickoff),
    projectNameExtract: loadOne(dir, FILES.projectNameExtract),
  };
}

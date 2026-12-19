/**
 * core/projects/kickoff.ts — The first run of a new project. Pure, no IO.
 *
 * Right after `/project new`, the surface that holds the conversation sends this message as the new
 * project's first run, so the agent drafts the project settings and shows them at once instead of the
 * user answering a questionnaire. The words live in `prompts/project-kickoff.md` (shipped with sponge):
 * the instruction is sponge's, so it is never written into the project's files (spec WM-01). Only the
 * draft the agent writes, which the user sees and can change, ends up there.
 */
import type { PromptTemplate } from "../text/prompt-template.js";
import { fillTemplate } from "../text/template.js";

export const PROJECT_KICKOFF_PLACEHOLDERS = ["name"] as const;

/** The first-run message for the project `name`. */
export function renderProjectKickoff(template: PromptTemplate, name: string): string {
  return fillTemplate(template.body, { name });
}

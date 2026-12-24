/**
 * core/projects/kickoff.ts — The first run of a new project. Pure, no IO.
 *
 * Right after `/project new`, the surface that holds the conversation sends this message as the new
 * project's first run, so the agent drafts the project settings and shows them at once instead of the
 * user answering a questionnaire. The words live in `prompts/project-kickoff.md` (shipped with sponge):
 * the instruction is sponge's, so it is never written into the project's files (spec WM-01). Only the
 * draft the agent writes, which the user sees and can change, ends up there.
 *
 * The transcript records the message as an ordinary user line, with nothing that marks it as sponge's. A
 * reader that wants what the user typed (the `/resume` preview) recognizes it by its fixed opening, which
 * also works on conversations recorded before anyone looked. A rewording of the prompt must keep the opening
 * (`test/core/projects/kickoff.test.ts` checks the shipped file).
 */
import type { PromptTemplate } from "../text/prompt-template.js";
import { fillTemplate } from "../text/template.js";

export const PROJECT_KICKOFF_PLACEHOLDERS = ["name"] as const;

/** How every first-run message starts, up to the project name. */
export const PROJECT_KICKOFF_OPENING = '[sponge] The project "';

/** The first-run message for the project `name`. */
export function renderProjectKickoff(template: PromptTemplate, name: string): string {
  return fillTemplate(template.body, { name });
}

/** Whether `text` is a first-run message, or the start of one (a stored preview is cut short). */
export function isProjectKickoff(text: string): boolean {
  return text.trimStart().startsWith(PROJECT_KICKOFF_OPENING);
}

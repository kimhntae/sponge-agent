/**
 * core/projects/project-name-extract.ts
 *
 * The prompt of the project name extraction (T-817) — pure, no IO. The model call is in
 * `app/projects/project-name-extractor.ts`; the sentences are in `prompts/project-name-extract.md`; the
 * answer is read in `contracts/projects/project-name.ts` (it is external input).
 *
 * The message goes into one fenced block, inserted verbatim in one pass, so nothing in it is read as a
 * placeholder. A message that carries the fence's own tag would close the block early; it is not sent
 * (`messageBreaksFence`) and counts as "no name".
 */
import { parsePromptTemplate, type PromptTemplate, type PromptTemplateResult } from "../text/prompt-template.js";
import { fillTemplate } from "../text/template.js";

const PLACEHOLDERS = ["message"] as const;
const FENCE_TAG_RE = /<\/?\s*message\b/i;

export type ProjectNameExtractTemplate = PromptTemplate;

/** Takes the prompt file's text: the shared rules, plus the message sitting alone inside its block. */
export function parseProjectNameExtractPrompt(text: string): PromptTemplateResult {
  const parsed = parsePromptTemplate(text, PLACEHOLDERS);
  if (!parsed.ok) return parsed;
  if (!parsed.value.body.includes("<message>\n{{message}}\n</message>")) {
    return { ok: false, reason: "the message placeholder must be alone inside the <message> block" };
  }
  return parsed;
}

/** Whether the message carries the tag of the block it would be placed in. Such a message is not sent. */
export function messageBreaksFence(message: string): boolean {
  return FENCE_TAG_RE.test(message);
}

/** The prompt for one message, filled in one pass. */
export function buildProjectNameExtractPrompt(template: ProjectNameExtractTemplate, message: string): string {
  return fillTemplate(template.body, { message });
}

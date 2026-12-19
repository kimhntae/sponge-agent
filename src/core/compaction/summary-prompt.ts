/**
 * core/compaction/summary-prompt.ts
 *
 * The request that asks for a compaction summary (`prompts/compaction-summary.md`). Pure. The conversation goes
 * along as the transcript, not inside this text, so the only value filled in is the language of the summary
 * (`outputLanguage()` in `core/projects/output-language.ts`; the caller decides it per session, spec PM-25).
 */
import type { PromptTemplate } from "../text/prompt-template.js";
import { fillTemplate } from "../text/template.js";

/** The placeholders of `prompts/compaction-summary.md`, each exactly once (checked when the Gateway starts). */
export const COMPACTION_PROMPT_PLACEHOLDERS = ["outputLanguage"] as const;

export function buildCompactionPrompt(template: PromptTemplate, params: { readonly outputLanguage: string }): string {
  return fillTemplate(template.body, { outputLanguage: params.outputLanguage });
}

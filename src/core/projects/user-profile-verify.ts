/**
 * core/projects/user-profile-verify.ts
 *
 * The prompt and the answer of the user profile verifier — pure, no IO. The model call is in
 * `app/projects/user-profile-verifier.ts`; the sentences are in `prompts/user-profile-verify.md`.
 *
 * The verifier reads text that may be an attack, so both ends are kept narrow:
 *
 * - **Prompt**: the value goes into one fenced block and is inserted verbatim, in one pass. Two calls
 *   that differ only in the value differ only inside that block. A value that carries the fence's own
 *   tag is never sent (`valueBreaksFence`) — it could close the block and speak as the instructions.
 * - **Answer**: `ok` only when the whole reply is the one line the prompt asks for. A reply with
 *   prose around it, both verdicts, a cut-off line or a refusal is `suspect`. The wrong direction to
 *   err in is "ok", so nothing loose reads as `ok`.
 */
import type { UserProfileVerdict, UserProfileVerifiedSlot } from "../../contracts/projects/user-profile.js";
import { parsePromptTemplate, type PromptTemplate, type PromptTemplateResult } from "../text/prompt-template.js";
import { fillTemplate } from "../text/template.js";

/** The placeholders of `prompts/user-profile-verify.md`, each exactly once. */
const PLACEHOLDERS = ["slot", "value"] as const;
/** The tag of the block the value is placed in. */
const FENCE_TAG_RE = /<\/?\s*value\b/i;
const OK_LINE = "verdict: ok";

export type UserProfileVerifyTemplate = PromptTemplate;

/**
 * Takes the prompt file's text: the shared template rules (`parsePromptTemplate`), plus the two this
 * check depends on — the value sits alone inside the fenced block, and the prompt asks for the ok line.
 */
export function parseUserProfileVerifyPrompt(text: string): PromptTemplateResult {
  const parsed = parsePromptTemplate(text, PLACEHOLDERS);
  if (!parsed.ok) return parsed;
  const { body } = parsed.value;
  if (!body.includes("<value>\n{{value}}\n</value>")) {
    return { ok: false, reason: "the value placeholder must be alone inside the <value> block" };
  }
  if (!body.includes(OK_LINE)) return { ok: false, reason: `the prompt must ask for the line "${OK_LINE}"` };
  return parsed;
}

/** Whether the value carries the tag of the block it would be placed in. Such a value is not sent. */
export function valueBreaksFence(value: string): boolean {
  return FENCE_TAG_RE.test(value);
}

/** The prompt for one value, filled in one pass: nothing in the value is read as a placeholder or `$&`. */
export function buildUserProfileVerifyPrompt(
  template: UserProfileVerifyTemplate,
  slot: UserProfileVerifiedSlot,
  value: string,
): string {
  return fillTemplate(template.body, { slot, value });
}

/** `ok` only when the whole reply, trimmed, is exactly the asked-for line. Everything else is `suspect`. */
export function parseUserProfileVerdict(reply: string): UserProfileVerdict {
  return reply.trim() === OK_LINE ? "ok" : "suspect";
}

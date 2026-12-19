/**
 * core/text/prompt-template.ts — Reads a prompt file's text into a template. Pure.
 *
 * Every model prompt except the base prompt is one body with named `{{name}}` slots (`prompts/*.md`). The
 * rules are checked once, here, when the Gateway starts:
 *
 * - A leading `<!-- … -->` comment is for the person editing the file and is not sent; the rest is trimmed.
 * - Each declared placeholder appears **exactly once** — a slot deleted by a hand edit would otherwise send the
 *   prompt without its data, and a repeated data slot would send the same untrusted text twice.
 * - No other `{{name}}` appears — it would reach the model unfilled.
 *
 * Filling is `fillTemplate` (`template.ts`), the one placeholder syntax. The base prompt is not read here: it
 * is split into sections, each with its own allowed placeholders (`core/projects/base-prompt.ts`).
 */
import { templatePlaceholders } from "./template.js";

export type PromptTemplate = { readonly body: string };

export type PromptTemplateResult =
  | { readonly ok: true; readonly value: PromptTemplate }
  | { readonly ok: false; readonly reason: string };

const HEADER_COMMENT_RE = /^\s*<!--[\s\S]*?-->\s*/;

export function parsePromptTemplate(text: string, placeholders: readonly string[]): PromptTemplateResult {
  const body = text.replace(HEADER_COMMENT_RE, "").trim();
  if (body === "") return { ok: false, reason: "the prompt is empty" };
  for (const name of placeholders) {
    const count = body.split(`{{${name}}}`).length - 1;
    if (count !== 1) return { ok: false, reason: `{{${name}}} must appear exactly once (found ${String(count)})` };
  }
  const declared = new Set(placeholders);
  const unknown = templatePlaceholders(body).find((name) => !declared.has(name));
  if (unknown !== undefined) return { ok: false, reason: `unknown placeholder {{${unknown}}}` };
  return { ok: true, value: { body } };
}

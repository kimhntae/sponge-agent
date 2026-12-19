/**
 * core/text/template.ts — Fills `{{name}}` placeholders. Pure.
 *
 * The one placeholder syntax for copy catalogs (`contracts/copy/`) and prompt files: a template names its
 * values, and each language orders them itself ("{{model}} failed ({{reason}})" vs. a Korean word order).
 *
 * - Values are inserted as written: `$&` or a `{{x}}` inside a value is never read again (one pass with
 *   a replacer function, not `String.replace` with a string).
 * - A placeholder with no value throws. Callers are typed facades (`*-text.ts`) that always pass every
 *   value, so reaching this is a programming error — and leaving `{{x}}` in place would show it to the user.
 */
const PLACEHOLDER_RE = /\{\{([A-Za-z0-9_]+)\}\}/g;

export type TemplateValues = Readonly<Record<string, string | number>>;

export function fillTemplate(template: string, values: TemplateValues): string {
  return template.replace(PLACEHOLDER_RE, (_whole, name: string) => {
    const value = values[name];
    if (value === undefined) throw new Error(`template placeholder has no value: {{${name}}}`);
    return String(value);
  });
}

/** The placeholder names a template uses, in order of first appearance (for catalog gates). */
export function templatePlaceholders(template: string): string[] {
  return [...new Set(Array.from(template.matchAll(PLACEHOLDER_RE), (match) => match[1] ?? ""))];
}

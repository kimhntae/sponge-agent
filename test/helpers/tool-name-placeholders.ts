/**
 * Test-only lister of the `{{tool:<name>}}` placeholders in a text, for the tooling tests that check every
 * referenced name is a real tool. Nothing in `src/` needs the list — production only fills the placeholders
 * (`renderToolNames`). Names come in order of first appearance, without duplicates.
 */
const TOOL_PLACEHOLDER_RE = /\{\{tool:([a-z][a-z0-9_]*)\}\}/g;

export function toolNamePlaceholders(text: string): string[] {
  return [...new Set(Array.from(text.matchAll(TOOL_PLACEHOLDER_RE), (match) => match[1] ?? ""))];
}

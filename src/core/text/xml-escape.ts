/**
 * core/text/xml-escape.ts
 *
 * Escapes values in the system prompt's XML blocks (`<available_skills>`, `<sponge_guide>`). Pure function.
 *
 * Both blocks use this function. Values (skill descriptions, doc titles) come from files, so
 * characters that imitate a closing tag must not leak outside the block.
 */
export function xmlEscape(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

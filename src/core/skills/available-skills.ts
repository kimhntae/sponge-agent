/**
 * core/skills/available-skills.ts
 *
 * The `<available_skills>` block that lists eligible skills in the base prompt. Pure function, no IO.
 * Skills are scanned by `platform/skills/loader.ts` (`loadEligibleSkills`); the caller
 * (`app/bootstrap/skills.ts`) passes the result here. Same shape as `<sponge_guide>`
 * (`core/projects/guide-toc.ts`) and `<shared_projects>` (`core/projects/shared-projects.ts`).
 *
 * ## Lazy-load contract
 *
 * The skill body is never included — only name and description. The agent reads the body with
 * `skill_view`, whose result also names the skill's folder. The folder used to be listed here as a
 * `<location>` for every skill on every turn; it is needed only after a skill is chosen, so it moved to that
 * result (T-1151). The number of skills must not affect the session-start context size beyond their
 * metadata (enforced by a test).
 *
 * ## Order
 *
 * Kept as given (the loader's scan order). Nothing is sorted here: the block
 * moved here byte-identical, and sorting would change what the model receives.
 */
import type { SkillEntry } from "../../contracts/skills/types.js";
import { spongeMcpToolName } from "../mcp/tool-name.js";
import { xmlEscape } from "../text/xml-escape.js";
import { renderToolNames } from "../tools/tool-name-placeholder.js";

/**
 * The size above which the block is worth a warning: it rides in every turn's prompt and nothing else limits
 * it as skills are added. Going over does not cut or drop anything — shorten descriptions first. The bundled
 * skills alone must stay under it (enforced by a test).
 */
export const SKILL_LIST_WARN_CHARS = 8_000;

/**
 * The block's size as a model receives it, taking the longest way tools are named (the MCP bridge's), so the
 * figure holds for every provider. The raw block still carries `{{tool:x}}` placeholders.
 */
export function skillListChars(block: string): number {
  return renderToolNames(block, spongeMcpToolName).length;
}

/**
 * Returns `undefined` if there are no skills — no empty block is emitted. `usage` is the block's fixed
 * sentence, read from `prompts/skills-usage.md`; it is inserted as is (not escaped).
 */
export function renderAvailableSkills(skills: readonly SkillEntry[], usage: string): string | undefined {
  if (skills.length === 0) return undefined;
  const inner = skills
    .map((s) => {
      const parts = [
        `    <name>${xmlEscape(s.name)}</name>`,
        `    <description>${xmlEscape(s.description)}</description>`,
      ];
      return `  <skill>\n${parts.join("\n")}\n  </skill>`;
    })
    .join("\n");
  return `<available_skills>\n  <usage>${usage}</usage>\n${inner}\n</available_skills>`;
}

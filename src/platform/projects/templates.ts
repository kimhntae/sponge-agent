/**
 * platform/projects/templates.ts
 *
 * The initial files of a new project. sponge owns the templates (D4). For now this is v3 (the initial file
 * contents are the same as v2).
 *
 * **Project files contain only what the user decided** (spec WM-01): the user's description, the tone and
 * empty headings. sponge's instructions common to all projects are not included, because copying them would keep
 * existing projects from picking up later fixes to the instructions.
 * The per-file rules, such as required headings and size limits, are sourced from the file contract
 * (`core/projects/file-contracts.ts`).
 * When the templates change, bump CURRENT_TEMPLATE_VERSION. No code migrates existing projects; see the
 * comment on that constant.
 */
import type { Locale } from "../../contracts/config/locale.js";
import { CURRENT_TEMPLATE_VERSION, type ProjectManifest } from "../../contracts/projects/manifest.js";
import { contractOf } from "../../core/projects/file-contracts.js";

/** PROJECT.md required headings. The source is the file contract (`core/projects/file-contracts.ts`). */
export const REQUIRED_PROJECT_MD_HEADINGS: readonly string[] = contractOf("PROJECT.md").requiredHeadings;

/**
 * Project ID for the first-entry quick-start project (D18 'light' path).
 */
export const QUICK_START_PROJECT_ID = "daily";

/**
 * The headings are English for every user; the user's own words (the description, the tone) are
 * inserted as written. The identity holds the user's description or nothing: sponge does not make up
 * what a project is for. The agent fills an empty identity with the user (the `identity_empty` health
 * signal) and drafts the rest on the project's first run (`prompts/project-kickoff.md`), so the file holds
 * only what the user wrote or was shown (spec WM-01). The tone line names a manner only — the reply
 * language comes from the base instructions, not from this file.
 */
export function renderProjectMd(params: {
  name: string;
  /** Already decided by the caller; the default is `defaultTone` (`core/projects/project-seed-text.ts`). */
  tone: string;
  /** The user's description of the project. */
  purpose?: string | undefined;
}): string {
  const identity = params.purpose ? `${params.purpose}\n` : "";
  const [identityHeading, mustHeading, neverHeading] = REQUIRED_PROJECT_MD_HEADINGS;
  return `# ${params.name}

${identityHeading}

${identity}Tone: ${params.tone}

${mustHeading}

${neverHeading}
`;
}

/**
 * Title line only. The file's purpose is explained by sponge's base instructions.
 * The project file does not copy usage guidance (spec WM-01).
 */
export function renderTodoMd(): string {
  return "# todo\n";
}

export function renderMemoryMd(): string {
  return "# memory\n";
}

export function createManifest(params: {
  name: string;
  now?: Date | undefined;
  /** The display language, which is the language project files are written in. Recorded as `locale`; absent: no `locale`, so the base budgets. */
  locale?: Locale | undefined;
}): ProjectManifest {
  return {
    name: params.name,
    createdAt: (params.now ?? new Date()).toISOString(),
    templateVersion: CURRENT_TEMPLATE_VERSION,
    agent: {},
    ...(params.locale !== undefined ? { locale: params.locale } : {}),
  };
}

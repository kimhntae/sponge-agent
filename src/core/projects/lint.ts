/**
 * core/projects/lint.ts
 *
 * Load-time lint rules — pure functions, no IO.
 * They check files for free while the files are being read and reduce the result to one
 * <project_health> signal line. The layer makes quality control a by-product of every session,
 * not a separate feature.
 *
 * Work a system job owns (distillation catching up on daily logs) is **not** checked here: the system job
 * queue decides when it is behind, and a second verdict here made the agent ask the user to tidy logs the
 * queue was about to tidy (2026-10-24). A job that keeps failing is not a signal either: sponge tells the
 * owner itself (`setOnFailureAlert` in `app/system-jobs/queue.ts`), because a line under "suggest it
 * naturally" was read as optional and never said (2026-10-25).
 *
 * Who hears the findings is not decided here: a session without the owner present (a scheduled run, a
 * third-party session) is not linted at all — the assembly skips it (`app/projects/project-context-service.ts`,
 * T-1854).
 *
 * Who acts on a finding is decided here (`FINDING_AUDIENCE`, T-1895): the user's findings reach the user as a notice
 * line sponge writes itself, the agent's findings reach the model as the <project_health> line.
 */
import type { LintFinding, LintFindingKind } from "../../contracts/projects/context.js";
import { projectBudgets, type ProjectManifest } from "../../contracts/projects/manifest.js";
import {
  USER_PROFILE_CONTRACT,
  USER_PROFILE_MAX_LINES,
  USER_PROFILE_MAX_LINE_CHARS,
  STRUCTURE_MAX_ROWS_PER_TABLE,
  MANAGED_FILE_CONTRACTS,
  findRequiredHeading,
  isManagedFileName,
  isReservedEntryName,
} from "./file-contracts.js";
import type { PromptTemplate } from "../text/prompt-template.js";
import { fillTemplate } from "../text/template.js";
import { MODEL_COPY } from "../../contracts/model-copy/catalog.js";
import { checkStructureDoc, normalizeFolderName, parseStructureDoc } from "./structure-doc.js";
import { heldSkeletonNames } from "./skeleton-names.js";

/** Signals a stale todo.md when it has not been updated for this many days. */
export const STALE_TODO_DAYS_THRESHOLD = 14;

export interface LintInput {
  manifest: ProjectManifest;
  /** Size per loaded file (chars). Undefined when not loaded (shared session or missing). */
  sizes: {
    projectMd?: number;
    todoMd?: number;
    memoryMd?: number;
  };
  /** Days elapsed since todo.md was last modified. */
  todoAgeDays?: number;
  /**
   * Number of open items (list lines not marked done, in any notation) in todo.md. When it is known to be zero, an old todo.md is not a
   * signal: there is nothing to tidy. Undefined means the caller did not count.
   */
  todoOpenItems?: number;
  /** Latest template version that sponge is distributing. */
  currentTemplateVersion: number;
  /**
   * Input for the structure-mismatch check. When absent, the check is skipped (the caller did not
   * read the project folder).
   *
   * Why it is checked here rather than in a write hook: folders created by scheduled runs, folders
   * made by hand by the user, and files created by the shell do not pass through a write hook.
   * Assembly happens every turn, so the mismatch always surfaces in the next owner session.
   */
  structure?: {
    /** Body of `STRUCTURE.md`. Undefined when the file does not exist. */
    content: string | undefined;
    /** Names of folders and files directly under the project folder. */
    topLevelDirs: readonly string[];
    topLevelFiles: readonly string[];
    /** Whether the previous `STRUCTURE.md` write was reverted for exceeding the limit. */
    reverted?: boolean;
  };
  /**
   * The user profile as loaded (`viewUserProfile`). Absent when the profile was not read (a session
   * whose output reaches third parties, or no profile file).
   */
  userProfile?: {
    /** Lines left out of the context because they are over a cap. Only a hand edit makes it non-zero. */
    droppedLines: number;
  };
  /**
   * Body of `PROJECT.md`, for the empty-identity check. Given only for the owner talking live: a
   * scheduled run must not be told to stop and ask before working.
   */
  projectMd?: string;
}

const [IDENTITY_HEADING] = MANAGED_FILE_CONTRACTS["PROJECT.md"].requiredHeadings;
/** The tone line sits under the identity heading but says nothing about what the project is for. */
const TONE_LINE = /^tone\s*:/i;

/**
 * Whether `PROJECT.md` says nothing about what the project is for: the identity heading is there but
 * has only blank lines or the tone line under it, up to the next heading. A file without the heading is
 * not "empty" here — the lost-heading check reports that.
 */
export function isIdentityEmpty(projectMd: string): boolean {
  return findRequiredHeading(projectMd.split(/\r?\n/), IDENTITY_HEADING) !== -1 && identitySummary(projectMd) === undefined;
}

/**
 * The first line that says what the project is for: under the identity heading, skipping blank lines and
 * the tone line, up to the next heading — the same reading `isIdentityEmpty` makes. Undefined when there is
 * none (or no identity heading). A leading list marker is dropped so the line reads as a sentence.
 */
export function identitySummary(projectMd: string): string | undefined {
  const lines = projectMd.split(/\r?\n/);
  const start = findRequiredHeading(lines, IDENTITY_HEADING);
  if (start === -1) return undefined;
  for (const line of lines.slice(start + 1)) {
    const text = line.trim();
    if (text.startsWith("#")) break;
    if (text !== "" && !TONE_LINE.test(text)) return text.replace(/^[-*]\s+/, "");
  }
  return undefined;
}

/**
 * Number of names carried in one mismatch signal; beyond it, the rest are summarized as a count.
 * Keeps length bounded because the sentence goes into every turn.
 */
export const STRUCTURE_SIGNAL_NAME_LIMIT = 5;

function listNames(names: readonly string[], suffix: string): string {
  const shown = names.slice(0, STRUCTURE_SIGNAL_NAME_LIMIT).map((name) => `${name}${suffix}`);
  const rest = names.length - shown.length;
  return rest > 0 ? `${shown.join(", ")} and ${rest} more` : shown.join(", ");
}

/**
 * Mismatch between `STRUCTURE.md` and the actual project folder.
 *
 * - Only folders that are **not** in the table are reported. A table row without a folder is normal
 *   (the row is written first, then the folder is created).
 * - Names starting with a dot and names created by sponge are not targets.
 * - The shared-folder table is not compared here: the real folders it refers to live outside the
 *   project folder (in the shared area).
 * - When the project's user holds the name `STRUCTURE.md` (`docHeld`), only the top-level-file check runs:
 *   the entry is the user's, not a table, so the document checks and the revert notice do not apply.
 */
function lintStructure(structure: NonNullable<LintInput["structure"]>, docHeld: boolean): LintFinding[] {
  const findings: LintFinding[] = [];
  const target = "STRUCTURE.md";
  if (!docHeld && structure.reverted) {
    findings.push({
      kind: "structure_reverted",
      target,
      detail: fillTemplate(MODEL_COPY.projectHealth.structureReverted, { maxRows: STRUCTURE_MAX_ROWS_PER_TABLE }),
    });
  }

  const visible = (name: string): boolean => !name.startsWith(".");
  const dirs = structure.topLevelDirs.map(normalizeFolderName).filter(visible).filter((n) => !isReservedEntryName(n));
  const files = structure.topLevelFiles
    .map((name) => name.normalize("NFC"))
    .filter(visible)
    .filter((n) => !isManagedFileName(n));

  if (docHeld) {
    // The name is the user's in this project (held, T-1424): there is no sponge table to check, and telling the
    // agent to recreate or fix one would make it write into the user's entry. `skeleton_name_held` says why.
  } else if (structure.content === undefined) {
    findings.push({ kind: "structure_damaged", target, detail: MODEL_COPY.projectHealth.structureMissing });
  } else {
    const violations = checkStructureDoc(structure.content);
    const missing = violations.flatMap((v) => (v.kind === "missing_heading" ? [v.heading] : []));
    if (missing.length > 0) {
      findings.push({ kind: "structure_damaged", target, detail: fillTemplate(MODEL_COPY.projectHealth.lostRequiredHeadings, { file: target, missing: missing.join(", ") }) });
    }
    if (violations.some((v) => v.kind === "too_many_rows" || v.kind === "duplicate_folder")) {
      const facts = { maxRows: STRUCTURE_MAX_ROWS_PER_TABLE };
      findings.push({
        kind: "structure_over_cap",
        target,
        detail: fillTemplate(MODEL_COPY.projectHealth.structureOverCapAtLoad, facts),
        facts,
      });
    }
    const listed = new Set(parseStructureDoc(structure.content).projectFolders ?? []);
    const unlisted = dirs.filter((name) => !listed.has(name)).sort();
    if (unlisted.length > 0) {
      findings.push({
        kind: "structure_unlisted_folder",
        target,
        detail: fillTemplate(MODEL_COPY.projectHealth.unlistedFolders, { folders: listNames(unlisted, "/") }),
      });
    }
  }

  if (files.length > 0) {
    const sorted = [...files].sort();
    findings.push({
      kind: "top_level_file",
      target: "project root",
      detail: fillTemplate(MODEL_COPY.projectHealth.topLevelFiles, { files: listNames(sorted, "") }),
      facts: { files: sorted.slice(0, STRUCTURE_SIGNAL_NAME_LIMIT).join(", "), count: sorted.length },
      // The names are the content: a new file is news, the same files are not (a name cannot hold "/").
      subject: sorted.join("/"),
    });
  }
  return findings;
}

export function lintProject(input: LintInput): LintFinding[] {
  const findings: LintFinding[] = [];
  const budgets = projectBudgets(input.manifest);

  const budgetChecks: Array<[string, number | undefined, number]> = [
    ["PROJECT.md", input.sizes.projectMd, budgets.projectMd],
    ["todo.md", input.sizes.todoMd, budgets.todoMd],
    ["memory.md", input.sizes.memoryMd, budgets.memoryMd],
  ];
  for (const [target, size, budget] of budgetChecks) {
    if (size !== undefined && size > budget) {
      const facts = { target, size, budget };
      findings.push({
        kind: "budget_exceeded",
        target,
        detail: fillTemplate(MODEL_COPY.projectHealth.budgetExceeded, facts),
        facts,
      });
    }
  }

  if (
    input.todoAgeDays !== undefined &&
    input.todoAgeDays > STALE_TODO_DAYS_THRESHOLD &&
    input.todoOpenItems !== 0
  ) {
    findings.push({
      kind: "stale_todo",
      target: "todo.md",
      detail: fillTemplate(MODEL_COPY.projectHealth.staleTodo, { days: input.todoAgeDays }),
      facts: { days: input.todoAgeDays },
    });
  }

  if (input.projectMd !== undefined && isIdentityEmpty(input.projectMd)) {
    findings.push({ kind: "identity_empty", target: "PROJECT.md", detail: MODEL_COPY.projectHealth.identityEmpty });
  }

  if (input.manifest.templateVersion < input.currentTemplateVersion) {
    const facts = { manifestVersion: input.manifest.templateVersion, currentVersion: input.currentTemplateVersion };
    findings.push({
      kind: "template_outdated",
      target: "templateVersion",
      detail: fillTemplate(MODEL_COPY.projectHealth.templateOutdated, facts),
      facts,
    });
  }

  if (input.structure) {
    const held = heldSkeletonNames(
      input.manifest,
      [...input.structure.topLevelDirs, ...input.structure.topLevelFiles],
      input.currentTemplateVersion,
    );
    if (held.length > 0) {
      findings.push({
        kind: "skeleton_name_held",
        target: held.join(", "),
        detail: fillTemplate(MODEL_COPY.projectHealth.skeletonNameHeld, { names: held.join(", ") }),
        facts: { names: held.join(", ") },
      });
    }
    findings.push(...lintStructure(input.structure, held.includes("STRUCTURE.md")));
  }

  if (input.userProfile && input.userProfile.droppedLines > 0) {
    const facts = {
      maxLines: USER_PROFILE_MAX_LINES,
      maxLineChars: USER_PROFILE_MAX_LINE_CHARS,
      droppedLines: input.userProfile.droppedLines,
    };
    findings.push({
      kind: "user_profile_over_cap",
      target: USER_PROFILE_CONTRACT.name,
      detail: fillTemplate(MODEL_COPY.projectHealth.userProfileOverCap, facts),
      facts,
    });
  }

  return findings;
}

/**
 * Who acts on each finding (T-1895). "user" findings need the user's decision or hand (an old todo, a stray file, a
 * file over its cap): sponge tells the user itself in a notice line, rested per content
 * (`core/projects/health-notice.ts`), and they are kept out of the model's line — a model asked to "suggest it
 * naturally" was never seen to (0 times in a month of real use), and nothing can check that it did. "agent" findings
 * are work the agent does itself (write the identity line, repair the STRUCTURE.md table), so they go to the model.
 * A `Record`, so a new kind does not compile until it is sorted here.
 */
export type UserFindingKind =
  | "stale_todo"
  | "top_level_file"
  | "budget_exceeded"
  | "template_outdated"
  | "structure_over_cap"
  | "skeleton_name_held"
  | "user_profile_over_cap";

export const FINDING_AUDIENCE: { readonly [K in LintFindingKind]: K extends UserFindingKind ? "user" : "agent" } = {
  stale_todo: "user",
  top_level_file: "user",
  budget_exceeded: "user",
  template_outdated: "user",
  structure_over_cap: "user",
  skeleton_name_held: "user",
  user_profile_over_cap: "user",
  identity_empty: "agent",
  structure_damaged: "agent",
  structure_unlisted_folder: "agent",
  structure_reverted: "agent",
  project_md_damaged: "agent",
};

/** The findings sponge tells the user itself rather than the model — `FINDING_AUDIENCE` "user". */
export function userFindings(findings: readonly LintFinding[]): LintFinding[] {
  return findings.filter((f) => isUserFindingKind(f.kind));
}

export function isUserFindingKind(kind: LintFindingKind): kind is UserFindingKind {
  return FINDING_AUDIENCE[kind] === "user";
}

/** Placeholders of `prompts/project-health.md`: the findings, joined into one line. */
export const PROJECT_HEALTH_PLACEHOLDERS = ["items"] as const;

/**
 * Reduces the agent's findings (`FINDING_AUDIENCE` "agent") to a single signal line appended at the end of the
 * system prompt. Returns undefined when there are none — the signal block itself is omitted.
 * The sentences around the findings come from `prompts/project-health.md`; only the tags are here.
 */
export function renderProjectHealth(findings: readonly LintFinding[], template: PromptTemplate): string | undefined {
  const forAgent = findings.filter((f) => FINDING_AUDIENCE[f.kind] === "agent");
  if (forAgent.length === 0) return undefined;
  const items = forAgent.map((f) => f.detail).join("; ");
  return `<project_health>${fillTemplate(template.body, { items })}</project_health>`;
}

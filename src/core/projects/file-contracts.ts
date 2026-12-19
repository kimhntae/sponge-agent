/**
 * core/projects/file-contracts.ts
 *
 * File contracts — the **single definition** of the files sponge creates in a project folder. Pure — no IO.
 *
 * ## Why this file exists
 *
 * "Which files are managed" was spelled out separately in two types, regexes, the delete-guard list,
 * budget branches, and a lint table across seven files, and the required headings existed in two copies.
 * Adding one file meant writing the same name seven times. One table is now the source, and everything
 * else is derived from it:
 *
 *   - Watched names → `MANAGED_FILE_RE`·`ManagedFile` (`write-guard.ts`), `ProjectFileName` (`store.ts`)
 *   - Reserved names (skeleton) → delete protection (`delete-guard.ts`), move/delete bans and
 *     top-level file exceptions (`workspace-rules.ts`)
 *   - Required headings → initial files of a new project (`templates.ts`) and corruption checks
 *   - Size limits → the write gate and health signals
 *
 * The character budgets (`DEFAULT_BUDGETS`, scaled per project by `projectBudgets`) stay in
 * `contracts/projects/manifest.ts`: they are sized by the `locale` stored in `project.json`, so they belong
 * beside the schema; `contracts` cannot import `core`. The contract only says which budget key it uses.
 *
 * The personal layer (`personal-layer.ts`) stays separate: it is defined on another axis, who reads the
 * output. The reserved name list includes it.
 *
 * Three contracts are **not** in the table, because the table means "a file directly under a project
 * folder" and everything derived from its keys applies to every project folder: the daily log
 * (`DAILY_LOG_CONTRACT`), the daily summary (`DAILY_SUMMARY_CONTRACT`) and the user profile
 * (`USER_PROFILE_CONTRACT`, one file in the shared zone). They record which injected files exist
 * beyond the table (spec PM-25).
 */
import type { FileContract, ReservedEntry } from "../../contracts/projects/file-contract.js";
import { TEMPLATE_VERSIONS } from "../../contracts/projects/template-versions.js";
import { escapeRegExp } from "../text/escape-regexp.js";

/**
 * Folder directly under the project folder where the structure review puts files nobody uses
 * (spec WM-04). The harness makes it on the first archive; a file lands at
 * `archive/<date applied>/<its former path>`.
 */
export const STRUCTURE_ARCHIVE_DIR = "archive";
/** A file is an archive candidate only when it was last modified more than this many days ago. */
export const STRUCTURE_REVIEW_STALE_DAYS = 90;
/** A project folder with more entries than this is not reviewed that week. */
export const STRUCTURE_REVIEW_MAX_ENTRIES = 5000;

/** Maximum number of rows one table in `STRUCTURE.md` can hold (one row per folder). */
export const STRUCTURE_MAX_ROWS_PER_TABLE = 15;

/** Headings that open the two tables in `STRUCTURE.md`. */
export const STRUCTURE_PROJECT_HEADING = "## Project folders";
export const STRUCTURE_SHARED_HEADING = "## Shared folders";

/**
 * Index of the line that is this heading, or -1. A whole-line match (surrounding whitespace ignored);
 * when a file has more than one, the first line wins.
 *
 * Whole-line, not substring: a short heading such as `## Never` would otherwise match a body line like
 * `## Never mind`. The table parser uses this to find where a table starts, and the write check uses it
 * through `missingRequiredHeadings`, so the two never disagree about whether a heading is there.
 */
export function findRequiredHeading(lines: readonly string[], heading: string): number {
  return lines.findIndex((line) => line.trim() === heading);
}

/** Required headings absent from the content. This is the write check. */
export function missingRequiredHeadings(content: string, headings: readonly string[]): string[] {
  const lines = content.split(/\r?\n/);
  return headings.filter((heading) => findRequiredHeading(lines, heading) === -1);
}

/**
 * Files the agent writes directly — **this table is the only definition.** Key order is the order of the
 * regex alternatives.
 *
 * The daily log and the daily summary are not listed here: they are not files directly under the project
 * folder (`memory/logs/<date>.md`, `memory/summary/<date>.md`), and the harness writes them. Their contracts
 * are `DAILY_LOG_CONTRACT` and `DAILY_SUMMARY_CONTRACT` below.
 */
export const MANAGED_FILE_CONTRACTS = {
  "PROJECT.md": {
    name: "PROJECT.md",
    // Holds the role in this project and its absolute rules.
    // Not here: sponge's instructions common to all projects — they are not written into project files.
    // Written in place: the agent writes it with file tools or the shell. Over the cap: a health signal only.
    requiredHeadings: ["## Identity", "## Always", "## Never"],
    cap: { kind: "soft", budgetKey: "projectMd" },
    injected: true,
  },
  "STRUCTURE.md": {
    name: "STRUCTURE.md",
    // Holds the list of work folders — one table row per folder (name · what goes there · file naming).
    // Not here: files and folders sponge created, and placement rules common to all projects.
    // Written in place: the agent writes it with file tools or the shell. Over the cap: the write is refused or rolled back.
    requiredHeadings: [STRUCTURE_PROJECT_HEADING, STRUCTURE_SHARED_HEADING],
    cap: { kind: "hard", maxRowsPerTable: STRUCTURE_MAX_ROWS_PER_TABLE },
    injected: true,
  },
  "todo.md": {
    name: "todo.md",
    // Holds work in progress.
    // Not here: the record of finished work — the daily log keeps it.
    // Written by appending: the agent writes it with file tools or the shell. Over the cap: a health signal only.
    requiredHeadings: [],
    cap: { kind: "soft", budgetKey: "todoMd" },
    injected: true,
  },
  "memory.md": {
    name: "memory.md",
    // Holds facts learned in this project.
    // Not here: what happened on a given day — that goes to the daily log.
    // Written in place: distillation rewrites it. Over the cap: distillation shrinks it.
    requiredHeadings: [],
    cap: { kind: "soft", budgetKey: "memoryMd" },
    injected: true,
  },
} as const satisfies Record<string, FileContract>;

export type ManagedFileName = keyof typeof MANAGED_FILE_CONTRACTS;

export const MANAGED_FILE_NAMES = Object.keys(MANAGED_FILE_CONTRACTS) as readonly ManagedFileName[];

/**
 * Managed files whose contract says `injected: true` — the only names the context assembly may read from a
 * project folder (`ProjectContextService.readInjected`). Injecting a new file therefore means marking its
 * contract, and that same mark puts it in the instruction layer a scheduled run cannot change (spec PM-25).
 */
export type InjectedFileName = {
  [K in ManagedFileName]: (typeof MANAGED_FILE_CONTRACTS)[K]["injected"] extends true ? K : never;
}[ManagedFileName];

/** Runtime half of `InjectedFileName`, in table order. */
export const INJECTED_FILE_NAMES: readonly InjectedFileName[] = MANAGED_FILE_NAMES.filter(
  (name): name is InjectedFileName => MANAGED_FILE_CONTRACTS[name].injected,
);

/**
 * Contract of the daily log (`memory/logs/<date>.md`): sponge appends each turn and weekly distillation reads it.
 * Only the tail of today's log is injected; yesterday reaches the prompt as the daily summary.
 */
export const DAILY_LOG_CONTRACT: FileContract = {
  name: "memory/logs/<date>.md",
  // Holds what happened that day.
  // Written by appending: sponge writes it. No cap on the file: only a bounded tail is injected.
  requiredHeadings: [],
  cap: { kind: "harness" },
  injected: true,
};

/**
 * Contract of the daily summary (`memory/summary/<date>.md`): sponge writes it once from that day's log, task by
 * task, and injects yesterday's into the owner's sessions. Its size is held by the writer (a fixed cut in
 * `core/projects/daily-summary.ts`).
 */
export const DAILY_SUMMARY_CONTRACT: FileContract = {
  name: "memory/summary/<date>.md",
  // Holds what each task of one day came to, and where its detail is in that day's log.
  // Not here: the turns themselves — the daily log keeps them.
  // Written in place: sponge writes it, already cut to size.
  requiredHeadings: [],
  cap: { kind: "harness" },
  injected: true,
};

/** Hard caps of the user profile (`USER.md`): the whole file, and one line of it, in characters. */
export const USER_PROFILE_MAX_LINES = 12;
export const USER_PROFILE_MAX_LINE_CHARS = 80;
/** Free lines the profile can hold below the fixed slots (the cap minus the title, a blank line and five slots). */
export const USER_PROFILE_MAX_FREE_LINES = 5;
/**
 * Caps on the **value** of the two free-text slots that are written without an approval window. They
 * are narrower than the line cap so that a sentence does not fit (spec PM-20).
 */
export const USER_PROFILE_NAME_MAX_CHARS = 30;
export const USER_PROFILE_LANGUAGE_TONE_MAX_CHARS = 40;

/**
 * Contract of the user profile — `USER.md` in the shared zone, loaded into every project of the owner.
 *
 * It is the one write route that crosses project isolation, so it is written only by the
 * `user_profile_update` tool, only in the owner's own conversation, and its caps are hard: a write
 * that would exceed them is refused (`core/projects/user-profile.ts` decides).
 */
export const USER_PROFILE_CONTRACT: FileContract = {
  name: "USER.md",
  // Holds the user's profile and preferences that hold in every project and stay true for months.
  // Not here: what belongs to one project (its memory.md) or to one day (the daily log), and facts, history or dates.
  // Written in place: only a dedicated tool writes it; file tools and the shell are refused. Over the cap: the write is refused or rolled back.
  requiredHeadings: [],
  cap: { kind: "hard", maxLines: USER_PROFILE_MAX_LINES, maxLineChars: USER_PROFILE_MAX_LINE_CHARS },
  injected: true,
};

export function contractOf(file: ManagedFileName): FileContract {
  return MANAGED_FILE_CONTRACTS[file];
}

export function isManagedFileName(name: string): name is ManagedFileName {
  return Object.hasOwn(MANAGED_FILE_CONTRACTS, name);
}

const MANAGED_FILE_BY_LOWERCASE: ReadonlyMap<string, ManagedFileName> = new Map(
  MANAGED_FILE_NAMES.map((name) => [name.toLowerCase(), name]),
);

/**
 * Maps a name differing only in letter case to its canonical spelling, or undefined if not managed.
 *
 * The watch regex has the `i` flag, so it also matches `TODO.MD` (on a case-insensitive
 * filesystem, it is the same file). Using the matched text as is would make later code that keys on
 * the canonical name (`contractOf`, the store, comparisons) mismatch, so the detector returns the
 * canonical spelling through this function. Exact-match checks use `isManagedFileName`.
 */
export function canonicalManagedFileName(name: string): ManagedFileName | undefined {
  return MANAGED_FILE_BY_LOWERCASE.get(name.toLowerCase());
}

/** Regex alternation fragment — `PROJECT\.md|STRUCTURE\.md|todo\.md|memory\.md`. */
export function managedFileAlternation(): string {
  return MANAGED_FILE_NAMES.map(escapeRegExp).join("|");
}

/**
 * Reserved names — files and folders that sponge creates and manages directly under the project folder
 * (the spec's "skeleton").
 *
 * Taken from the template version table (`TEMPLATE_VERSIONS`), version by version: that table records which
 * version made each name sponge's, so an older project can be checked for the names it has not received
 * (`skeleton-names.ts`). The managed files, the personal layer, the skills folder and the archive folder each
 * keep their own constant; the tooling gate `test/tooling/skeleton-versions.test.ts` holds them equal to the table.
 *
 * The archive folder keeps what the structure review set aside instead of deleting (`movableContents`): the
 * agent can neither move nor delete the folder, and cannot delete anything inside it, but can take an archived
 * file back out with `move_file`.
 */
export const RESERVED_ENTRIES: readonly ReservedEntry[] = TEMPLATE_VERSIONS.flatMap((row) => row.added);

export function isReservedEntryName(name: string): boolean {
  return RESERVED_ENTRIES.some((entry) => entry.name === name);
}

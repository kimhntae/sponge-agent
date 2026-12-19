/**
 * contracts/projects/template-versions.ts
 *
 * The template versions of a project and the skeleton names each one added — **the one record of which
 * version made which name sponge's.** `CURRENT_TEMPLATE_VERSION` (re-exported by `manifest.ts`) and the
 * skeleton list `RESERVED_ENTRIES` (`core/projects/file-contracts.ts`) are both derived from this table.
 *
 * ## Why the names are recorded per version
 *
 * Skeleton names sit directly under the project folder, where the user's own folders sit too. A name
 * added after a project was created may already be the user's: before that version sponge never made it.
 * So a project whose stored version is older than the version of a name has not received that name yet,
 * and `core/projects/skeleton-names.ts` decides from this table which names to check against its folder.
 *
 * ## Adding a skeleton name — the procedure (the tooling gate `test/tooling/skeleton-versions.test.ts`
 * points here when it fails)
 *
 * 1. **Add a new row** with the next version and the name in `added`. Never edit a row that exists: a
 *    released version is what existing projects were created with. The gate holds a copy of every row.
 * 2. The constant the feature uses for the name must spell the same name; the gate compares the
 *    feature constants with this table.
 * 3. **The feature that uses the name asks `SkeletonNames.usable(projectId, name)`** (`app/projects/skeleton-names.ts`)
 *    before it reads or makes it. In an older project the name may be the user's folder: until the user
 *    moves it away (the structure review proposes the move, `/structure` applies it), that feature stays
 *    off in that project and everything else runs as the new version.
 * 4. The agent is told through the health signal `skeleton_name_held`; the user guide
 *    (`docs/<lang>/10-folder-access.md`) explains what happens. Nothing else needs to change for either.
 * 5. The agent's guards follow on their own: the delete guard, the shell move and delete rules and the
 *    pre-exec injection block get the project's held names with the session's path view
 *    (`PathGrantView.heldSkeletonNames`) and treat a held entry as the user's (T-1431). The write watch does
 *    the same through `heldNames`.
 *
 * A row may also change the project files without adding a name (versions 3 and 4). Its `migration` says what
 * was done by hand to existing projects; after release that text is the spec of the migration code.
 */

/** One name directly under the project folder, with data on whether it is a file or a directory. */
export interface ReservedEntry {
  readonly name: string;
  readonly kind: "file" | "dir";
  /**
   * For a folder: whether the files inside may be moved out. The folder itself is skeleton either way —
   * the agent can neither move nor delete it — and **deleting** anything inside it is always refused;
   * what this flag opens is only taking a file back out with `move_file`. Absent means everything under the folder
   * is skeleton too: nothing inside can be moved or deleted.
   */
  readonly movableContents?: true;
}

export interface TemplateVersion {
  readonly version: number;
  /** The day the version was set (YYYY-MM-DD). */
  readonly date: string;
  /** Skeleton entries sponge started to make directly under the project folder at this version. */
  readonly added: readonly ReservedEntry[];
  /** What changed in the project files, and how existing projects were moved to it. */
  readonly migration: string;
}

export const TEMPLATE_VERSIONS: readonly TemplateVersion[] = [
  {
    version: 1,
    date: "2026-07-06",
    // `archive` was added on 2026-10-14 (#526) without a version bump. That was before release, so every
    // existing project counts as having it from the start, and it is recorded here.
    added: [
      { name: "PROJECT.md", kind: "file" },
      { name: "todo.md", kind: "file" },
      { name: "memory.md", kind: "file" },
      { name: "memory", kind: "dir" },
      { name: "skills", kind: "dir" },
      { name: "archive", kind: "dir", movableContents: true },
    ],
    migration: "The first version.",
  },
  {
    version: 2,
    date: "2026-10-11",
    added: [{ name: "STRUCTURE.md", kind: "file" }],
    migration:
      "The PROJECT.md headings changed to identity, must-do and must-never-do, and STRUCTURE.md was added. " +
      "By hand: append the two missing headings to the end of PROJECT.md (old text kept as is), create " +
      "STRUCTURE.md listing the work folders as rows, set templateVersion in project.json to 2.",
  },
  {
    version: 3,
    date: "2026-10-11",
    added: [],
    migration:
      "sponge writes the instructions common to all projects into the default prompt (prompts/base-prompt.md). " +
      "New project files match version 2 character for character; the bump surfaces projects still holding a " +
      "copy of the common instructions as template_outdated. By hand: in PROJECT.md, delete the copied common " +
      "lines under the old rules and operations-manual headings, remove a heading too if nothing else is under " +
      "it (user lines stay), set templateVersion to 3.",
  },
  {
    version: 4,
    date: "2026-11-21",
    added: [],
    migration:
      "T-1420: project.json no longer copies the four budget numbers; it keeps only locale, the language the " +
      "project was created in, and the budgets are derived on read (projectBudgets). Project files match " +
      "version 3; the bump surfaces projects still holding budgets as template_outdated — that key is not read " +
      "(such a file is read-only, as one with an unknown field), so without the bump an English project would " +
      "fall back to the base budgets. By hand, with " +
      "the gateway stopped, per project file: jq 'if .budgets.memoryMd == 32000 then .locale = \"en\" else " +
      ".locale = \"ko\" end | del(.budgets) | .templateVersion = 4'",
  },
];

/** Template version of newly created project files: the last row of the table. */
export const CURRENT_TEMPLATE_VERSION: number = TEMPLATE_VERSIONS[TEMPLATE_VERSIONS.length - 1]!.version;

/** The version that made this skeleton name sponge's, or `undefined` for a name that is not skeleton. Exact name. */
export function templateVersionOfName(name: string): number | undefined {
  return TEMPLATE_VERSIONS.find((row) => row.added.some((entry) => entry.name === name))?.version;
}

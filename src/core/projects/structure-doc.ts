/**
 * core/projects/structure-doc.ts
 *
 * Reads and checks `STRUCTURE.md`. Pure functions, no IO.
 *
 * `STRUCTURE.md` is the list of work folders in the project folder. It has two tables (project
 * folders and shared folders), and **one table row is one folder**. The harness must compare it
 * against the actual folder list (to detect drift), so it is a table that can be read mechanically
 * rather than free prose. The cap (`STRUCTURE_MAX_ROWS_PER_TABLE` rows per table, one row per
 * folder) is hard: writes that exceed it are rejected or reverted
 * (`app/security/workspace-rules-policy.ts`, `app/projects/write-guard-recorder.ts`).
 *
 * The parser is lenient: under a heading it only looks at lines starting with `|`, discards the
 * first such line as the header, and discards lines made only of `---` as separators.
 * Sentences outside the table are ignored. Being strict would mean that a one-line note the agent
 * leaves below the table makes the whole table unreadable.
 */
import {
  STRUCTURE_MAX_ROWS_PER_TABLE,
  STRUCTURE_PROJECT_HEADING,
  STRUCTURE_SHARED_HEADING,
  findRequiredHeading,
} from "./file-contracts.js";

export type StructureTableId = "project" | "shared";

export interface ParsedStructure {
  /**
   * Folder names from the project-folder table (normalized, in the order written).
   * `undefined` if the heading is absent.
   */
  readonly projectFolders: readonly string[] | undefined;
  /** Folder names from the shared-folder table. `undefined` if the heading is absent. */
  readonly sharedFolders: readonly string[] | undefined;
}

export type StructureViolation =
  | { readonly kind: "missing_heading"; readonly heading: string }
  | { readonly kind: "too_many_rows"; readonly table: StructureTableId; readonly count: number }
  | { readonly kind: "duplicate_folder"; readonly table: StructureTableId; readonly name: string };

/**
 * Normalizes a folder name into a comparable form: strips surrounding whitespace and backticks,
 * strips a trailing `/`, and applies NFC.
 *
 * NFC is needed because macOS directory listings return Hangul in decomposed form (NFD). Without
 * normalization, a Korean-named folder written in the table would still look like a folder missing
 * from the table. Comparison is case-sensitive.
 */
export function normalizeFolderName(raw: string): string {
  return raw.trim().replace(/^`+|`+$/g, "").trim().replace(/[/\\]+$/, "").normalize("NFC");
}

function tableRows(content: string, heading: string): string[] | undefined {
  const lines = content.split(/\r?\n/);
  const start = findRequiredHeading(lines, heading);
  if (start === -1) return undefined;
  const names: string[] = [];
  let sawHeader = false;
  for (const line of lines.slice(start + 1)) {
    const trimmed = line.trim();
    if (/^#{1,2}\s/.test(trimmed)) break;
    if (!trimmed.startsWith("|")) continue;
    if (!sawHeader) {
      sawHeader = true;
      continue;
    }
    const cells = trimmed.replace(/^\|/, "").replace(/\|$/, "").split("|");
    if (cells.every((cell) => /^\s*:?-{2,}:?\s*$/.test(cell))) continue;
    const name = normalizeFolderName(cells[0] ?? "");
    if (name) names.push(name);
  }
  return names;
}

export function parseStructureDoc(content: string): ParsedStructure {
  return {
    projectFolders: tableRows(content, STRUCTURE_PROJECT_HEADING),
    sharedFolders: tableRows(content, STRUCTURE_SHARED_HEADING),
  };
}

/** List of contract violations. An empty list means the format and caps are respected. */
export function checkStructureDoc(content: string): StructureViolation[] {
  const parsed = parseStructureDoc(content);
  const violations: StructureViolation[] = [];
  const tables: Array<[StructureTableId, string, readonly string[] | undefined]> = [
    ["project", STRUCTURE_PROJECT_HEADING, parsed.projectFolders],
    ["shared", STRUCTURE_SHARED_HEADING, parsed.sharedFolders],
  ];
  for (const [table, heading, rows] of tables) {
    if (rows === undefined) {
      violations.push({ kind: "missing_heading", heading });
      continue;
    }
    if (rows.length > STRUCTURE_MAX_ROWS_PER_TABLE) {
      violations.push({ kind: "too_many_rows", table, count: rows.length });
    }
    const seen = new Set<string>();
    for (const name of rows) {
      if (seen.has(name)) violations.push({ kind: "duplicate_folder", table, name });
      seen.add(name);
    }
  }
  return violations;
}

/**
 * Returns whether the hard cap (row count, one row per folder) is exceeded. If so, that write is
 * rejected or reverted. A missing heading is not included here.
 */
export function exceedsStructureCap(content: string): boolean {
  return checkStructureDoc(content).some((v) => v.kind === "too_many_rows" || v.kind === "duplicate_folder");
}

/**
 * Builds the content of an empty `STRUCTURE.md`: the headers of both tables and no rows. A new project
 * starts with it, and the write guard reverts to it when an over-cap file has no prior content.
 */
export function renderStructureMd(): string {
  return `# Structure

${STRUCTURE_PROJECT_HEADING}

| Folder | What goes here | File names |
|---|---|---|

${STRUCTURE_SHARED_HEADING}

| Folder | What it offers | File names |
|---|---|---|
`;
}

/** One row change to the project-folder table. */
export interface StructureRowChange {
  readonly action: "add" | "remove";
  readonly folder: string;
  /** What goes in the folder (`add` only). */
  readonly purpose?: string;
}

/** Why a row change was left out. */
export type StructureRowSkip = "already" | "cap" | "invalid" | "no_table";

export interface StructureRowsResult {
  readonly content: string;
  /** One outcome per change, in the order given. */
  readonly outcomes: ReadonlyArray<{ readonly applied: true } | { readonly applied: false; readonly reason: StructureRowSkip }>;
}

/** A cell that would break the row it is written into. */
function breaksRow(text: string): boolean {
  return /[|`\r\n]/.test(text);
}

/**
 * Applies row changes to the project-folder table of the **current** content, line by line. Everything
 * outside that table — the user's sentences, the shared-folder table — is left byte for byte.
 *
 * Removals are applied before additions, so a table at the cap can swap one row for another. A change
 * that is already true (the row is there, or already gone) is skipped as `already`, which makes
 * applying the same list twice a no-op. An addition that would pass the cap is skipped, never the
 * rows already there. The document is not redrawn: this is a line edit, not `renderStructureMd`.
 */
export function applyStructureRows(content: string, changes: readonly StructureRowChange[]): StructureRowsResult {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.split(/\r?\n/);
  const outcomes: Array<StructureRowsResult["outcomes"][number]> = changes.map(() => ({ applied: false, reason: "no_table" }));

  const heading = findRequiredHeading(lines, STRUCTURE_PROJECT_HEADING);
  // Lines of the table: the header, the separator, then the rows. `rowAt` maps a folder to its line.
  let lastTableLine = -1;
  let sawHeader = false;
  const rowAt = new Map<string, number>();
  if (heading !== -1) {
    for (let i = heading + 1; i < lines.length; i += 1) {
      const trimmed = lines[i]!.trim();
      if (/^#{1,2}\s/.test(trimmed)) break;
      if (!trimmed.startsWith("|")) continue;
      lastTableLine = i;
      if (!sawHeader) {
        sawHeader = true;
        continue;
      }
      const cells = trimmed.replace(/^\|/, "").replace(/\|$/, "").split("|");
      if (cells.every((cell) => /^\s*:?-{2,}:?\s*$/.test(cell))) continue;
      const name = normalizeFolderName(cells[0] ?? "");
      if (name && !rowAt.has(name)) rowAt.set(name, i);
    }
  }
  if (!sawHeader) return { content, outcomes };

  const removedLines = new Set<number>();
  const added: string[] = [];
  let rowCount = rowAt.size;
  const present = new Set(rowAt.keys());

  const order = [
    ...changes.map((change, index) => ({ change, index })).filter(({ change }) => change.action === "remove"),
    ...changes.map((change, index) => ({ change, index })).filter(({ change }) => change.action === "add"),
  ];
  for (const { change, index } of order) {
    const folder = normalizeFolderName(change.folder);
    if (!folder || breaksRow(folder) || (change.purpose !== undefined && breaksRow(change.purpose))) {
      outcomes[index] = { applied: false, reason: "invalid" };
      continue;
    }
    if (change.action === "remove") {
      const line = rowAt.get(folder);
      if (line === undefined || !present.has(folder)) {
        outcomes[index] = { applied: false, reason: "already" };
        continue;
      }
      removedLines.add(line);
      present.delete(folder);
      rowCount -= 1;
      outcomes[index] = { applied: true };
      continue;
    }
    if (present.has(folder)) {
      outcomes[index] = { applied: false, reason: "already" };
      continue;
    }
    if (rowCount >= STRUCTURE_MAX_ROWS_PER_TABLE) {
      outcomes[index] = { applied: false, reason: "cap" };
      continue;
    }
    added.push(`| ${folder}/ | ${(change.purpose ?? "").trim()} | |`);
    present.add(folder);
    rowCount += 1;
    outcomes[index] = { applied: true };
  }

  if (removedLines.size === 0 && added.length === 0) return { content, outcomes };
  const next: string[] = [];
  lines.forEach((line, i) => {
    if (!removedLines.has(i)) next.push(line);
    if (i === lastTableLine) next.push(...added);
  });
  return { content: next.join(eol), outcomes };
}

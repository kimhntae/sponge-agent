/**
 * core/projects/structure-review.ts
 *
 * The decisions of the weekly structure review (spec WM-04) — pure, no IO. The survey comes from
 * `platform/projects/home-survey.ts`, the model call is in `app/projects/structure-proposer.ts`, and
 * carrying a plan out is `app/projects/structure-review-service.ts`.
 *
 * ## What is decided here, and why not by the model
 *
 * - **Which files are unused** (`deriveReviewFacts`). A file is an archive candidate when it was last
 *   modified more than `STRUCTURE_REVIEW_STALE_DAYS` ago **and** none of the four project documents
 *   names it. This is a rule, so code applies it: the model may only choose among the candidates.
 *   When a comparison is uncertain (letter case, Unicode form, a bare file name) it errs towards
 *   "mentioned" — the wrong direction to err in is archiving a file someone uses.
 * - **Whether a plan may be stored** (`validateStructurePlan`). Each operation is checked against the
 *   survey; one that fails is dropped on its own and the rest stay. The checks run before the plan is
 *   stored, so the plan the user is shown is the plan that can be carried out.
 *
 * ## What no plan can touch
 *
 * The skeleton (`RESERVED_ENTRIES` — managed files, the personal layer, `skills/`, the archive folder),
 * anything under a dot name, and anything outside the project folder. This holds for where an
 * operation reads from **and** where it writes to: only an `archive` operation writes under the
 * archive folder, and its destination is computed here, not taken from the plan.
 *
 * One exception, for where a `move` reads from: an entry directly under the project folder whose name a
 * later template version made skeleton, while this project's user still holds it (`skeleton-names.ts`). It
 * is the user's, not skeleton, and moving it away is how the name is released. The plan may name it only
 * when the caller says the name is held; applying it checks that again.
 *
 * ## Path comparison
 *
 * macOS returns Hangul file names decomposed (NFD) while models and documents write them composed
 * (NFC), and the filesystem ignores letter case. Every comparison goes through `pathKey`, which
 * normalizes both. A stored plan keeps the name the survey saw, so the move finds the real file.
 */
import {
  isWellFormedStructureOp,
  type StructureFingerprint,
  type StructureOp,
  type StructureOpDraft,
} from "../../contracts/projects/structure-review.js";
import { templateVersionOfName } from "../../contracts/projects/template-versions.js";
import { localDayKey } from "./daily-log.js";
import {
  RESERVED_ENTRIES,
  STRUCTURE_ARCHIVE_DIR,
  STRUCTURE_MAX_ROWS_PER_TABLE,
  STRUCTURE_REVIEW_STALE_DAYS,
} from "./file-contracts.js";
import { normalizeFolderName, parseStructureDoc } from "./structure-doc.js";

/** One entry of the project folder, as the survey saw it. `path` is relative and `/`-separated. */
export interface SurveyEntry {
  readonly path: string;
  readonly kind: "file" | "dir";
  readonly size: number;
  readonly mtimeMs: number;
}

export interface HomeSurvey {
  readonly entries: readonly SurveyEntry[];
  /** The folder has more entries than the review looks at; no fact may be derived from it. */
  readonly truncated: boolean;
}

/** Bodies of the four project documents; an absent one counts as empty. */
export interface ReviewDocs {
  readonly project?: string;
  readonly structure?: string;
  readonly todo?: string;
  readonly memory?: string;
}

/** What the survey found that a plan could act on. Paths are the survey's own. */
export interface ReviewFacts {
  /** Files old enough and named nowhere — the only files an `archive` operation may take. */
  readonly staleFiles: readonly string[];
  /** Top-level folders missing from the `STRUCTURE.md` table. */
  readonly unlistedFolders: readonly string[];
  /** Folders the table lists that are not there. */
  readonly missingFolders: readonly string[];
  /** Files directly under the project folder. */
  readonly strayFiles: readonly string[];
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Comparable form of a path: composed Unicode, lower case. Never shown and never used to open a file. */
export function pathKey(path: string): string {
  return path.normalize("NFC").toLowerCase();
}

const RESERVED_KEYS: ReadonlySet<string> = new Set(RESERVED_ENTRIES.map((entry) => pathKey(entry.name)));

/**
 * Skeleton names a project's user can hold: those a version after the first added. A first-version name has
 * been sponge's in every project from its creation, so no plan may ever take it as a source.
 */
const HOLDABLE_KEYS: ReadonlySet<string> = new Set(
  RESERVED_ENTRIES.filter((entry) => (templateVersionOfName(entry.name) ?? 1) > 1).map((entry) => pathKey(entry.name)),
);

/** Whether a path is one holdable skeleton name directly under the project folder (any letter case). */
export function isHoldableSkeletonPath(path: string): boolean {
  return !path.includes("/") && HOLDABLE_KEYS.has(pathKey(path));
}

/** The canonical skeleton name of a holdable path (`Structure.md` → `STRUCTURE.md`), or `undefined`. */
export function holdableSkeletonName(path: string): string | undefined {
  if (!isHoldableSkeletonPath(path)) return undefined;
  return RESERVED_ENTRIES.find((entry) => pathKey(entry.name) === pathKey(path))?.name;
}

/**
 * Whether a plan may read from or write to this path: no segment starts with a dot, and the first
 * segment is not a skeleton name (in any letter case — `Memory.md` is the same file on this filesystem).
 */
export function isReviewablePath(path: string): boolean {
  const segments = path.split("/");
  if (segments.some((segment) => segment.startsWith("."))) return false;
  return !RESERVED_KEYS.has(pathKey(segments[0] ?? ""));
}

function isUnder(key: string, ancestorKey: string): boolean {
  return key.startsWith(`${ancestorKey}/`);
}

function overlaps(a: string, b: string): boolean {
  return a === b || isUnder(a, b) || isUnder(b, a);
}

/** Derives the facts a plan could act on. An empty result means there is nothing to propose. */
export function deriveReviewFacts(survey: HomeSurvey, docs: ReviewDocs, nowMs: number): ReviewFacts {
  const entries = survey.entries.filter((entry) => isReviewablePath(entry.path));
  const corpus = pathKey([docs.project, docs.structure, docs.todo, docs.memory].map((doc) => doc ?? "").join("\n"));
  const mentioned = (path: string): boolean => {
    const key = pathKey(path);
    return corpus.includes(key) || corpus.includes(key.slice(key.lastIndexOf("/") + 1));
  };
  const cutoff = nowMs - STRUCTURE_REVIEW_STALE_DAYS * DAY_MS;

  const staleFiles = entries
    .filter((entry) => entry.kind === "file" && entry.mtimeMs < cutoff && !mentioned(entry.path))
    .map((entry) => entry.path);
  const strayFiles = entries.filter((entry) => entry.kind === "file" && !entry.path.includes("/")).map((e) => e.path);

  // Without a readable table there is nothing to compare folders against; the health signal for a
  // damaged STRUCTURE.md already covers that case.
  const table = docs.structure === undefined ? undefined : parseStructureDoc(docs.structure).projectFolders;
  let unlistedFolders: string[] = [];
  let missingFolders: string[] = [];
  if (table !== undefined) {
    const listed = new Set(table.map(pathKey));
    const dirKeys = new Set(survey.entries.filter((entry) => entry.kind === "dir").map((entry) => pathKey(entry.path)));
    unlistedFolders = entries
      .filter((entry) => entry.kind === "dir" && !entry.path.includes("/") && !listed.has(pathKey(entry.path)))
      .map((entry) => entry.path);
    missingFolders = table.filter((name) => isReviewablePath(name) && !dirKeys.has(pathKey(name)));
  }
  return { staleFiles, unlistedFolders, missingFolders, strayFiles };
}

export function hasReviewFacts(facts: ReviewFacts): boolean {
  return (
    facts.staleFiles.length + facts.unlistedFolders.length + facts.missingFolders.length + facts.strayFiles.length > 0
  );
}

/** A short stable hash of a list of names. It tells two lists apart; it protects nothing. */
function hashNames(names: readonly string[]): string {
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (const name of names) {
    for (let i = 0; i <= name.length; i += 1) {
      const code = i === name.length ? 0x0a : name.charCodeAt(i);
      a = Math.imul(a ^ code, 0x01000193) >>> 0;
      b = Math.imul(b ^ code, 0x85ebca6b) >>> 0;
    }
  }
  return a.toString(16).padStart(8, "0") + b.toString(16).padStart(8, "0");
}

/**
 * Fingerprint of a folder from what it holds (`descendants`, with paths relative to the folder).
 *
 * The count, total size and latest time alone miss two changes: renaming a file inside, and editing
 * a file that is not the newest one without changing its size. So `names` hashes each file's name
 * together with its own size and time. Folder times are left out of the hash: they move whenever
 * a child does, which the child's line already says.
 */
export function dirFingerprint(descendants: readonly SurveyEntry[]): StructureFingerprint {
  const names = descendants
    .map((entry) =>
      entry.kind === "dir"
        ? `d:${entry.path.normalize("NFC")}`
        : `f:${entry.path.normalize("NFC")}:${entry.size}:${entry.mtimeMs}`,
    )
    .sort();
  return {
    kind: "dir",
    entries: descendants.length,
    size: descendants.reduce((sum, entry) => sum + (entry.kind === "file" ? entry.size : 0), 0),
    mtimeMs: descendants.reduce((latest, entry) => Math.max(latest, entry.mtimeMs), 0),
    names: hashNames(names),
  };
}

/** Fingerprint of one surveyed entry. */
export function fingerprintOf(survey: HomeSurvey, entry: SurveyEntry): StructureFingerprint {
  if (entry.kind === "file") return { kind: "file", size: entry.size, mtimeMs: entry.mtimeMs };
  const prefix = `${entry.path}/`;
  return dirFingerprint(
    survey.entries
      .filter((other) => other.path.startsWith(prefix))
      .map((other) => ({ ...other, path: other.path.slice(prefix.length) })),
  );
}

/** Whether a source still looks as it did when surveyed. `undefined` means it is not there. */
export function sameFingerprint(a: StructureFingerprint | undefined, b: StructureFingerprint | undefined): boolean {
  if (a === undefined || b === undefined || a.kind !== b.kind) return false;
  if (a.kind === "file" && b.kind === "file") return a.size === b.size && a.mtimeMs === b.mtimeMs;
  if (a.kind === "dir" && b.kind === "dir") {
    return a.entries === b.entries && a.size === b.size && a.mtimeMs === b.mtimeMs && a.names === b.names;
  }
  return false;
}

export interface ValidatedPlan {
  readonly ops: StructureOp[];
  /** How many proposed operations were left out. */
  readonly dropped: number;
}

type Accepted = { readonly draftIndex: number; readonly op: StructureOpDraft; readonly source?: StructureFingerprint; readonly deps: number[] };

/**
 * Keeps the operations of a proposed plan that may be stored and drops the rest, one by one.
 *
 * What survives satisfies, for every operation: its source is in the survey and reviewable; an
 * `archive` source is one of `facts.staleFiles`; its destination is reviewable, is not there yet, and
 * is not directly under the project folder when it is a file; no two operations share or nest a
 * source or a destination; and the `STRUCTURE.md` table stays within its cap. `dependsOn` lists the
 * operations (by their final number) that make a folder this one needs.
 *
 * `held` lists the skeleton names this project's user holds: a `move` may take such an entry (directly
 * under the project folder) as its source. Nothing else about the move is relaxed.
 */
export function validateStructurePlan(
  drafts: readonly StructureOpDraft[],
  survey: HomeSurvey,
  facts: ReviewFacts,
  structureContent: string | undefined,
  held: readonly string[] = [],
): ValidatedPlan {
  const heldKeys = new Set(held.map(pathKey));
  const byKey = new Map<string, SurveyEntry>();
  for (const entry of survey.entries) byKey.set(pathKey(entry.path), entry);
  const staleKeys = new Set(facts.staleFiles.map(pathKey));
  const table = structureContent === undefined ? undefined : parseStructureDoc(structureContent).projectFolders;

  const accepted: Accepted[] = [];
  const sources: string[] = [];
  const dests: string[] = [];
  /** Folders the plan makes (a `mkdir`, or the destination of a folder move) → index in `accepted`. */
  const created = new Map<string, number>();

  /** No existing ancestor of the path is a file, and the path does not sit inside a source being moved away. */
  const freeToWrite = (key: string): boolean => {
    if (byKey.has(key) || dests.includes(key) || created.has(key)) return false;
    if (sources.some((source) => overlaps(key, source))) return false;
    const parts = key.split("/");
    for (let depth = 1; depth < parts.length; depth += 1) {
      if (byKey.get(parts.slice(0, depth).join("/"))?.kind === "file") return false;
    }
    return true;
  };
  const makers = (key: string): number[] =>
    [...created.entries()].filter(([made]) => key === made || isUnder(key, made)).map(([, index]) => index);

  const rows: Array<{ draftIndex: number; op: Extract<StructureOpDraft, { kind: "structureRow" }> }> = [];

  drafts.forEach((op, draftIndex) => {
    if (!isWellFormedStructureOp(op)) return;
    if (op.kind === "structureRow") {
      rows.push({ draftIndex, op });
      return;
    }
    if (op.kind === "mkdir") {
      const key = pathKey(op.path);
      if (!isReviewablePath(op.path) || !freeToWrite(key)) return;
      const deps = makers(key);
      created.set(key, accepted.length);
      accepted.push({ draftIndex, op: { ...op, path: op.path.normalize("NFC") }, deps });
      return;
    }
    const sourcePath = op.kind === "archive" ? op.path : op.from;
    const sourceKey = pathKey(sourcePath);
    const entry = byKey.get(sourceKey);
    if (!entry) return;
    const heldSource = op.kind === "move" && isHoldableSkeletonPath(entry.path) && heldKeys.has(sourceKey);
    if (!isReviewablePath(entry.path) && !heldSource) return;
    if (sources.some((source) => overlaps(sourceKey, source))) return;
    // A source that an earlier operation writes to (A→B then B→C) would depend on the order of two moves.
    if (dests.some((dest) => overlaps(sourceKey, dest)) || makers(sourceKey).length > 0) return;

    if (op.kind === "archive") {
      if (entry.kind !== "file" || !staleKeys.has(sourceKey)) return;
      sources.push(sourceKey);
      accepted.push({ draftIndex, op: { ...op, path: entry.path }, source: fingerprintOf(survey, entry), deps: [] });
      return;
    }

    const destKey = pathKey(op.to);
    if (!isReviewablePath(op.to) || overlaps(destKey, sourceKey) || !freeToWrite(destKey)) return;
    // A file may not land directly under the project folder (spec WM-03).
    if (entry.kind === "file" && !op.to.includes("/")) return;
    const deps = makers(destKey);
    sources.push(sourceKey);
    dests.push(destKey);
    if (entry.kind === "dir") created.set(destKey, accepted.length);
    accepted.push({
      draftIndex,
      op: { ...op, from: entry.path, to: op.to.normalize("NFC") },
      source: fingerprintOf(survey, entry),
      deps,
    });
  });

  // Table rows: removals are counted before additions, as they are applied.
  if (table !== undefined) {
    const listed = new Set(table.map(pathKey));
    let count = table.length;
    const acceptRow = (row: (typeof rows)[number], deps: number[]): void => {
      accepted.push({ draftIndex: row.draftIndex, op: { ...row.op, folder: normalizeFolderName(row.op.folder) }, deps });
    };
    for (const row of rows.filter((candidate) => candidate.op.action === "remove")) {
      const folder = normalizeFolderName(row.op.folder);
      const key = pathKey(folder);
      if (!folder || !isReviewablePath(folder) || !listed.has(key)) continue;
      // A row leaves the table only when its folder is gone, or this plan moves it away.
      if (byKey.get(key)?.kind === "dir" && !sources.includes(key)) continue;
      listed.delete(key);
      count -= 1;
      acceptRow(row, []);
    }
    for (const row of rows.filter((candidate) => candidate.op.action === "add")) {
      const folder = normalizeFolderName(row.op.folder);
      const key = pathKey(folder);
      if (!folder || !isReviewablePath(folder) || listed.has(key) || /[|`]/.test(`${folder}${row.op.purpose ?? ""}`)) continue;
      const exists = byKey.get(key)?.kind === "dir" && !sources.includes(key);
      const maker = created.get(key);
      if (!exists && maker === undefined) continue;
      if (count >= STRUCTURE_MAX_ROWS_PER_TABLE) continue;
      listed.add(key);
      count += 1;
      acceptRow(row, exists || maker === undefined ? [] : [maker]);
    }
  }

  // Numbers follow the order the model gave; dependencies are rewritten to those numbers.
  const ordered = accepted.map((item, acceptedIndex) => ({ item, acceptedIndex })).sort((x, y) => x.item.draftIndex - y.item.draftIndex);
  const numberOf = new Map(ordered.map(({ acceptedIndex }, position) => [acceptedIndex, position + 1]));
  const ops = ordered.map(({ item }): StructureOp => {
    const dependsOn = [...new Set(item.deps.map((index) => numberOf.get(index)!))].sort((x, y) => x - y);
    if (item.op.kind === "archive" || item.op.kind === "move") return { ...item.op, source: item.source!, dependsOn };
    return { ...item.op, dependsOn };
  });
  return { ops, dropped: drafts.length - ops.length };
}

/**
 * Whether a stored operation still obeys the rules that do not need the survey: its paths are
 * well-formed and reviewable. A stored plan is checked again when read, so a file edited by hand
 * cannot aim an operation at the skeleton or outside the project folder.
 *
 * A `move` from a holdable skeleton name directly under the project folder passes here, because a held name
 * can only be told from the project's record: applying such a move first checks that the name is still
 * held (`app/projects/structure-review-service.ts`), and undoing it puts the user's entry back only where
 * nothing is in the way.
 */
export function isStoredOpSafe(op: StructureOp): boolean {
  if (!isWellFormedStructureOp(op)) return false;
  if (op.kind === "move") return (isReviewablePath(op.from) || isHoldableSkeletonPath(op.from)) && isReviewablePath(op.to);
  if (op.kind === "structureRow") return isReviewablePath(op.folder);
  return isReviewablePath(op.path);
}

/** Where an archived file goes: `archive/<date applied>/<its former path>`. */
export function archiveDestination(path: string, appliedAt: Date): string {
  return `${STRUCTURE_ARCHIVE_DIR}/${localDayKey(appliedAt)}/${path}`;
}

const APPLY_RANK: Record<StructureOp["kind"], number> = { mkdir: 0, move: 1, archive: 2, structureRow: 3 };

/**
 * The order operations are carried out in: folders first, then moves, then archiving, then the table.
 * Undo walks the application record backwards.
 */
export function applyOrder<T extends { readonly op: StructureOp; readonly number: number }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => APPLY_RANK[a.op.kind] - APPLY_RANK[b.op.kind] || a.number - b.number);
}

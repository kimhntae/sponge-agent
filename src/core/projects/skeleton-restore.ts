/**
 * core/projects/skeleton-restore.ts
 *
 * The verdict of the after-command skeleton check — pure, no IO (spec WM-03, T-1741).
 *
 * The shell's move and delete bans on the skeleton (`classifySkeletonRemoval` in `workspace-rules.ts`) read the
 * command string, and the shell is an open language: `python3 -c 'os.unlink(...)'`, `find -delete`, `git rm`, a
 * path behind a variable or a relative path after `cd` all slip past it. This layer does not read the command at
 * all. Before each bash command the skeleton is held in a restore point (`platform/projects/skeleton-restore-point.ts`);
 * after it, what is gone is put back and the tool result says so. User decision 2026-11-29: the string reading
 * stays as the guide that refuses in advance and says why; this layer is what keeps the guarantee whatever the
 * command's shape or the kernel.
 *
 * ## What is checked (`skeletonRestoreScope`)
 *
 * The reserved entries (`RESERVED_ENTRIES`) without the names this project's user holds — those are the user's.
 *   - A file: the file itself.
 *   - The personal-layer folder (`memory/`): the folder and everything under it — the spec's skeleton includes
 *     every file under it (spec WM-03 and its definition of the skeleton).
 *   - The archive folder (`movableContents`): the folder and everything under it. A file is taken out of it with
 *     `move_file`, never by a shell command.
 *   - Any other folder (`skills/`): the folder only. Skill files are not skeleton, and sponge moves them itself
 *     (`.trash`), so restoring them would bring a deleted skill back.
 *
 * ## Moved or deleted, it is put back (`planSkeletonRestore`)
 *
 * An entry that is gone is put back at its own path, and whatever it was moved to is left alone — the destination
 * is never read from the command. This holds inside `archive/` too (T-1771, user decision D61), where taking a
 * file out is allowed but only by a declared move (`move_file`, judged by `core/security/delete-guard.ts`). What a
 * command leaves behind does not say which of the two it meant: a copy and delete looks like a delete. Until
 * T-1771 a kept hard-link count was read as "taken out", so the same `mv` was kept or undone depending on whether
 * it crossed a filesystem or mount.
 *
 * ## Moves sponge made meanwhile are left alone (T-1776, user decision D76)
 *
 * `move_file` and the structure review can take something out of `archive/` while a command runs. They tell the
 * running checks after the move succeeded (`DeclaredMove`), and what they took out is not put back.
 *   - Only told paths under a `movable` folder count. One that names that folder itself, or anything else in the
 *     skeleton, is ignored.
 *   - A move covers what it moved and no more: a file or a removed empty folder covers its own path, a moved folder
 *     also everything under it. Parents and siblings are not covered. An emptied folder must not cover what was in
 *     it: the command may be what emptied it, and that is put back, with the folder as its parent.
 *   - Something moved back in is checked again, with everything under it. The last move that covers an entry
 *     decides.
 *   - Paths are compared in NFC: a name can be stored in one Unicode form and asked for in the other. Letter case
 *     counts, because `a.md` and `A.md` can be two files; a path told in another case is put back as before.
 *
 * ## In place means the same kind (T-1769)
 *
 * Something at the path is not enough: an entry is in place only when the same kind is there and every folder above
 * it is a real folder. Under a symbolic link a path would be looked up, and put back, on the link's other side —
 * possibly outside the project — so what is under anything but a folder counts as gone.
 *   - A symbolic link at the entry, or at a folder to be made again, is removed first (`links`): nothing is lost
 *     with it.
 *   - Any other kind (a file where a folder was, or the reverse) is never overwritten: `blocked`, reported as not
 *     put back. Only the topmost blocked entry is listed, not what is under it.
 *
 * ## Content that came back changed (T-1769)
 *
 * A hard link shares its content with the original, so a file emptied and then deleted is empty in the point too.
 * The managed files come back from the copy taken before the command (`app/projects/command-originals.ts`). The
 * other files have no earlier copy, and spec WM-03 does not stop content changes: when the size or mtime of the
 * point's link is not what it was when taken, the file is in `changed` and the notice says so.
 *
 * Limits:
 *   - The told path decides, not the content: when a command replaced a file in `archive/` and a tool then took the
 *     new one out, the replaced one is not put back, as when the new one had stayed in place.
 *   - A file a command takes out of `archive/` ends up at both paths. The notice says so and names the tool
 *     (`takeOut`).
 *   - A new file put where one was moved away counts as in place: the check compares kinds, not contents.
 *   - A change that leaves both size and mtime as they were is not seen as changed.
 */
import { MODEL_COPY } from "../../contracts/model-copy/catalog.js";
import { fillTemplate } from "../text/template.js";
import { RESERVED_ENTRIES } from "./file-contracts.js";
import { PERSONAL_LAYER_ENTRIES } from "./personal-layer.js";
import { holdsSkeletonName } from "./skeleton-names.js";

/**
 * How much of a skeleton folder the check covers: everything under it (`kept`, `movable`) or nothing under it. The
 * two are put back alike; for `movable` (`archive/`) the notice also says how to take a file out.
 */
export type SkeletonFolderContents = "kept" | "movable" | "none";

export type SkeletonRestoreScope = {
  /** Skeleton files directly under the project folder. */
  readonly files: readonly string[];
  /** Skeleton folders directly under the project folder, with how much of their contents is covered. */
  readonly folders: readonly { readonly name: string; readonly contents: SkeletonFolderContents }[];
};

const PERSONAL_FOLDERS: ReadonlySet<string> = new Set(
  PERSONAL_LAYER_ENTRIES.filter((entry) => entry.kind === "dir").map((entry) => entry.name),
);

/** What the check covers in a project whose user holds `held`. */
export function skeletonRestoreScope(held: readonly string[]): SkeletonRestoreScope {
  const entries = RESERVED_ENTRIES.filter((entry) => !holdsSkeletonName(held, entry.name));
  return {
    files: entries.filter((entry) => entry.kind === "file").map((entry) => entry.name),
    folders: entries
      .filter((entry) => entry.kind === "dir")
      .map((entry) => ({
        name: entry.name,
        contents: entry.movableContents ? "movable" : PERSONAL_FOLDERS.has(entry.name) ? "kept" : "none",
      })),
  };
}

/** What is at a path, without following a link there. `other` is neither a file, a folder nor a link. */
export type SkeletonEntryKind = "file" | "dir" | "link" | "other";

/** What tells that a file's content changed, without reading it. */
export type SkeletonFileStamp = { readonly size: number; readonly mtimeMs: number };

/** One entry the restore point holds, by its path relative to the project folder (`/`-separated). */
export type RestorePointEntry = {
  readonly path: string;
  readonly kind: "file" | "dir";
  /** The size and mtime of the point's hard link when taken; absent for a copy, which the command cannot change. */
  readonly stamp?: SkeletonFileStamp;
};

/**
 * A move sponge made while a command ran, by paths relative to the project folder (`/`-separated). `out`: the entry
 * left this path (`self`: only this path, `tree`: everything under it too). `in`: something was moved to this path.
 */
export type DeclaredMove =
  | { readonly kind: "out"; readonly path: string; readonly covers: "self" | "tree" }
  | { readonly kind: "in"; readonly path: string };

/** What the project folder looks like after the command. */
export type SkeletonAfterState = {
  /** False while the project folder itself is gone (the project is being deleted) — nothing is put back. */
  readonly homeExists: boolean;
  /**
   * What is at this relative path now; `undefined` when nothing is. A link at the path itself is not followed, but
   * one above it is — the verdict checks the folders above.
   */
  readonly kind: (path: string) => SkeletonEntryKind | undefined;
  /** The size and mtime of the point's hard link for this file now; absent when unknown. */
  readonly stamp: (path: string) => SkeletonFileStamp | undefined;
};

/**
 * What to put back: folders first (parents before children), then files. Each optional list is present only when it
 * is not empty.
 */
export type SkeletonRestorePlan = {
  readonly folders: readonly string[];
  readonly files: readonly string[];
  /** Paths in `folders` or `files` where a symbolic link stands now: it is removed first. */
  readonly links?: readonly string[];
  /** Entries not put back because another kind stands there or above; nothing under a listed one is listed. */
  readonly blocked?: readonly string[];
  /** Paths in `files` whose content in the point changed during the command. */
  readonly changed?: readonly string[];
};

const EMPTY_PLAN: SkeletonRestorePlan = { folders: [], files: [] };

function topName(entryPath: string): string {
  return entryPath.split("/")[0] ?? entryPath;
}

function ancestors(entryPath: string): string[] {
  const parts = entryPath.split("/");
  return parts.slice(1).map((_, index) => parts.slice(0, index + 1).join("/"));
}

/** Whether the point's content of a file is not what it was when the point was taken. */
function contentChanged(entry: RestorePointEntry, after: SkeletonAfterState): boolean {
  if (entry.stamp === undefined) return false;
  const now = after.stamp(entry.path);
  return now !== undefined && (now.size !== entry.stamp.size || now.mtimeMs !== entry.stamp.mtimeMs);
}

/** `after.kind`, except that nothing is at a path whose parents are not all folders. Looks each path up once. */
function kindsUnderFolders(after: SkeletonAfterState): SkeletonAfterState["kind"] {
  const seen = new Map<string, SkeletonEntryKind | undefined>();
  const kindAt = (entryPath: string): SkeletonEntryKind | undefined => {
    if (seen.has(entryPath)) return seen.get(entryPath);
    const parent = ancestors(entryPath).at(-1);
    const kind = parent === undefined || kindAt(parent) === "dir" ? after.kind(entryPath) : undefined;
    seen.set(entryPath, kind);
    return kind;
  };
  return kindAt;
}

/** Whether a declared move took this entry out and nothing was moved back in since. See the header. */
function takenOutCheck(
  moves: readonly DeclaredMove[],
  contentsOf: ReadonlyMap<string, SkeletonFolderContents>,
): (entryPath: string) => boolean {
  const told = moves
    .map((move) => ({ ...move, path: move.path.normalize("NFC") }))
    .filter((move) => move.path.includes("/") && contentsOf.get(topName(move.path)) === "movable");
  if (told.length === 0) return () => false;
  return (entryPath) => {
    const target = entryPath.normalize("NFC");
    const last = told.findLast(
      (move) =>
        move.path === target || ((move.kind === "in" || move.covers === "tree") && target.startsWith(`${move.path}/`)),
    );
    return last?.kind === "out";
  };
}

/**
 * What to put back after a command, from the restore point taken before it, the folder after it and the moves
 * sponge made meanwhile.
 */
export function planSkeletonRestore(
  entries: readonly RestorePointEntry[],
  after: SkeletonAfterState,
  scope: SkeletonRestoreScope,
  moves: readonly DeclaredMove[] = [],
): SkeletonRestorePlan {
  if (!after.homeExists) return EMPTY_PLAN;
  const contentsOf = new Map(scope.folders.map((folder) => [folder.name, folder.contents]));
  const kindAt = kindsUnderFolders(after);
  const isTakenOut = takenOutCheck(moves, contentsOf);
  const folders = new Set<string>();
  const files: string[] = [];
  const links = new Set<string>();
  const blocked = new Set<string>();
  const changed: string[] = [];
  for (const entry of entries) {
    const current = kindAt(entry.path);
    if (current === entry.kind) continue;
    const top = topName(entry.path);
    const contents = contentsOf.get(top);
    if (entry.path !== top && contents !== "kept" && contents !== "movable") continue;
    // Only this entry is left out: as a parent of one that is put back, it is made again below.
    if (isTakenOut(entry.path)) continue;
    const missingParents = ancestors(entry.path).filter((parent) => kindAt(parent) !== "dir");
    // Every path to be made again: nothing, or a link, must stand there.
    const toMake = [...missingParents, entry.path];
    if (toMake.some((target) => kindAt(target) !== undefined && kindAt(target) !== "link")) {
      blocked.add(entry.path);
      continue;
    }
    for (const target of toMake) if (kindAt(target) === "link") links.add(target);
    for (const parent of missingParents) folders.add(parent);
    if (entry.kind === "dir") {
      folders.add(entry.path);
      continue;
    }
    files.push(entry.path);
    if (contentChanged(entry, after)) changed.push(entry.path);
  }
  const depth = (entryPath: string): number => entryPath.split("/").length;
  const topmostBlocked = [...blocked].filter((entryPath) => !ancestors(entryPath).some((parent) => blocked.has(parent)));
  return {
    folders: [...folders].sort((a, b) => depth(a) - depth(b) || a.localeCompare(b)),
    files: files.sort(),
    ...(links.size > 0 ? { links: [...links].sort() } : {}),
    ...(topmostBlocked.length > 0 ? { blocked: topmostBlocked.sort() } : {}),
    ...(changed.length > 0 ? { changed: changed.sort() } : {}),
  };
}

/** Which of `files` are inside a folder whose contents may be taken out (`archive/`). */
export function takeOutFiles(files: readonly string[], scope: SkeletonRestoreScope): string[] {
  const movable = new Set(scope.folders.filter((folder) => folder.contents === "movable").map((folder) => folder.name));
  return files.filter((file) => movable.has(topName(file)));
}

function nameList(names: readonly string[]): string {
  const shown = names.slice(0, 5).join(", ");
  const rest =
    names.length > 5 ? fillTemplate(MODEL_COPY.results.skeletonRestoredNotice.more, { count: names.length - 5 }) : "";
  return `${shown}${rest}`;
}

/** What else the notice says about files that were put back. */
export type SkeletonRestoredDetail = {
  /** Put back with content the command had changed; sponge has no earlier copy. */
  readonly changed?: readonly string[];
  /** Put back into `archive/`: how to take a file out, and that what the command moved or copied is still there. */
  readonly takeOut?: readonly string[];
};

/**
 * The one line appended to the tool result: what was put back, what could not be, and what to know about the files
 * put back. Empty when nothing was gone. At most five names per part.
 */
export function renderSkeletonRestoredNotice(
  restored: readonly string[],
  failed: readonly string[],
  detail: SkeletonRestoredDetail = {},
): string {
  if (restored.length === 0 && failed.length === 0) return "";
  const copy = MODEL_COPY.results.skeletonRestoredNotice;
  const part = (template: string, names: readonly string[] = []): string[] =>
    names.length > 0 ? [fillTemplate(template, { names: nameList(names) })] : [];
  const parts = [
    ...part(copy.restored, restored),
    ...part(copy.failed, failed),
    ...part(copy.changed, detail.changed),
    ...part(copy.takeOut, detail.takeOut),
  ];
  return fillTemplate(copy.notice, { parts: parts.join("; ") });
}

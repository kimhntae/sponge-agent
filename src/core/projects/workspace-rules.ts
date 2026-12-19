/**
 * core/projects/workspace-rules.ts
 *
 * Verdicts that protect the skeleton of the home — pure functions, no IO (spec WM-03).
 *
 * The project folder is where the agent works freely, but its skeleton must stay intact: the files,
 * folders, and daily logs sponge creates cannot be moved, renamed, or deleted, and no new file can be
 * placed directly under the project folder except files sponge creates. Changing contents is not blocked,
 * even in the owner's own conversation. The skeleton's names and locations are the basis for context
 * assembly and distillation, so breaking them would silently change how the next session behaves.
 *
 * | Operation | File tools | Shell |
 * |---|---|---|
 * | Write a file directly under it | Rejected (`isStrayTopLevelWrite`); case-only variants get a reason naming the canonical name (`isCaseVariantTopLevelWrite`) | Not blocked; reported afterwards (`strayTopLevelFiles`) |
 * | Deleting skeleton | Rejected by `core/security/delete-guard.ts`, which uses the same name list | Rejected (`classifySkeletonRemoval`) |
 * | Moving or renaming skeleton | Rejected by the same delete guard (`move_file` declares its source as a delete) | Rejected (`classifySkeletonRemoval`) |
 *
 * The archive folder is skeleton as a folder, and deleting anything inside it is refused (`movableContents`,
 * `classifySkeletonRemoval` → `archive-content`). A file is taken out of it with `move_file` only. This reading does
 * not refuse a shell `mv` out of it, but the after-command check below puts the file back (T-1771).
 *
 * The shell is not blocked from creating files because many commands create temporary files directly under
 * the folder while working, and blocking them would break normal commands. Instead, newly created files are
 * reported in the tool result and also caught by the health signal (`lint.ts`) on the next turn.
 *
 * ⚠️ Limits of shell detection — it only catches cases where a path appears in the command string. Splitting
 * the path or going through variables, as in `cd memory && mv logs/2026-10-01.md old/`, misses it.
 * `find -delete`, `git rm` and a program run by an interpreter are not caught either. It is recorded as a known
 * limit in spec WM-03. What it misses is not left open: after every bash command the skeleton is checked against a
 * restore point and what is gone is put back (`core/projects/skeleton-restore.ts`, T-1741 — user decision
 * 2026-11-29). The reading here stays as the guide that refuses in advance and says why.
 */
import path from "node:path";
import { MODEL_COPY } from "../../contracts/model-copy/catalog.js";
import { fillTemplate } from "../text/template.js";
import { RESERVED_ENTRIES, canonicalManagedFileName, isManagedFileName } from "./file-contracts.js";
import { commandsWithEffect, readCommandPosition } from "../security/shell-command-reading.js";
import { readShellArgumentPieces, type ShellArgumentWord } from "../security/shell-write-targets.js";
import { expandShellBraces } from "../security/shell-brace-expansion.js";
import { escapeRegExp } from "../text/escape-regexp.js";
import { foldPathSpelling } from "../text/path-spelling.js";
import { PROJECTS_SEGMENT } from "./write-guard.js";
import { holdsSkeletonName } from "./skeleton-names.js";

/** Whether a name may sit directly under the project folder — a file sponge created, or a dot name. */
function isAllowedTopLevelFileName(name: string): boolean {
  return name.startsWith(".") || isManagedFileName(name);
}

/**
 * Whether this write tries to put a file that sponge did not create **directly under** the project folder.
 *
 * It does not check whether the file already exists — this function only looks at the shape (name) of the
 * given path. A file that is already in place is reported by the health signal, and the user decides whether
 * to move it.
 *
 * ⚠️ However, **the given path may already have passed through the filesystem**: file tools resolve paths
 * with `realpathSync.native` when they are declared (`toAbsolute` in `adapters/tools/fs/shared.ts`). On a
 * case-insensitive filesystem (macOS), passing an existing `STRUCTURE.md` as `structure.md` resolves to the
 * name on disk and is allowed here — it is an edit to the same file. If that managed file does not exist yet,
 * the original name remains and the write is rejected. So the same request can get different results
 * depending on the environment.
 *
 * @param absolutePath Absolute path reported by the tool
 * @param home This session's project folder (realpath). Do not guess it from the path shape
 *   (`projects/<name>/`) — if an approved outside folder happened to have the same shape
 *   (`~/projects/foo/a.txt`), normal writes to it would be blocked.
 */
export function isStrayTopLevelWrite(absolutePath: string, home: string): boolean {
  const resolved = path.resolve(absolutePath);
  if (path.dirname(resolved) !== path.resolve(home)) return false;
  return !isAllowedTopLevelFileName(path.basename(resolved));
}

/**
 * Of the writes that `isStrayTopLevelWrite` rejects, whether the name is a **case-only variant** of a file
 * sponge creates (`structure.md`, `Todo.md`). It does not change the verdict; it only splits these out so
 * the rejection reason can name the canonical name.
 *
 * On a case-insensitive filesystem (macOS), even when an existing managed file is opened under a
 * variant name, the tool resolves the path to the canonical name when declaring it (see
 * `isStrayTopLevelWrite`), so this branch is not reached. This branch is reached only on a
 * case-sensitive filesystem (Linux) or when that managed file does not exist yet — the two branches
 * of TC-HARN-14, verified by running it.
 */
export function isCaseVariantTopLevelWrite(absolutePath: string, home: string): boolean {
  if (!isStrayTopLevelWrite(absolutePath, home)) return false;
  return canonicalManagedFileName(path.basename(path.resolve(absolutePath))) !== undefined;
}

/** Top-level names that must not be there (shared by shell post-detection and the health signal). */
export function strayTopLevelFiles(fileNames: readonly string[]): string[] {
  return fileNames.filter((name) => !isAllowedTopLevelFileName(name.normalize("NFC")));
}

/**
 * Files newly created directly under the folder after a shell command ends. Takes the listings from
 * before and after the command and checks only the difference.
 */
export function newStrayTopLevelFiles(before: readonly string[], after: readonly string[]): string[] {
  const had = new Set(before);
  return strayTopLevelFiles(after.filter((name) => !had.has(name))).sort();
}

/** One line appended to the end of a tool result. Lists at most five names. */
export function renderStrayFileNotice(names: readonly string[]): string {
  const shown = names.slice(0, 5).join(", ");
  const rest =
    names.length > 5 ? fillTemplate(MODEL_COPY.results.strayFileNotice.more, { count: names.length - 5 }) : "";
  return fillTemplate(MODEL_COPY.results.strayFileNotice.notice, { shown, rest });
}

/**
 * What a shell removal verdict is about: a daily log, a file kept in the archive folder (only deleting it is
 * refused here; see the header for moving it out), or any other skeleton entry.
 */
export type SkeletonRemovalKind = "daily-log" | "archive-content" | "reserved";

/**
 * Commands that move or delete their operands — the vocabulary's deletes and moves (`shell-command-reading.ts`,
 * T-1584), by basename so `/bin/rm` counts.
 */
const REMOVAL_VERBS: ReadonlySet<string> = commandsWithEffect(["delete", "move"]);
/** The delete commands among them (the move command is left out). */
const DELETE_VERBS: ReadonlySet<string> = commandsWithEffect(["delete"]);
/**
 * A word after which the next word runs as a command wherever it stands in the piece (`echo x | xargs rm`
 * after other words, `find . -exec rm`) — this guard's own over-read on top of the shared command position.
 * The first alternative keeps what the regular expression this replaced matched, a word boundary before the
 * name (`/usr/bin/xargs`, `x-sudo`).
 */
const RUNS_NEXT_WORD = /(?:^|\W)(?:xargs|sudo|doas)$|^-(?:exec|execdir|ok|okdir)$/;

/**
 * Alternatives for skeleton paths — a file matches by its exact name, a folder matches everything under it.
 * `memory` (folder) and `memory.md` (file) are told apart because the pattern is anchored at the word's end.
 */
function skeletonAlternation(): string {
  return RESERVED_ENTRIES.filter((entry) => !entry.movableContents)
    .map((entry) =>
      entry.kind === "dir" ? String.raw`${escapeRegExp(entry.name)}(?:[/\\].*)?` : escapeRegExp(entry.name),
    )
    .join("|");
}

/** Skeleton folders whose contents may be moved out (`movableContents`) — the folder itself, with an optional slash. */
function movableFolderAlternation(): string {
  return RESERVED_ENTRIES.filter((entry) => entry.movableContents)
    .map((entry) => String.raw`${escapeRegExp(entry.name)}[/\\]?`)
    .join("|");
}

/** The same folders, as the stem of a path that goes **inside** them (a slash and at least one more character). */
function movableContentAlternation(): string {
  return RESERVED_ENTRIES.filter((entry) => entry.movableContents)
    .map((entry) => escapeRegExp(entry.name))
    .join("|");
}

/**
 * The front of a path that points at the skeleton, matched against one candidate text of a word
 * (`pathCandidates`). One of two forms:
 *   - A path relative to the project folder — the skeleton name comes right at the start (any leading `./`
 *     is already dropped). The shell starts in the project folder, so the most common form is
 *     `mv memory/logs/2026-10-01.md memory/old/`.
 *   - An absolute path — the skeleton name comes after `…/projects/<name>/`, anywhere in the text.
 * The same name inside a work folder, such as `stocks/memory.md`, is not matched (it is not at the start).
 *
 * The project-name slot is deliberately wider than the naming rule (`PROJECT_ID_PATTERN`) and does not
 * import it: a wider slot protects more folders (fail-closed). The patterns below use the same slot.
 */
const SKELETON_FRONT = String.raw`(?:^|${PROJECTS_SEGMENT}[a-z0-9][a-z0-9_-]{0,63}[/\\])`;

const SKELETON_PATH_RE = new RegExp(String.raw`${SKELETON_FRONT}(${skeletonAlternation()})$`, "i");

/**
 * The relative form of `SKELETON_PATH_RE` alone. A relative path names this home, so only here can a held name
 * be the user's; the absolute form may name another project and keeps every name (T-1431).
 */
const SKELETON_RELATIVE_PATH_RE = new RegExp(String.raw`^(${skeletonAlternation()})$`, "i");

/** The same two forms, for the folder itself of the folders whose contents may be moved out. */
const MOVABLE_FOLDER_PATH_RE = new RegExp(String.raw`${SKELETON_FRONT}(?:${movableFolderAlternation()})$`, "i");

/** The same two forms, for a path **inside** one of those folders (`archive/2026-10-19/a.txt`). */
const MOVABLE_CONTENT_PATH_RE = new RegExp(
  String.raw`${SKELETON_FRONT}(?:${movableContentAlternation()})[/\\]+[^/\\]`,
  "i",
);

/**
 * The skeleton entry a path candidate points at, or `undefined`. Without held names this is exactly
 * `SKELETON_PATH_RE`; with them, a relative match whose first segment is held is skipped and only the
 * absolute form is tried.
 */
function skeletonEntryOf(candidate: string, held: readonly string[]): string | undefined {
  if (held.length === 0) return SKELETON_PATH_RE.exec(candidate)?.[1];
  const relative = SKELETON_RELATIVE_PATH_RE.exec(candidate)?.[1];
  if (relative !== undefined && !holdsSkeletonName(held, relative.split(/[/\\]/)[0]!)) return relative;
  return SKELETON_ABSOLUTE_PATH_RE.exec(candidate)?.[1];
}

/** The absolute form of `SKELETON_PATH_RE` alone (`…/projects/<name>/<skeleton>`). */
const SKELETON_ABSOLUTE_PATH_RE = new RegExp(
  String.raw`${PROJECTS_SEGMENT}[a-z0-9][a-z0-9_-]{0,63}[/\\](${skeletonAlternation()})$`,
  "i",
);

function baseName(text: string): string {
  return text.split("/").pop() ?? text;
}

/**
 * The names (basenames) of the words that sit in **command position**: the command word the shared reading finds
 * (`readCommandPosition`), or a word right after one of `RUNS_NEXT_WORD`. An `rm` passed as an argument, as in
 * `grep rm memory.md`, is not one. The command word is named by its text even when it holds a substitution
 * (`$(true)rm` runs `rm`): this guard over-reads, as the walk this replaced did.
 */
function commandNames(pieces: readonly ShellArgumentWord[][]): Set<string> {
  const names = new Set<string>();
  for (const words of pieces) {
    // Every word up to the command word counts, the skipped ones too (`X=/bin/rm` names `rm`), as before.
    const commandIndex = readCommandPosition(words).index;
    words.forEach((word, index) => {
      const previous = words[index - 1];
      if (index <= commandIndex || (previous !== undefined && RUNS_NEXT_WORD.test(previous.text))) {
        names.add(baseName(word.text));
      }
    });
  }
  return names;
}

/**
 * The texts one word may name as a path: the word, and the value after each `=` in it (`F=memory/a.md`,
 * `--out=todo.md`). Each text is first folded to one spelling (`projects//daily`, `memory/./x` — T-1277, the
 * same fold as the `write-guard.ts` checks), then a text written with the home's absolute path becomes relative,
 * and leading `./` are dropped.
 */
function pathCandidates(text: string, home: string | undefined): string[] {
  const homePrefix = home === undefined ? undefined : `${path.resolve(home)}${path.sep}`;
  const texts = [text];
  for (let at = text.indexOf("="); at !== -1; at = text.indexOf("=", at + 1)) texts.push(text.slice(at + 1));
  return texts.map(foldPathSpelling).map((candidate) => {
    const relative = homePrefix !== undefined && candidate.startsWith(homePrefix) ? candidate.slice(homePrefix.length) : candidate;
    return relative.replace(/^(?:\.[/\\])+/, "");
  });
}

/**
 * Whether this shell command tries to move or delete the skeleton. Returns null otherwise.
 *
 * The words come from the shared shell lexer (`readShellArgumentPieces`, T-698, T-763), so quotes, escapes,
 * substitutions, subshells, heredoc bodies and comments are read as `core/security/path-escape.ts` reads
 * them. Operations that change contents (`>>`, `sed -i`, `cp`) are not targets — only moving and deleting
 * are forbidden. The command is not parsed further: if a move or delete command and a skeleton path appear
 * anywhere in one command, it is rejected (over-matching is the safe direction). So `mv draft.md memory/`
 * (moving into a skeleton folder, **inside** it) is rejected as well — `memory/` holds only daily logs —
 * and so is `mv archive/x docs/ && rm tmp`.
 *
 * The archive folder is kept apart: a move of a file out of it is not refused here (see the header). The folder
 * itself named before another word of its piece is what is being moved (a destination is named last),
 * and any delete command with the folder, or with a path inside it, is rejected.
 *
 * A name this project's user holds (`held`, T-1424) is the user's entry, not skeleton: a path relative to the
 * home whose first segment is held is not matched. The absolute `…/projects/<name>/` form keeps every name — it
 * may be another project, whose record this session does not have.
 *
 * Brace expansions (T-1738): the shared lexer ends a word at a brace, so `rm -rf {x,memory}` hid the skeleton
 * name in an alternative. The command as written is read first and its verdict stands; only when it gives none is
 * the text `expandShellBraces` writes out read the same way — the order `listLiteralPaths` in
 * `core/security/path-escape.ts` uses, so the expansion only adds refusals and never changes a verdict the written
 * reading gave. What the expansion leaves as written (sequence expressions such as `{a..z}`) and a command past its
 * bound are read as written only. The expansion was read while this guard had nothing behind it; the after-command
 * check (`core/projects/skeleton-restore.ts`, T-1741) now backs it, so the skeleton is no longer a rule 3 target in
 * the header of `core/security/shell-command-reading.ts`.
 *
 * @param home This session's project folder. If given, words written with its absolute path are also
 *   treated as relative paths.
 * @param held Skeleton names this project's user holds. Unset or empty: none — every name is skeleton.
 */
export function classifySkeletonRemoval(
  command: string,
  home?: string,
  held: readonly string[] = [],
): SkeletonRemovalKind | null {
  const written = readSkeletonRemoval(command, home, held);
  if (written !== null) return written;
  const expanded = expandShellBraces(command);
  if (expanded === undefined || expanded === command) return null;
  return readSkeletonRemoval(expanded, home, held);
}

/** `classifySkeletonRemoval` on one text, read as written — the reading described there. */
function readSkeletonRemoval(command: string, home: string | undefined, held: readonly string[]): SkeletonRemovalKind | null {
  const pieces = readShellArgumentPieces(command);
  const names = commandNames(pieces);
  if (![...names].some((name) => REMOVAL_VERBS.has(name))) return null;
  const deletes = [...names].some((name) => DELETE_VERBS.has(name));
  const located = pieces.flatMap((words) =>
    words.map((word, index) => ({ candidates: pathCandidates(word.text, home), last: index === words.length - 1 })),
  );
  for (const { candidates } of located) {
    for (const candidate of candidates) {
      const entry = skeletonEntryOf(candidate, held);
      if (entry !== undefined) return /^memory(?:[/\\]|$)/i.test(entry) ? "daily-log" : "reserved";
    }
  }
  const movesFolder = located.some(
    ({ candidates, last }) => (!last || deletes) && candidates.some((candidate) => MOVABLE_FOLDER_PATH_RE.test(candidate)),
  );
  if (movesFolder) return "reserved";
  const deletesContent =
    deletes && located.some(({ candidates }) => candidates.some((candidate) => MOVABLE_CONTENT_PATH_RE.test(candidate)));
  return deletesContent ? "archive-content" : null;
}

/**
 * adapters/providers/claudecode/cli-session-files.ts
 *
 * Removes the files the Claude Code CLI keeps for one of its sessions: `<projects>/<folder>/<id>.jsonl` (the
 * session record) and `<projects>/<folder>/<id>/` (its side files, such as `tool-results/`), and, apart from them, the
 * session's temporary files `<temp>/<folder>/<id>/`.
 *
 * **Why sponge removes them.** When a sponge tool returns a picture (a browser screenshot), the CLI keeps it twice
 * outside sponge's data folder: as a file in `<id>/tool-results/` and as base64 inside `<id>.jsonl` (measured
 * 2026-12-04, claude 2.1.336, T-1869). A screenshot of a signed-in page would otherwise outlive the run, the
 * project, and `/browser clear`. Removing only the picture file leaves the base64 copy, so the whole session goes;
 * sponge's own transcript stays the record of the conversation.
 *
 * **Why the temporary files too** (T-2232). The CLI writes each picture of a user message, unshrunk, to
 * `<temp>/<folder>/<id>/images/` and leaves it there when it exits or is killed (measured 2026-12-24, claude 2.1.358:
 * 18 of 18 picture turns). Only the root of `<temp>` is documented (`resolveClaudeCodeTempDir`); the layout below it is
 * not, so the whole `<id>` folder goes rather than `images/` alone, and TC-TG-63 looks for what a new CLI leaves.
 * A session without such files is normal, so finding none is a success there and a failure for the session record.
 *
 * **What may be removed.** Only the session whose id sponge itself started (`--session-id`) or resumed: the caller
 * passes that one id, and an id that is not UUID-shaped removes nothing, so an empty or path-like value can never
 * point at a folder. The session is found by its id under every folder directly inside `<projects>` or `<temp>`, not by
 * re-deriving the folder name from the working folder: that naming rule belongs to the CLI and was only measured for
 * short plain paths. Entries that are links are never followed — a link inside either root is skipped as a folder,
 * and a link named after the id is removed as a link.
 *
 * **Why the Gateway's stop has its own, synchronous removal** (`discardCliSessionsSync`, T-2276). The stop is bounded, and
 * looking each session up under every folder cost time per session: with 1,265 folders on a loaded Mac, four records took
 * 1.4–1.6 s, which with the CLI's own exit (about 0.8 s) passed the 2 s bound and left records behind for good. It lists
 * each folder once and matches every session's names against that list, so the time does not grow with the number of
 * sessions (measured 2026-12-25: 0.05 s, 0.16 s loaded). Synchronous, so it also finishes when the bound has passed and
 * the process exits right after. It blocks the event loop meanwhile, which only a stopping Gateway can afford.
 *
 * The outcome is checked, not assumed: after removing, each path is looked up again. A failure carries the error
 * code only (`EACCES`), not the message: messages name the path, and the caller logs the outcome.
 */
import { lstatSync, readdirSync, rmSync } from "node:fs";
import { lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { errorCode } from "../../../contracts/errors.js";
import { isNotFound } from "../../../platform/fs/errors.js";

/** The shape of the ids sponge gives the CLI (`randomUUID`). Case-insensitive: the CLI echoes ids back as given. */
const SESSION_ID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type CliSessionDiscardFailure = "invalid-id" | "not-found" | "remove-failed";

export type CliSessionDiscardOutcome =
  | { readonly ok: true; readonly removed: number }
  | { readonly ok: false; readonly reason: CliSessionDiscardFailure; readonly error?: string };

/** Removes the session's record and side files below `projectsDir`; finding neither is `not-found`. */
export function discardCliSessionFiles(projectsDir: string, cliSessionId: string): Promise<CliSessionDiscardOutcome> {
  return removeEntries(projectsDir, cliSessionId, recordNames(cliSessionId));
}

/** Removes the session's temporary files below `tempDir`; finding none is `ok` with nothing removed. */
export async function discardCliTempFiles(tempDir: string, cliSessionId: string): Promise<CliSessionDiscardOutcome> {
  const outcome = await removeEntries(tempDir, cliSessionId, [cliSessionId]);
  return !outcome.ok && outcome.reason === "not-found" ? { ok: true, removed: 0 } : outcome;
}

/** What became of one session at the Gateway's stop. Each half is undefined when its folder is not known. */
export type CliSessionStopOutcome = {
  readonly cliSessionId: string;
  readonly record: CliSessionDiscardOutcome | undefined;
  readonly temp: CliSessionDiscardOutcome | undefined;
};

/**
 * Removes the records and temporary files of all the given sessions at once, before it returns (see the file header).
 * The same rules as the two functions above, one outcome per id. The ids must be distinct. Never throws.
 */
export function discardCliSessionsSync(
  dirs: { readonly projectsDir: string | undefined; readonly tempDir: string | undefined },
  cliSessionIds: readonly string[],
): CliSessionStopOutcome[] {
  const records = dirs.projectsDir === undefined ? undefined : removeEntriesSync(dirs.projectsDir, cliSessionIds, recordNames);
  const temps = dirs.tempDir === undefined ? undefined : removeEntriesSync(dirs.tempDir, cliSessionIds, (id) => [id]);
  return cliSessionIds.map((cliSessionId, i) => {
    const temp = temps?.[i];
    return {
      cliSessionId,
      record: records?.[i],
      temp: temp !== undefined && !temp.ok && temp.reason === "not-found" ? { ok: true, removed: 0 } : temp,
    };
  });
}

/** The names a session's record and side files have inside a folder of `<projects>`. */
function recordNames(cliSessionId: string): readonly string[] {
  return [`${cliSessionId}.jsonl`, cliSessionId];
}

/** `removeEntries` for many sessions with one listing per folder; one outcome per id, in the order given. */
function removeEntriesSync(
  root: string,
  cliSessionIds: readonly string[],
  namesOf: (cliSessionId: string) => readonly string[],
): CliSessionDiscardOutcome[] {
  // Name → the id's index. An id given twice would be found for its last place only, so the caller passes each once.
  // Case is ignored, as on macOS's file system.
  const wanted = new Map<string, number>();
  cliSessionIds.forEach((id, i) => {
    if (SESSION_ID_SHAPE.test(id)) for (const name of namesOf(id)) wanted.set(name.toLowerCase(), i);
  });
  const found = cliSessionIds.map((): string[] => []);
  /** A folder that could not be listed may hold any of the sessions, so it counts against each of them. */
  const unlisted: string[] = [];
  if (wanted.size > 0) {
    for (const folder of foldersIn(root, unlisted)) {
      for (const name of namesIn(folder, unlisted)) {
        const i = wanted.get(name.toLowerCase());
        if (i !== undefined) found[i]?.push(join(folder, name));
      }
    }
  }
  return cliSessionIds.map((id, i) => {
    if (!SESSION_ID_SHAPE.test(id)) return { ok: false, reason: "invalid-id" };
    const targets = found[i] ?? [];
    if (targets.length === 0 && unlisted.length === 0) return { ok: false, reason: "not-found" };
    const errors = [...unlisted];
    for (const target of targets) {
      try {
        // As in `removeEntries`: a link named after the id is removed, not what it points to.
        rmSync(target, { recursive: true });
      } catch (err) {
        if (!isNotFound(err)) errors.push(codeOf(err));
      }
    }
    return removalOutcome(targets.length, targets.filter(pathExistsSync).length, errors);
  });
}

function foldersIn(root: string, failures: string[]): string[] {
  try {
    return readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => join(root, e.name));
  } catch (err) {
    if (!isNotFound(err)) failures.push(codeOf(err));
    return [];
  }
}

function namesIn(folder: string, failures: string[]): string[] {
  try {
    return readdirSync(folder);
  } catch (err) {
    // Another process may have removed the folder since the root was listed.
    if (!isNotFound(err)) failures.push(codeOf(err));
    return [];
  }
}

function pathExistsSync(target: string): boolean {
  try {
    lstatSync(target);
    return true;
  } catch (err) {
    return !isNotFound(err);
  }
}

/** What a removal of `found` paths came to, given how many are still there and the error codes met on the way. */
function removalOutcome(found: number, left: number, errors: readonly string[]): CliSessionDiscardOutcome {
  if (left > 0 || errors.length > 0) {
    return {
      ok: false,
      reason: "remove-failed",
      error: errors.length > 0 ? errors.join("; ") : `${String(left)} path(s) still present`,
    };
  }
  return { ok: true, removed: found };
}

/** Removes `names` from every folder directly inside `root`, and checks that they are gone. */
async function removeEntries(
  root: string,
  cliSessionId: string,
  names: readonly string[],
): Promise<CliSessionDiscardOutcome> {
  if (!SESSION_ID_SHAPE.test(cliSessionId)) return { ok: false, reason: "invalid-id" };

  let folders: string[];
  try {
    const entries = await readdir(root, { withFileTypes: true });
    folders = entries.filter((e) => e.isDirectory()).map((e) => join(root, e.name));
  } catch (err) {
    if (isNotFound(err)) return { ok: false, reason: "not-found" };
    return { ok: false, reason: "remove-failed", error: codeOf(err) };
  }

  const found: string[] = [];
  for (const folder of folders) {
    for (const name of names) {
      const target = join(folder, name);
      if (await pathExists(target)) found.push(target);
    }
  }
  if (found.length === 0) return { ok: false, reason: "not-found" };

  const errors: string[] = [];
  for (const target of found) {
    try {
      // `rm` does not follow a link: a link named after the id is removed, not what it points to.
      await rm(target, { recursive: true });
    } catch (err) {
      if (!isNotFound(err)) errors.push(codeOf(err));
    }
  }
  const left: string[] = [];
  for (const target of found) {
    if (await pathExists(target)) left.push(target);
  }
  return removalOutcome(found.length, left.length, errors);
}

/** Whether anything (a link included, without following it) is at the path. An unreadable path counts as present. */
async function pathExists(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch (err) {
    return !isNotFound(err);
  }
}

function codeOf(err: unknown): string {
  return errorCode(err) ?? "unknown";
}

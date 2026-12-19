/**
 * adapters/providers/claudecode/cli-session-files.ts
 *
 * Removes the files the Claude Code CLI keeps for one of its sessions: `<projects>/<folder>/<id>.jsonl` (the
 * session record) and `<projects>/<folder>/<id>/` (its side files, such as `tool-results/`).
 *
 * **Why sponge removes them.** When a sponge tool returns a picture (a browser screenshot), the CLI keeps it twice
 * outside sponge's data folder: as a file in `<id>/tool-results/` and as base64 inside `<id>.jsonl` (measured
 * 2026-12-04, claude 2.1.336, T-1869). A screenshot of a signed-in page would otherwise outlive the run, the
 * project, and `/browser clear`. Removing only the picture file leaves the base64 copy, so the whole session goes;
 * sponge's own transcript stays the record of the conversation.
 *
 * **What may be removed.** Only the session whose id sponge itself started (`--session-id`) or resumed: the caller
 * passes that one id, and an id that is not UUID-shaped removes nothing, so an empty or path-like value can never
 * point at a folder. The session is found by its id under every folder directly inside `<projects>`, not by
 * re-deriving the folder name from the working folder: that naming rule belongs to the CLI and was only measured for
 * short plain paths. Entries that are links are never followed — a link inside `<projects>` is skipped as a folder,
 * and a link named after the id is removed as a link.
 *
 * The outcome is checked, not assumed: after removing, each path is looked up again. A failure carries the error
 * code only (`EACCES`), not the message: messages name the path, and the caller logs the outcome.
 */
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

export async function discardCliSessionFiles(
  projectsDir: string,
  cliSessionId: string,
): Promise<CliSessionDiscardOutcome> {
  if (!SESSION_ID_SHAPE.test(cliSessionId)) return { ok: false, reason: "invalid-id" };

  let folders: string[];
  try {
    const entries = await readdir(projectsDir, { withFileTypes: true });
    folders = entries.filter((e) => e.isDirectory()).map((e) => join(projectsDir, e.name));
  } catch (err) {
    if (isNotFound(err)) return { ok: false, reason: "not-found" };
    return { ok: false, reason: "remove-failed", error: codeOf(err) };
  }

  const found: string[] = [];
  for (const folder of folders) {
    for (const name of [`${cliSessionId}.jsonl`, cliSessionId]) {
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
  if (left.length > 0 || errors.length > 0) {
    return {
      ok: false,
      reason: "remove-failed",
      error: errors.length > 0 ? errors.join("; ") : `${String(left.length)} path(s) still present`,
    };
  }
  return { ok: true, removed: found.length };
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

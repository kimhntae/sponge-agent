import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Atomic write via a temporary file and rename. The target file is not corrupted
 * if the write is interrupted. The single path shared by platform-layer stores
 * such as sessions and projects.
 *
 * `opts.mode` is the permission of the temporary file, so the renamed target carries it — including
 * when the target already existed with looser permissions (a plain `writeFile` mode applies only on creation).
 *
 * Folders missing above the target are made owner-only: every caller writes inside sponge's data folder, and any of
 * them may be what first makes it (T-2337). A folder already there keeps its permissions.
 *
 * `opts.exclusive` creates the target only when nothing is there: the temporary file is hard-linked
 * into place instead of renamed, so "already exists" is decided by the one system call and a second
 * writer racing in between gets `EEXIST` rather than silently replacing the first (no check-then-write gap).
 *
 * The temporary name is `<target>.tmp-<pid>-<ms>-<8 hex>` and is created with `wx`: two writes in the
 * same millisecond (or a reused pid) never share a temporary file, and a clash throws instead of
 * overwriting another writer's half-written content. The random part replaces a per-process counter,
 * which would be module state.
 *
 * Leftovers: a crash between creating the temporary file and renaming it leaves `<target>.tmp-*` behind.
 * After a successful write this removes the target's own temporary files older than
 * `STALE_TEMP_MS` — the name ties a leftover to its target, so the writer of that target is the one
 * place that can recognise it, wherever it lives (state folder, project home, shared folder). The age
 * keeps another process's in-flight write safe (a synchronous write takes milliseconds). Cleanup is
 * best effort: a leftover that cannot be removed stays and is tried again on the next write, and the
 * write that already succeeded is not reported as failed.
 *
 * No fsync (measured 2026-11-26, T-1543, APFS on macOS under load, 300-write averages): rename only
 * 0.4-0.5 ms per write, with a file fsync 23-26 ms, with file and folder fsync 45-48 ms (Node uses
 * `F_FULLFSYNC` on darwin). This function is synchronous, so that is the event loop stopping on every
 * state write. What fsync would add is durability across an OS crash or power loss; a process crash is
 * already safe with rename alone, and readers move a torn JSON file aside (`json-file.ts`), losing only
 * the last write. Add an option if power-loss damage is ever observed.
 */
export function writeFileAtomic(
  target: string,
  content: string,
  opts: { mode?: number; exclusive?: boolean } = {},
): void {
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}`;
  fs.writeFileSync(
    tmp,
    content,
    opts.mode === undefined ? { encoding: "utf-8", flag: "wx" } : { encoding: "utf-8", flag: "wx", mode: opts.mode },
  );
  try {
    if (opts.exclusive === true) fs.linkSync(tmp, target);
    else fs.renameSync(tmp, target);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
  // The target is in place; the linked temporary name is now just a second name for it.
  if (opts.exclusive === true) fs.rmSync(tmp, { force: true });
  removeStaleTempFiles(target, Date.now());
}

/** A temporary file this old cannot belong to a write still in progress. */
export const STALE_TEMP_MS = 3_600_000;

/** Removes `<target>.tmp-*` siblings whose mtime is older than `STALE_TEMP_MS`. Never throws. */
function removeStaleTempFiles(target: string, nowMs: number): void {
  const dir = path.dirname(target);
  const prefix = `${path.basename(target)}.tmp-`;
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    // The write already landed; an unreadable folder only means no cleanup this time.
    return;
  }
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const file = path.join(dir, name);
    try {
      if (nowMs - fs.statSync(file).mtimeMs <= STALE_TEMP_MS) continue;
      fs.rmSync(file);
    } catch {
      // Gone already (another writer cleaned it) or not removable (a folder, a permission): left for the
      // next write. A failed cleanup must not turn the successful write into an error.
      continue;
    }
  }
}

/**
 * platform/fs/link-free-path.ts
 *
 * Opens a real path — one whose links are already resolved — so that the operation itself fails when an entry on the way
 * has become a link since (T-2423). The file tools run inside the Gateway, outside the shell's kernel boundary: a path
 * resolved a second time, or opened by its plain name, follows a link the agent's shell put there after the policy
 * judged the path, into a sealed zone. The upload of a sent file (`outgoing-file.ts`) and the skill draft store open their
 * judged paths here too (T-2437). Looking again before the operation only narrows that gap; here there is none.
 *
 * **What a caller gets**: a name to use in place of the path, valid only while the callback runs. A link anywhere on the
 * way to the folder ends in `ELOOP`, on every system. The last entry is the caller's part: `unlink`, `lstat`, `link` and
 * `rename` act on a link itself, and an open that must not follow one passes `READ_NO_LINK` or `WRITE_NO_LINK`. Errors
 * leave here with the real path, never the name used to open it.
 *
 * **Two ways**, picked per call by `linkFreeAccess`:
 * - `prefix` — macOS. The kernel refuses every link in a path under `/.nofollow`. The prefix is put on here, after the
 *   judgment: a path the model writes with it is refused (`unnamedRoots`, `platform/sandbox/normalize.ts`).
 * - `proc-fd` — Linux. The folder is opened first, `/proc/self/fd/<n>` tells where that open folder is, and only when
 *   it is the judged one are entries opened below the descriptor. What happens to the folder's name after that no longer
 *   matters.
 *
 * **A macOS without `/.nofollow`** (before 15.2, by Apple's published kernel sources) has no way: `linkFreeAccess` throws
 * `NEEDS_NEWER_MACOS` and nothing is opened (T-2441, user decision). Naming the open folder by `/.vol/<device>/<inode>`
 * does not close the gap: the kernel turns that name into a path text and walks it again, and in 1 of 340 runs a write
 * followed a link that came in between. The refusal the model reads is made before the approval window
 * (`adapters/providers/_common/tool-executor.ts`).
 *
 * Limits: an open folder that is moved elsewhere stays the one operated on — it is the judged folder, under another name.
 * Where a folder is held, removing a tree that holds a name that is not UTF-8 fails at that name.
 */
import fs from "node:fs";
import path from "node:path";
import { errorCode, hasErrorCode } from "../../contracts/errors.js";
import { isNotFound } from "./errors.js";

const { O_CREAT, O_DIRECTORY, O_NOFOLLOW, O_RDONLY, O_TRUNC, O_WRONLY } = fs.constants;

/** Opens for reading; a link at the last entry is `ELOOP`. */
export const READ_NO_LINK = O_RDONLY | O_NOFOLLOW;
/** Creates or empties a file for writing, like the flag `w`; a link at the last entry is `ELOOP`. */
export const WRITE_NO_LINK = O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW;

/** Linux `O_PATH`: names a folder without needing read permission on it. Node has no constant for it. */
const O_PATH = 0o10000000;

const NO_LINK_ROOT = "/.nofollow";

/** The error code of a macOS that cannot open a path without following links. */
export const NEEDS_NEWER_MACOS = "NEEDS_MACOS_15_2";

export type LinkFreeWay = "prefix" | "proc-fd";

export type LinkFreeAccess = {
  /** Runs `use` with a name for the folder. Entries below it are named by joining onto that name. */
  inFolder<T>(folder: string, use: (opened: string) => Promise<T>): Promise<T>;
  /** Runs `use` with a name for the path, whose last entry may be missing or a link. */
  atPath<T>(target: string, use: (opened: string) => Promise<T>): Promise<T>;
  /** Makes the folder and the missing ones above it, each with `mode` when given. One already there keeps its own. */
  makeFolders(folder: string, mode?: number): Promise<void>;
  /** Removes a folder and everything in it; links inside are removed, not followed. */
  removeTree(folder: string): Promise<void>;
};

/**
 * The way this machine has; throws `NEEDS_NEWER_MACOS` when it has none. Asked per call: one lookup, and no answer kept
 * for the life of the process. Any other failure of the lookup says nothing about the version and is thrown as it is.
 */
export async function linkFreeAccess(): Promise<LinkFreeAccess> {
  if (process.platform !== "darwin") return linkFreeAccessBy("proc-fd");
  try {
    await fs.promises.access(`${NO_LINK_ROOT}/`);
    return linkFreeAccessBy("prefix");
  } catch (error) {
    if (!isNotFound(error)) throw error;
    throw Object.assign(new Error("opening files without following links needs macOS 15.2 or later"), { code: NEEDS_NEWER_MACOS });
  }
}

/** One way by name, for `linkFreeAccess` and for the tests that run every way the machine can. */
export function linkFreeAccessBy(way: LinkFreeWay): LinkFreeAccess {
  if (way === "prefix") return accessThrough(async (folder, use) => use(`${NO_LINK_ROOT}${folder}`), PREFIX_TREES);
  return accessThrough(inProcFolder, HELD_TREES);
}

type InFolder = LinkFreeAccess["inFolder"];
/** Making and removing several levels: one call where the kernel checks every level, else folder by folder. */
type Trees = {
  readonly make: (folder: string, mode: number | undefined, access: LinkFreeAccess) => Promise<void>;
  readonly remove: (folder: string, access: LinkFreeAccess) => Promise<void>;
};

function accessThrough(open: InFolder, trees: Trees): LinkFreeAccess {
  const access: LinkFreeAccess = {
    inFolder: (folder, use) =>
      open(folder, async (opened) => {
        try {
          return await use(opened);
        } catch (error) {
          throw withRealPath(error, opened, folder);
        }
      }),
    atPath: (target, use) =>
      path.dirname(target) === target
        ? access.inFolder(target, use)
        : access.inFolder(path.dirname(target), (opened) => use(path.join(opened, path.basename(target)))),
    makeFolders: (folder, mode) => trees.make(folder, mode, access),
    removeTree: (folder) => trees.remove(folder, access),
  };
  return access;
}

const PREFIX_TREES: Trees = {
  // The prefix stays on every path Node builds below it, so each level is checked.
  make: (folder, mode, access) =>
    access.inFolder(folder, async (opened) => {
      await fs.promises.mkdir(opened, { recursive: true, ...(mode !== undefined ? { mode } : {}) });
    }),
  remove: (folder, access) => access.inFolder(folder, (opened) => fs.promises.rm(opened, { recursive: true })),
};

const HELD_TREES: Trees = { make: makeHeld, remove: removeHeld };

async function makeHeld(folder: string, mode: number | undefined, access: LinkFreeAccess): Promise<void> {
  try {
    await access.inFolder(folder, async () => undefined);
    return;
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
  await makeHeld(path.dirname(folder), mode, access);
  await access.atPath(folder, async (opened) => {
    try {
      await fs.promises.mkdir(opened, mode);
    } catch (error) {
      // Someone else made it in between. Whatever it is, the next step opens it by the same check.
      if (!hasErrorCode(error, "EEXIST")) throw error;
    }
  });
}

/** Node's own recursive `rm` opens each inner folder by name again, and would follow one that became a link. */
async function removeHeld(folder: string, access: LinkFreeAccess): Promise<void> {
  const inner = await access.inFolder(folder, async (opened) => {
    const folders: string[] = [];
    for (const entry of await fs.promises.readdir(opened, { withFileTypes: true })) {
      if (entry.isDirectory()) folders.push(entry.name);
      else await fs.promises.rm(path.join(opened, entry.name));
    }
    return folders;
  });
  for (const name of inner) await removeHeld(path.join(folder, name), access);
  await access.atPath(folder, (opened) => fs.promises.rmdir(opened));
}

// The folder is opened, asked and closed synchronously: each is one short call on a path the declaration has just resolved
// the same way, and a walk does it for every folder (through the thread pool a `glob` took 2.7 times as long).
const inProcFolder: InFolder = async (folder, use) => {
  const fd = fs.openSync(folder, O_PATH | O_DIRECTORY);
  try {
    const opened = `/proc/self/fd/${String(fd)}`;
    // The open followed any link on the way; the descriptor tells where it ended up.
    if (fs.readlinkSync(opened) !== folder) throw linkOnTheWay(folder);
    return await use(opened);
  } finally {
    fs.closeSync(fd);
  }
};

function linkOnTheWay(folder: string): Error {
  return Object.assign(new Error(`ELOOP: a link is on the way, open '${folder}'`), { code: "ELOOP", path: folder });
}

/** Puts the real path back into a file system error, in place. Anything else passes through as it is. */
function withRealPath(error: unknown, opened: string, folder: string): unknown {
  if (errorCode(error) === undefined || typeof error !== "object" || error === null) return error;
  const [name, realName] = [opened, folder].map((each) => (each.endsWith("/") ? each.slice(0, -1) : each)) as [string, string];
  // Only the whole name: `/proc/self/fd/2` is not a part of `/proc/self/fd/21`.
  const whole = new RegExp(`${name.replaceAll(".", "\\.")}(?=/|'|$)`, "g");
  const real = (text: string): string => text.replace(whole, () => realName);
  for (const key of ["message", "path", "dest"] as const) {
    const value: unknown = Reflect.get(error, key);
    if (typeof value === "string") Reflect.set(error, key, real(value));
  }
  return error;
}

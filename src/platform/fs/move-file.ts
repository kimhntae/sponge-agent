/**
 * platform/fs/move-file.ts
 *
 * Moves one regular file without ever overwriting what is at the destination (T-1771). The caller has checked that
 * the source is a regular file and made the destination's parent folder.
 *
 * - **A hard link, then the source's name is removed.** Making the link fails with `EEXIST` when anything is at the
 *   destination, a symbolic link included, so there is no moment between a check and the move. `rename` would
 *   replace a file there.
 * - **A copy where a link cannot be made** (`LINK_UNAVAILABLE`: another filesystem, or one that refuses links). The
 *   destination is first created exclusively and only then filled, so from there on it is known to be ours: a later
 *   failure removes it, and one that was already there is never touched. Mode and times are kept, as `mv` does.
 * - **A failure leaves the source as it was.** When the source's name cannot be removed, the new file is removed
 *   again. If that fails too, both exist and the thrown error says so (`MovedFileLeftBehindError`).
 *
 * Limit: like every in-process file tool, it cannot stop the source or a parent folder being swapped between the
 * policy's verdict and these calls (`core/security/path-boundary.ts`).
 */
import fs from "node:fs";
import { errorCode } from "../../contracts/errors.js";
import { isNotFound } from "./errors.js";

/** The filesystem calls a move makes; tests replace one to make it fail. */
export type MoveFileOps = {
  readonly link: (from: string, to: string) => Promise<void>;
  /** Creates an empty file, failing with `EEXIST` when anything is at the path. */
  readonly createExclusive: (target: string) => Promise<void>;
  readonly copy: (from: string, to: string) => Promise<void>;
  readonly keepAttributes: (from: fs.Stats, to: string) => Promise<void>;
  readonly unlink: (target: string) => Promise<void>;
};

const NODE_OPS: MoveFileOps = {
  link: (from, to) => fs.promises.link(from, to),
  createExclusive: async (target) => {
    // Owner-only until the copy is complete and the source's own mode is set.
    const handle = await fs.promises.open(target, "wx", 0o600);
    await handle.close();
  },
  copy: (from, to) => fs.promises.copyFile(from, to),
  keepAttributes: async (from, to) => {
    await fs.promises.utimes(to, from.atime, from.mtime);
    await fs.promises.chmod(to, from.mode & 0o777);
  },
  unlink: (target) => fs.promises.unlink(target),
};

/** The link errors that mean "no hard link here", not "this move is not possible". */
const LINK_UNAVAILABLE: ReadonlySet<string> = new Set(["EXDEV", "EPERM", "ENOTSUP", "EOPNOTSUPP", "EMLINK"]);

/**
 * The move failed and the new file could not be removed again, so there is a file at both paths. The new one can be
 * incomplete (the copy itself may have failed); the source is whole.
 */
export class MovedFileLeftBehindError extends Error {
  readonly code: string | undefined;

  constructor(cause: unknown) {
    super("the move failed and the new file could not be removed", { cause });
    this.name = "MovedFileLeftBehindError";
    this.code = errorCode(cause);
  }
}

/** Moves `from` to `to`. Throws with the source in place; see the header. */
export async function moveFileWithoutOverwrite(
  from: string,
  to: string,
  replaced: Partial<MoveFileOps> = {},
): Promise<void> {
  const ops: MoveFileOps = { ...NODE_OPS, ...replaced };
  if (await linked(from, to, ops)) {
    await orRemove(to, ops, () => removeSource(from, ops));
    return;
  }
  const source = await fs.promises.lstat(from);
  await ops.createExclusive(to);
  await orRemove(to, ops, async () => {
    await ops.copy(from, to);
    await ops.keepAttributes(source, to);
    await removeSource(from, ops);
  });
}

/** Whether the link was made; `false` when links are not available here. Any other failure is thrown. */
async function linked(from: string, to: string, ops: MoveFileOps): Promise<boolean> {
  try {
    await ops.link(from, to);
    return true;
  } catch (error) {
    if (LINK_UNAVAILABLE.has(errorCode(error) ?? "")) return false;
    throw error;
  }
}

/**
 * Removes the source's name once the new file is complete. A source something else already removed is fine: the
 * new file is then the only one left, and undoing the move would lose it.
 */
async function removeSource(from: string, ops: MoveFileOps): Promise<void> {
  try {
    await ops.unlink(from);
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
}

/** Runs `step`; when it fails, removes the destination this move made and throws the failure. */
async function orRemove(made: string, ops: MoveFileOps, step: () => Promise<void>): Promise<void> {
  try {
    await step();
  } catch (error) {
    try {
      await ops.unlink(made);
    } catch (cleanupError) {
      if (isNotFound(cleanupError)) throw error;
      throw new MovedFileLeftBehindError(error);
    }
    throw error;
  }
}

import fs from "node:fs/promises";

/**
 * Takes a folder's permissions away from everyone but its owner. The owner's own bits stay as they are, and a folder
 * that is already owner-only is not touched.
 *
 * A symbolic link is left alone: its target may be a folder the user keeps outside the data folder, and the
 * permissions there are not sponge's to change (the security audit still warns about a wide one).
 *
 * Never makes the folder. Throws when it is missing (`ENOENT`), is something other than a folder (`ENOTDIR`, left
 * untouched), or cannot be read or changed; the caller decides whether that matters.
 */
export async function narrowToOwner(dir: string): Promise<void> {
  const stat = await fs.lstat(dir);
  if (stat.isSymbolicLink()) return;
  if (!stat.isDirectory()) throw Object.assign(new Error(`ENOTDIR: not a directory, '${dir}'`), { code: "ENOTDIR" });
  if ((stat.mode & 0o077) === 0) return;
  await fs.chmod(dir, stat.mode & 0o700);
}

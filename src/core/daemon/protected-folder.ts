/**
 * core/daemon/protected-folder.ts
 *
 * Whether a service would run from a macOS privacy-protected folder — a pure function, no IO.
 *
 * macOS guards `~/Documents`, `~/Desktop`, and `~/Downloads`: a process launchd starts has no terminal to
 * inherit access from, so the first read under them waits on a permission prompt nobody sees. The
 * Gateway then never opens its port and writes nothing to its boot log, while registration itself
 * succeeded (2026-10-13 owner run F-2).
 *
 * This is a **possible cause, not a verdict**: a user who granted the node binary access runs fine
 * from these folders. Callers ask only after the service failed to respond, and only on macOS.
 */
import path from "node:path";

/** Folder names under the home directory that macOS guards with a per-app permission. */
export const MAC_PROTECTED_FOLDER_NAMES = ["Documents", "Desktop", "Downloads"] as const;

function isInside(target: string, root: string): boolean {
  const relative = path.relative(root, target);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/**
 * The first protected folder (in `MAC_PROTECTED_FOLDER_NAMES` order) that contains any of `paths`,
 * or `undefined` when none does. A sibling such as `~/Documents-old` or a same-named folder outside
 * the home directory does not count.
 */
export function macProtectedFolderOf(paths: readonly string[], homeDir: string): string | undefined {
  for (const name of MAC_PROTECTED_FOLDER_NAMES) {
    const folder = path.join(homeDir, name);
    if (paths.some((target) => isInside(path.resolve(target), folder))) return folder;
  }
  return undefined;
}

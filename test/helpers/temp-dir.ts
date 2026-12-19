import fs from "node:fs";
import fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/** Synchronously create a temporary directory. Cleaned up manually via `cleanupDir`. */
export function makeTempDir(prefix = "sponge-test-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * Synchronously create a temporary directory that is never under `/tmp`. Fixtures that model a home/data
 * folder need this: on Linux `os.tmpdir()` is `/tmp`, which would make `/tmp` an ancestor of the sealed data
 * folder and change which policy layer rejects a `/tmp` path. macOS (`/var/folders/...`) is returned unchanged.
 */
export function makeTempDirOutsideTmp(prefix = "sponge-test-"): string {
  const base = os.tmpdir();
  const realBase = fs.realpathSync.native(base);
  const realTmp = fs.realpathSync.native("/tmp");
  const underTmp = realBase === realTmp || realBase.startsWith(`${realTmp}${path.sep}`);
  if (!underTmp) return fs.mkdtempSync(path.join(base, prefix));
  const fallback = "/var/tmp";
  const fallbackReal = fs.existsSync(fallback) ? fs.realpathSync.native(fallback) : undefined;
  if (fallbackReal === undefined || fallbackReal === realTmp || fallbackReal.startsWith(`${realTmp}${path.sep}`)) {
    return fs.mkdtempSync(path.join(base, prefix));
  }
  return fs.mkdtempSync(path.join(fallbackReal, prefix));
}

/** Asynchronously create a temporary directory. */
export async function makeTempDirAsync(prefix = "sponge-test-"): Promise<string> {
  return fsPromises.mkdtemp(path.join(os.tmpdir(), prefix));
}

/** Synchronously remove a directory tree. Safe to call if directory doesn't exist. */
export function cleanupDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

/** Asynchronously remove a directory tree. Safe to call if directory doesn't exist. */
export async function cleanupDirAsync(dir: string): Promise<void> {
  await fsPromises.rm(dir, { recursive: true, force: true }).catch(() => undefined);
}

/**
 * platform/process/resolve-command.ts
 *
 * Finds the file a command name stands for, so a child can be started by its absolute path.
 *
 * Why not start it by name: Node then tries to execute the name in every `PATH` folder until one works, and macOS
 * runs a security check (syspolicyd) on each failed try. The checks are served one by one for the whole machine, so
 * a burst of `git` or `ps` calls makes every process start on it wait — tens of seconds with a long `PATH` (T-1965).
 * Looking at the files first costs no such check.
 *
 * The answer is the file the OS would have picked. Whenever that cannot be promised the name is returned as it came,
 * and the spawn behaves as it always did, including `ENOENT` for a missing command:
 *   - nothing on the path matches, or there is no path;
 *   - a relative or empty entry comes before the match — it counts from the child's folder, which is not known here.
 *
 * Every call looks again: a kept answer would be process-wide state that goes stale when a tool moves.
 * `test/tooling/spawn-by-name.test.ts` keeps spawns going through here. `scripts/resolve-command.mjs` holds the same
 * rule for the repository scripts, which run without a TypeScript loader; the same cases test both
 * (`test/tooling/resolve-command-parity.test.ts`).
 */
import { accessSync, constants as fsConstants, statSync } from "node:fs";
import path from "node:path";

/** The absolute path of `name` on `searchPath` (a `PATH` value), or `name` itself when the OS should search. */
export function resolveCommand(name: string, searchPath: string | undefined): string {
  if (name === "" || name.includes("/") || !searchPath) return name;
  for (const dir of searchPath.split(path.delimiter)) {
    if (!path.isAbsolute(dir)) return name;
    const file = path.join(dir, name);
    if (isExecutableFile(file)) return file;
  }
  return name;
}

function isExecutableFile(file: string): boolean {
  try {
    accessSync(file, fsConstants.X_OK);
    return statSync(file).isFile();
  } catch {
    // Missing, not executable or in an unreadable folder: the OS moves on to the next entry as well.
    return false;
  }
}

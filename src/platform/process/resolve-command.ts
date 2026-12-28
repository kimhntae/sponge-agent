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
 *
 * **`resolveTrustedCommand` is for a program sponge runs in a folder others can write to** (T-2316, PM-35). There a
 * relative or empty entry would let the folder decide what runs, so it skips those entries and never hands the search
 * back to the OS. It settles only which file is started. What that program starts itself, the interpreter of an
 * `#!/usr/bin/env` script included, is looked up on the `PATH` it is given: `trustedSearchPath` is that value with the
 * same entries left out, and `claude` gets it (`platform/config/claude-cli-env.ts`, T-2349). An agent's shell does not:
 * it keeps the user's `PATH` as it is.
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

/** A folder that does not exist by convention, so that starting a file in it is an ordinary `ENOENT`. */
const NOWHERE = "/nonexistent";

/**
 * `searchPath` with its absolute entries only, in their order. When none is left, a folder that does not exist: an empty
 * `PATH` means the current folder, and a missing one makes each program use a default of its own, which may include it.
 */
export function trustedSearchPath(searchPath: string | undefined): string {
  const kept = (searchPath ?? "").split(path.delimiter).filter((dir) => path.isAbsolute(dir));
  return kept.length > 0 ? kept.join(path.delimiter) : NOWHERE;
}

/** The entries `trustedSearchPath` leaves out, in their order; an empty entry is `""`. No `PATH` has none. */
export function untrustedPathEntries(searchPath: string | undefined): string[] {
  return searchPath ? searchPath.split(path.delimiter).filter((dir) => !path.isAbsolute(dir)) : [];
}

/**
 * The absolute path of `name` in the absolute entries of `searchPath`; relative and empty entries are skipped. When
 * none has it, a path that does not exist: the spawn then fails with `ENOENT`, as for any missing command, instead of
 * the OS searching the skipped entries. `name` is a bare command name, without `/`.
 */
export function resolveTrustedCommand(name: string, searchPath: string | undefined): string {
  const files = trustedSearchPath(searchPath)
    .split(path.delimiter)
    .map((dir) => path.join(dir, name));
  return files.find(isExecutableFile) ?? path.join(NOWHERE, name);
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

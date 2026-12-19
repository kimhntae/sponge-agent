/**
 * core/security/system-executables.ts
 *
 * Which files are **system or Homebrew programs**, for the bash gate's one question about the word a command runs
 * (T-2037, user decision 2026-12-14). Pure, no IO — the caller resolves links.
 *
 * A virtual environment's `bin/python` is a link to the system's Python. The gate judged the link's target like any
 * outside path, so running it asked for a write to the Python binary itself, or was refused in a scheduled run, while
 * the same program run by a bare name was never judged. A word that only runs one of these programs is not asked
 * about. What the program then does is bounded by the kernel, as it is for a bare name (spec PM-04, PM-06, PM-12).
 *
 * Both conditions keep it to programs a bare name could reach as well:
 * - the file lies in one of the folders below. Programs under the user's home (`~/.pyenv`, uv) are not here, so a
 *   link to one is judged as before;
 * - the link is named after the program (`runsUnderOwnName`). The checks that refuse `rm -rf` or `sudo` read the name
 *   in the command, and a link named otherwise would hide it from them.
 *
 * Rejected: not judging the word a command runs at all — a link in the temporary zone to a script in the user's
 * home would then run without asking (measured 2026-12-14).
 */
import path from "node:path";
import { isWithin } from "./path-boundary.js";

/**
 * The Homebrew folders are writable by the user who installed it, but not by a sandboxed shell without an approved
 * write, so a command cannot place a program there first. `Cellar` and `opt` hold what the links in `bin` resolve to.
 *
 * `Python3.framework` is where the command line tools' own `python3` link ends (T-2046) — the Python of a Mac without
 * Homebrew. The whole folder, not one version's `bin`, so an update of the tools does not bring the question back:
 * everything in it belongs to root and nobody else may write there (measured 2026-12-14). The same framework inside
 * the Xcode app is left out, because its permissions have not been measured.
 */
export const SYSTEM_EXECUTABLE_ROOTS: readonly string[] = [
  "/bin",
  "/sbin",
  "/usr/bin",
  "/usr/sbin",
  ...["/usr/local", "/opt/homebrew"].flatMap((prefix) => ["bin", "sbin", "opt", "Cellar"].map((dir) => `${prefix}/${dir}`)),
  "/Library/Developer/CommandLineTools/usr/bin",
  "/Library/Developer/CommandLineTools/Library/Frameworks/Python3.framework",
];

/** Whether an absolute path lies inside a system program folder. The folder itself does not count. */
export function isSystemExecutablePath(target: string): boolean {
  if (!path.isAbsolute(target)) return false;
  const normalized = path.resolve(target);
  return SYSTEM_EXECUTABLE_ROOTS.some((root) => normalized !== root && isWithin(normalized, root));
}

/**
 * Whether a link named `written` runs a program under that program's own name: the same name, or the name with only a
 * version after it (`python` → `python3.14`, as virtual environments link it). The other direction is not the same
 * name: `sudo1` → `sudo` would pass a check that looks for the word `sudo`.
 */
export function runsUnderOwnName(written: string, program: string): boolean {
  return written.length > 0 && program.startsWith(written) && /^(?:\.?\d+(?:\.\d+)*)?$/.test(program.slice(written.length));
}

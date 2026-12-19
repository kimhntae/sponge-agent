/**
 * core/security/literal-path.ts
 *
 * How one literal word of a shell command becomes an absolute path — pure, no IO. The shell lexer
 * (`shell-write-targets.ts`) and the readers built on it (`path-escape.ts`, `critical-removal.ts`) all place
 * a word through here, so `~`, `$HOME` and the harmless exceptions mean the same everywhere. Kept apart from
 * the readers so that the lexer can use it without importing them (no cycle, T-631).
 */
import { hasParentEntry, isProcessStreamPath } from "./proc-path.js";

/**
 * Absolute paths not treated as escapes even when outside the workspace.
 *
 * **Criterion for inclusion**: a special file that cannot touch any other file, whether read or written.
 * Only `/dev/null` qualifies — it is the minimal exception that removes false positives (G3) where
 * `curl -o /dev/null` and `cmd 2>/dev/null` triggered an approval prompt.
 * `/dev/stdin`, `/dev/tty`, `/dev/urandom`, etc. are not included: the approved scope (§5 T9-b) covers only
 * `/dev/null`, and since changes widen the boundary, each addition needs its own justification.
 * The comparison matches only when the resolved literal is **exactly equal** — `/dev/null/../x`, `/x/../dev/null`
 * (a `..` stays as written, T-707) and `/dev/nullx` are not exceptions.
 */
export const HARMLESS_ABSOLUTE_PATHS: ReadonlySet<string> = new Set(["/dev/null"]);

/**
 * Whether a resolved absolute path in a shell command is harmless: `/dev/null`, or the shell's own file
 * descriptors (`/dev/fd/N`, `/dev/stdin`·`/dev/stdout`·`/dev/stderr` — `isProcessStreamPath`).
 *
 * The justification for the streams (T-318): in a shell command they name the shell process's own
 * descriptors, already open — whatever they point at was opened by the shell itself (a redirect judged as its
 * own path, or the channel the Gateway gave it). Judging them as paths resolved them in the Gateway, where they
 * are the **Gateway's** descriptors, and asked to write the Gateway's log file. `/dev/tty`, `/dev/zero` and the
 * rest of `/dev` are still not included, and `/proc` keeps its own handling (T-316).
 *
 * Every place that reads paths from a command (the literal list, the write targets, the bash gate's probe
 * targets) asks this one function, so none of them can still count a stream as an outside path.
 *
 * A path with a `..` entry is never harmless here, like `/x/../dev/null`: behind a link the kernel may open an
 * ordinary file. It stays in the lists and the bash gate walks it (`resolveShellPath`), which skips it there if
 * the walk does reach a stream (T-727).
 */
export function isHarmlessAbsolutePath(resolved: string): boolean {
  if (HARMLESS_ABSOLUTE_PATHS.has(resolved)) return true;
  return !hasParentEntry(resolved) && isProcessStreamPath(resolved);
}

/**
 * Resolves one literal path token: `~`, `$HOME`, and `${HOME}` prefixes expand to `homeDir`, and absolute
 * tokens resolve as they are. A leading `$TMPDIR` / `${TMPDIR}` expands to `tmpDir`, the `$TMPDIR` temporary
 * zone root fixed at Gateway start (spec PM-23, T-077); without it (the zone is `/tmp` alone) the token is
 * left unplaced. Anything else is not a path this module can place, and returns `undefined`.
 *
 * Relative tokens (`..`, `../x`, `sub/../x`) are deliberately **not** placed. A relative path is only
 * meaningful against the directory the command runs in, and that is not the project home: a `cd` earlier
 * in the same command moves it, and the persistent shell keeps the directory a previous call left. Resolving
 * against the home anyway turned a harmless `cd ..` into the parent of every project home and denied it
 * as a sealed read, without an approval window (T-071). The judgment for such paths belongs to the kernel
 * profile, which sees the real path (spec PM-12: paths this check cannot see are not guaranteed here).
 *
 * A `..` entry is kept as written, never folded here (T-707, user decision 2026-11-05). The kernel follows a
 * link before it climbs: under `/tmp/l -> /a/b`, `/tmp/l/../x` is `/a/x`, while folding the text gives `/tmp/x`
 * and judged a temporary-zone file. Every caller hands the result to the Gateway's link walk
 * (`resolveShellPath`), which climbs the way the kernel does. Only the shapes that mean the same to the kernel
 * are tidied: empty and `.` entries and a trailing `/`.
 */
export function resolveLiteralPath(token: string, homeDir: string, tmpDir?: string): string | undefined {
  const home = /^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/.exec(token);
  if (home) return tidyAbsolute(`${homeDir}/${token.slice(home[0].length)}`);
  const temp = TMPDIR_LEAD.exec(token);
  if (temp) return tmpDir === undefined ? undefined : tidyAbsolute(`${tmpDir}/${token.slice(temp[0].length)}`);
  if (token.startsWith("/")) return tidyAbsolute(token);
  return undefined;
}

/** A leading `$TMPDIR` / `${TMPDIR}` that ends at `/` or at the end of the word (`$TMPDIRX` is another variable). */
const TMPDIR_LEAD = /^(?:\$TMPDIR|\$\{TMPDIR\})(?=\/|$)/;

/**
 * Whether a removal or move operand, as written, makes the kernel follow a link in its last entry: a word
 * ending in `/` (`rm -r lnk/`, `mv lnk/ x`). On macOS (measured 2026-11-05) `rm -r lnk/` keeps the link and
 * deletes the folder it points at, and `mv lnk/ x` moves that folder. `resolveLiteralPath` drops the trailing
 * `/`, so the readers ask this on the word itself. Such an operand is judged by its link target's real path,
 * like `shred` (T-697, user decision 2026-11-05). A trailing `/.` is not included: `rm` and `mv` refuse it.
 */
export function followsLastLink(token: string): boolean {
  return token.endsWith("/");
}

/** An absolute path without empty or `.` entries and without a trailing `/`; `..` entries stay. */
function tidyAbsolute(absolute: string): string {
  return "/" + absolute.split("/").filter((entry) => entry !== "" && entry !== ".").join("/");
}

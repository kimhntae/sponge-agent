/**
 * core/security/proc-path.ts
 *
 * Paths whose meaning depends on **which process looks at them**. Pure functions — no IO.
 *
 * `/proc` is the big one: `/proc/self` is a link to the caller's own entry, and `/proc/<pid>/environ` holds a
 * process's environment (the Gateway's holds API keys). `/dev/fd/N` and `/dev/stdin`·`/dev/stdout`·`/dev/stderr`
 * have the same property — they name the caller's own file descriptors (on Linux they are links into
 * `/proc/self/fd`). So the same literal means different things in the Gateway and in a sandboxed shell:
 *
 * - The shell runs with its own pid namespace and procfs (bubblewrap `--unshare-all` + `--proc /proc`), so a
 *   `/proc` path named by a shell command must never be resolved in the Gateway, and a host `/proc` path can
 *   never be mounted into the shell (T-316). `isProcPath` is shared by the shell path resolver
 *   (`platform/sandbox/normalize.ts`), the bash gate's write refusal and the bubblewrap plan.
 * - File tools open paths inside the Gateway itself, so for them every path here is the Gateway's own process.
 *   `isProcessRelativePath` is the one list the path tier seals for them (T-319), and the shell gate reads the
 *   same list, so the two sides cannot disagree on what counts.
 * - A shell command naming its own descriptors (`isProcessStreamPath`) is not touching any path outside the
 *   project, so the bash path lists skip those like `/dev/null` (T-318); its `/proc` keeps T-316's handling.
 * - A shell path whose link chain reaches one of these is judged by the same predicates at that hop, never resolved
 *   further in the Gateway (T-338, `resolveShellPath`) — there is no separate list for links.
 * - The predicates fold `..` as text, which is right only for a path already walked. A shell path **as written** with a
 *   `..` entry (`hasParentEntry`) is walked first: under `/tmp/l -> /a/b/c`, `/tmp/l/../../dev/stderr` is an
 *   ordinary file below `/a`, not the shell's stderr (T-727, user decision 2026-11-05).
 */
import path from "node:path";

/** Whether a path has a `..` entry (`/a/../b`, `/a/..`) — not `..` inside a name (`/a/..b`). */
export function hasParentEntry(target: string): boolean {
  return target.split("/").includes("..");
}

export function isProcPath(target: string): boolean {
  if (!target.startsWith("/")) return false;
  const normalized = path.posix.normalize(target);
  return normalized === "/proc" || normalized.startsWith("/proc/");
}

/** The standard stream nodes — exact names only, so `/dev/stderr.log` is an ordinary file. */
const STREAM_NODES: ReadonlySet<string> = new Set(["/dev/stdin", "/dev/stdout", "/dev/stderr"]);

/**
 * Whether a path names the looking process's own file descriptors: `/dev/fd` and below, or one of the standard
 * stream nodes. Only absolute paths count; the test runs on the normalized form, so `/dev/./fd/3` matches and
 * `/dev/fd/../null` does not. A shell command's use of these is the shell's own stream, so the bash path lists
 * treat them like `/dev/null` (`isHarmlessAbsolutePath`, T-318).
 */
export function isProcessStreamPath(target: string): boolean {
  if (!target.startsWith("/")) return false;
  const normalized = path.posix.normalize(target).replace(/\/+$/, "");
  return normalized === "/dev/fd" || normalized.startsWith("/dev/fd/") || STREAM_NODES.has(normalized);
}

/** The topmost paths `isProcessRelativePath` is true for; everything else it accepts is below one of them. */
const PROCESS_RELATIVE_ROOTS: readonly string[] = ["/proc", "/dev/fd", ...STREAM_NODES];

/** Whether a folder (absolute, normalized) holds a process-relative path somewhere below it: `/` and `/dev`. */
export function hasProcessRelativeBelow(folder: string): boolean {
  const prefix = folder.endsWith("/") ? folder : `${folder}/`;
  return PROCESS_RELATIVE_ROOTS.some((root) => root.startsWith(prefix));
}

/** Whether a path names the looking process itself: `/proc` and below, or its own file descriptors. */
export function isProcessRelativePath(target: string): boolean {
  return isProcPath(target) || isProcessStreamPath(target);
}

/**
 * core/security/home-prefix.ts
 *
 * Expands the home prefix (`~`, `~/…`) in file tool paths. A pure function; the home path is injected.
 *
 * File tool arguments are not shell strings, but agents write `~/…` as bash does. Without expansion,
 * `~` resolves to a **literal directory** under the work folder (`<project>/~/.sponge/…`), so the same path
 * pointed to different files per tool (2026-09-28 F-9). Expansion happens **before** the boundary check,
 * so it inherits the seal and approval rules unchanged.
 *
 * `$HOME` and `${HOME}` are not expanded: shell variable substitution is the shell's job, and the
 * resolution for the bash gate is done separately in `path-escape.ts`. The `~user` form
 * (another user's home) is left as is.
 */
import path from "node:path";

/** `~` → `homeDir`, `~/a/b` → `homeDir/a/b`. Any other input is returned as is. */
export function expandHomePrefix(target: string, homeDir: string): string {
  if (target === "~") return homeDir;
  if (target.startsWith("~/")) return path.join(homeDir, target.slice(2));
  return target;
}

/** Most paths one log line carries; the event's count field tells how many were asked about. */
export const LOG_PATHS_MAX = 5;

/** The reverse of `expandHomePrefix` for logs: `homeDir` → `~`, `homeDir/a` → `~/a`; paths outside stay as is. */
export function collapseHomePrefix(target: string, homeDir: string): string {
  const home = homeDir.length > 1 ? homeDir.replace(/\/+$/, "") : homeDir;
  if (target === home) return "~";
  // The separator is part of the prefix, so a sibling such as `<home>X` is not mistaken for a child.
  if (target.startsWith(`${home}/`)) return `~${target.slice(home.length)}`;
  return target;
}

/** Paths for a log field: home-collapsed, input order, at most `LOG_PATHS_MAX`. Does not modify the input. */
export function pathsForLog(paths: readonly string[], homeDir: string): string[] {
  return paths.slice(0, LOG_PATHS_MAX).map((p) => collapseHomePrefix(p, homeDir));
}

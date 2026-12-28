/**
 * core/security/persistence-paths.ts
 *
 * Persistence path list — targets that prompt for writes and deletes even in bypass sessions
 * (spec PM-14, decision G, 2026-09-28).
 * Single definition. Both the decision (`isPersistencePath`) and the kernel (SBPL regex,
 * `sandbox-profile.ts`) derive from it, so the list is never duplicated.
 *
 * PATH executable folders (`~/.local/bin`, `/opt/homebrew/bin`, etc.) are **not included** (user decision —
 * install commands would prompt on every run, even in bypass). `~/.ssh` is already a hard credential rule, so
 * it is not added. Imperative persistence mechanisms (`launchctl`, login items via `osascript`) are not
 * paths, so they are out of scope.
 */
import path from "node:path";
import { foldPathName } from "./folded-path.js";
import { isWithin } from "./path-boundary.js";
import type { FoldedPersistence } from "../../contracts/security/path-tier.js";

/** Relative to home — exactly this file. */
export const HOME_PERSISTENCE_FILES: readonly string[] = [
  ".zshrc",
  ".zprofile",
  ".zshenv",
  ".zlogin",
  ".zlogout",
  ".bashrc",
  ".bash_profile",
  ".bash_login",
  ".bash_logout",
  ".profile",
  ".gitconfig",
  ".npmrc",
];

/**
 * Relative to home — this directory and its subdirectories.
 *
 * Login-time autostart locations for every supported OS live in this one list (no platform branch):
 * a folder that does not exist on the other OS never matches a real write, so the cost is nil.
 * - macOS: `Library/LaunchAgents`.
 * - Linux: the home-based entries of the systemd user unit search path (systemd.unit(5), "user mode
 *   load path") — `.config/systemd/user`, `.config/systemd/user.control` (a sibling, so `user` does not
 *   cover it) and `.local/share/systemd/user` — plus the XDG autostart folder `.config/autostart`.
 *   `$XDG_RUNTIME_DIR` entries are tmpfs and do not survive a reboot; `/etc`, `/usr` and `/run` entries are
 *   root-only. A custom `XDG_CONFIG_HOME`/`XDG_DATA_HOME` is not followed (the list is home-based).
 */
export const HOME_PERSISTENCE_DIRS: readonly string[] = [
  ".config/fish",
  ".config/git",
  "Library/LaunchAgents",
  ".config/systemd/user",
  ".config/systemd/user.control",
  ".local/share/systemd/user",
  ".config/autostart",
];

/** Absolute system paths — this directory and its subdirectories (where crontab is kept). */
export const SYSTEM_PERSISTENCE_DIRS: readonly string[] = ["/usr/lib/cron", "/private/var/at"];

export type PersistenceSegment = { readonly segment: string; readonly kind: "dir" | "file" };

/**
 * Location-independent — any path where this segment appears anywhere is a persistence path.
 * `dir` matches the path itself and its subpaths (including `.git/hooks/pre-commit`);
 * `file` matches only paths that end with exactly that file name.
 */
export const PERSISTENCE_SEGMENTS: readonly PersistenceSegment[] = [
  { segment: ".git/hooks", kind: "dir" },
  { segment: ".git/config", kind: "file" },
  { segment: ".envrc", kind: "file" },
];

function hasSegment(normalized: string, seg: PersistenceSegment): boolean {
  const needle = `/${seg.segment}`;
  if (seg.kind === "file") return normalized === seg.segment || normalized.endsWith(needle);
  return normalized === seg.segment || normalized.endsWith(needle) || normalized.includes(`${needle}/`);
}

/**
 * Whether `target` is a persistence path. It only has meaning after the caller (`outsideTier`)
 * has already judged it to be "outside home". Persistence paths inside home or inside a grant
 * (e.g. `.git/hooks` in a project repository) are already free in an earlier branch,
 * regardless of this function. Decision G is a rule that blocks removing the prompt outside,
 * not a new hard rule.
 *
 * `folded` adds the names a volume that ignores letter case opens as the same path (T-2347): a file that does not exist
 * yet and the last entry of a deletion or move keep the letters they were written with.
 */
export function isPersistencePath(
  target: string,
  persistenceRoots: readonly string[],
  folded?: FoldedPersistence,
): boolean {
  const resolved = path.resolve(target);
  if (persistenceRoots.some((root) => isWithin(resolved, root)) || inSegment(resolved)) return true;
  if (folded === undefined) return false;
  const key = foldPathName(resolved);
  return folded.roots.some((root) => isWithin(key, root)) || (folded.segments && inSegment(key));
}

/** The segments are written in their comparable form already (lower-case ASCII), so they match either shape. */
function inSegment(resolved: string): boolean {
  const normalized = resolved.split(path.sep).join("/");
  return PERSISTENCE_SEGMENTS.some((seg) => hasSegment(normalized, seg));
}

/**
 * Whether one of the persistence roots is `target` itself or lies below it, under any spelling `folded` covers:
 * deleting or moving `target` takes that root along (T-2065).
 */
export function holdsPersistencePath(
  target: string,
  persistenceRoots: readonly string[],
  folded?: FoldedPersistence,
): boolean {
  const resolved = path.resolve(target);
  if (persistenceRoots.some((root) => isWithin(root, resolved))) return true;
  if (folded === undefined || folded.roots.length === 0) return false;
  const key = foldPathName(resolved);
  return folded.roots.some((root) => isWithin(root, key));
}

/**
 * Builds the home-relative persistence paths as absolute paths. No IO (realpath is the caller's
 * responsibility — it must be normalized at the same time as the other spec fields, so the kernel
 * and the decision see the same strings).
 */
export function buildPersistenceRoots(homeDir: string): string[] {
  return [
    ...HOME_PERSISTENCE_FILES.map((f) => path.join(homeDir, f)),
    ...HOME_PERSISTENCE_DIRS.map((d) => path.join(homeDir, d)),
    ...SYSTEM_PERSISTENCE_DIRS,
  ];
}

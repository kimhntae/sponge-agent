/**
 * core/security/delete-guard.ts
 *
 * Verdict on whether a delete target is protected — a pure function. No IO.
 *
 * `decidePathAccess` (path-boundary) checks whether a path is **outside** the boundary. But even inside
 * the sandbox write allowlist, some things must not be deleted: the work root itself, critical paths,
 * `.git`, repo docs, managed files, the personal layer (including daily logs), skills, and the archive.
 * For writes, `InjectionWritePolicy` scans the **incoming content** to prevent
 * contamination, but deletes have no incoming content and bypass that check. This verdict fills the gap.
 *
 * **Why there is no recursive flag**: every root-relative protected path is a **direct child** of the root.
 * A recursive delete could only reach one if its target were the root or an ancestor, and rules 1 and 2
 * already reject those. A recursion-only rule would be unreachable code.
 *
 * **Why the tree is not walked**: seeing what lies below needs IO, and the verdict would then depend on
 * filesystem state. So the verdict is **lexical only**. As a result, a protected target nested at arbitrary
 * depth (e.g. recursively deleting `sub/`, which holds `sub/CLAUDE.md`) is not caught — a known limit.
 * `.git` is caught by the segment rule anywhere in the target path.
 *
 * **Moving a file away** (T-1771): `move_file` declares its source as a delete with `moved`. Every rule applies to
 * it as to a delete, except `archived-content`: a file leaves `archive/` by a declared move and no other way — what
 * a shell command removes there is put back (`core/projects/skeleton-restore.ts`, user decision D61). The
 * destination is not looked at here; it is judged as the write it is.
 *
 * With empty `writeRoots` (user turned isolation off), root-based rules are off, but segment and
 * pattern rules still apply — so protection does not vanish along with the isolation setting.
 *
 * **Held names** (T-1424, T-1431): in an older project an entry under a skeleton name added later may be the
 * user's own. For this session's home only, such an entry and everything under it skip the skeleton-name rules
 * (6 and 7) — it is not skeleton (spec WM-03), and inside the home the agent works freely (PM-02). The rules that
 * do not depend on a skeleton name (1–5) still apply, and the same name under another root or in another project
 * stays protected: this session knows only its own project's record.
 *
 * **Temporary zone** (T-2362): inside the zone a deletion needs no approval (spec PM-23), and nothing directly under a
 * zone root is a project's. So rule 7 skips the zone roots — those roots only, not everything below them: an approved
 * folder inside a zone is a root of its own and keeps its protected names. Every other rule applies in the zone too, and
 * the zone roots stay on `writeRoots` because rules 1 and 2 refuse deleting the zone folder itself. The code caches of
 * the zone are not this file's: the path tier refuses them as write carve-outs.
 *
 * **Letter case** (T-2348): the last entry of a target keeps the letters it was written with, and on a volume that
 * ignores letter case another spelling opens the same entry. There a target that passes as written is judged once more
 * with every name in its comparable form (`foldPathName`), by the same rules. The second verdict can only refuse. Which
 * volume it is needs IO, so the caller says (`ignoresLetterCase`).
 */
import path from "node:path";
import { foldPathName } from "./folded-path.js";
import { isWithin } from "./path-boundary.js";
import { RESERVED_ENTRIES } from "../projects/file-contracts.js";
import { isHeldEntryPath } from "../projects/skeleton-names.js";
import {
  detectManagedFileTargetPath,
  detectRepoDocTargetPath,
  touchesPrivateFilePath,
  touchesDailyLogPath,
  touchesSkillTreePath,
} from "../projects/write-guard.js";

/** Which rule denied the target — a log identifier. Does not carry the path. */
export type DeleteGuardRule =
  | "sandbox-root"
  | "root-ancestor"
  | "critical-path"
  | "git"
  | "repo-doc"
  | "managed"
  | "daily-log"
  | "personal-layer"
  | "skill-tree"
  | "archived-content"
  | "protected-child";

export type DeleteGuardDecision = { ok: true } | { ok: false; rule: DeleteGuardRule };

/** The skeleton names this session's project user holds, and that project's folder (realpath). */
export type HeldSkeletonEntries = { readonly home: string; readonly names: readonly string[] };

/**
 * Protected paths directly under the work root.
 *
 * The managed-file and skill regexes match only the `.sponge/…/projects/<id>/` layout.
 * Roots outside that layout, such as granted write folders, are protected by the same names.
 * The list is fixed per root, so over-matching is the safe direction.
 */
export const ROOT_PROTECTED_ENTRIES: readonly string[] = [
  ".git",
  // Managed files, the personal layer, and skill folders are defined once, as the reserved names in
  // `file-contracts.ts`. Re-listing them here would cause one-sided fixes (three copies were merged on
  // 2026-09-18). This array is only iterated; every matched rule is `protected-child`, so order is moot for
  // the verdict.
  ...RESERVED_ENTRIES.map((entry) => entry.name),
  "CLAUDE.md",
  "AGENTS.md",
];

/**
 * Protected folders whose contents may be moved out (`ReservedEntry.movableContents`). Deleting what is inside
 * them is refused under its own rule (`archived-content`), the one rule a declared move is let past.
 */
const MOVABLE_CONTENT_ENTRIES: ReadonlySet<string> = new Set(
  RESERVED_ENTRIES.filter((entry) => entry.movableContents).map((entry) => entry.name),
);

type RootProtected = { readonly name: string; readonly movableContents: boolean };

const ROOT_PROTECTED: readonly RootProtected[] = ROOT_PROTECTED_ENTRIES.map((name) => ({
  name,
  movableContents: MOVABLE_CONTENT_ENTRIES.has(name),
}));
const FOLDED_ROOT_PROTECTED: readonly RootProtected[] = ROOT_PROTECTED.map((entry) => ({
  ...entry,
  name: foldPathName(entry.name),
}));

function deny(rule: DeleteGuardRule): DeleteGuardDecision {
  return { ok: false, rule };
}

/**
 * Whether a path is a critical path: `/`, a direct child of `/`, the user home, or a direct child of the
 * home. Files and folders are not told apart — telling them apart needs IO (see the header).
 *
 * The knowledge of "what is critical" lives here only. `decideDeleteTarget` (declared deletes) and
 * `critical-removal.ts` (shell commands) both call it, so the two routes cannot drift apart. The kernel pins
 * the same set from `criticalPathRoots` (`SandboxSpec.denyUnlinkRoots`).
 *
 * @param target Absolute path. Must use the same normalization (realpath) as `userHome`.
 */
export function isCriticalPath(target: string, userHome: string): boolean {
  const resolved = path.resolve(target);
  return criticalPathRoots(userHome).some((root) => resolved === root || path.dirname(resolved) === root);
}

/**
 * The roots of the critical paths: a critical path is one of these or a direct child of one (`isCriticalPath`).
 * The resolver hands them to the kernel as `SandboxSpec.denyUnlinkRoots` in every session (T-1753), so an approved
 * folder that is itself a critical path (`~/Documents`) cannot be removed or moved by a shell either.
 */
export function criticalPathRoots(userHome: string): readonly string[] {
  return ["/", path.resolve(userHome)];
}

/**
 * Decides whether a delete target is protected. Rules apply top to bottom — the first rule that matches
 * is the one recorded in the log.
 *
 * @param target Absolute path of the entry to delete (the declared path after parent normalization)
 * @param writeRoots Session write allowlist roots. Empty array when isolation is off
 * @param userHome User home directory (realpath) — critical-path basis (spec PM-14, decision E, 2026-09-28).
 *   Must use the same normalization (realpath) as `target`. If only one side is normalized, symlink
 *   differences such as macOS `/var` ↔ `/private/var` misjudge "the home itself" and "directly under home".
 * @param held Held skeleton names of this session's home. Unset: none held — every rule applies.
 * @param moved Whether the entry is moved, not deleted (`PathAccess.moved`). Opens `archived-content` only.
 * @param ignoresLetterCase Whether the target's volume opens a name whatever its letter case (see the header).
 * @param tempZones The members of `writeRoots` that are temporary zone roots (`PathGrantView.tempZones`). Unset: none —
 *   every rule applies to every root.
 */
export function decideDeleteTarget(
  target: string,
  writeRoots: readonly string[],
  userHome: string,
  held?: HeldSkeletonEntries,
  moved = false,
  ignoresLetterCase = false,
  tempZones: readonly string[] = [],
): DeleteGuardDecision {
  const asWritten = judge(target, writeRoots, userHome, held, moved, ROOT_PROTECTED, tempZones);
  if (!asWritten.ok || !ignoresLetterCase) return asWritten;
  return judge(
    foldPathName(target),
    writeRoots.map(foldPathName),
    foldPathName(userHome),
    held === undefined ? undefined : { home: foldPathName(held.home), names: held.names },
    moved,
    FOLDED_ROOT_PROTECTED,
    tempZones.map(foldPathName),
  );
}

/** The rules themselves. Every name is given in one form — all as written, or all folded. */
function judge(
  target: string,
  writeRoots: readonly string[],
  userHome: string,
  held: HeldSkeletonEntries | undefined,
  moved: boolean,
  protectedEntries: readonly RootProtected[],
  tempZones: readonly string[],
): DeleteGuardDecision {
  const resolved = path.resolve(target);
  const roots = writeRoots.map((root) => path.resolve(root));
  const home = path.resolve(userHome);

  // 1. The work root itself — deleting the whole sandbox. The temporary zone roots are on `writeRoots` too, so this
  //    is also what refuses deleting a zone folder itself with a file tool (spec PM-23, T-880); the path tier lets
  //    the zone root through as `temp-zone`.
  if (roots.some((root) => root === resolved)) return deny("sandbox-root");
  // 2. An ancestor of the work root — the boundary blocks it first when isolated; this covers nested roots.
  if (roots.some((root) => isWithin(root, resolved))) return deny("root-ancestor");
  // 3. Critical paths: `/`, its direct children, home, and home's direct children. A one-level rule,
  //    so new folders count. Denied in every mode, including bypass and grant (decision E, no exceptions).
  if (isCriticalPath(resolved, home)) return deny("critical-path");
  // 4. `.git` segment — matches anywhere. `.gitignore` and `my.git` pass, as only an exact match counts
  if (resolved.split(/[/\\]/).includes(".git")) return deny("git");
  // 5. Repo docs — trust roots injected into the system prompt of every run
  if (detectRepoDocTargetPath(resolved)) return deny("repo-doc");
  // A held entry of this home is the user's, not skeleton: the skeleton-name rules below do not see it.
  if (held !== undefined && isHeldEntryPath(resolved, held.home, held.names)) return { ok: true };
  // 6. Managed files, the personal layer, and the skill tree — shares the write-guard regexes (no copies).
  //    One deny set, told apart only by rule so each gets its own reason; the daily log is checked before
  //    the rest of the personal layer because it is a subset of it.
  if (touchesDailyLogPath(resolved)) return deny("daily-log");
  if (touchesPrivateFilePath(resolved)) return deny("personal-layer");
  if (touchesSkillTreePath(resolved)) return deny("skill-tree");
  if (detectManagedFileTargetPath(resolved)) return deny("managed");
  // 7. A fixed protected path directly under the root, or anything inside one. Inside a folder whose
  //    contents may be moved out (the structure review's archive) the rule is `archived-content`: what
  //    the review kept instead of deleting is not deleted by the agent either. A declared move goes on to the
  //    other entries and roots, so being inside one archive does not open another protected path. A temporary zone
  //    root is no work root, so its direct children carry no protected name (see the header).
  const zones = new Set(tempZones.map((zone) => path.resolve(zone)));
  for (const root of roots) {
    if (zones.has(root)) continue;
    for (const { name, movableContents } of protectedEntries) {
      const protectedPath = path.join(root, name);
      if (!isWithin(resolved, protectedPath)) continue;
      const insideMovableFolder = movableContents && resolved !== protectedPath;
      if (insideMovableFolder && moved) continue;
      return deny(insideMovableFolder ? "archived-content" : "protected-child");
    }
  }
  return { ok: true };
}

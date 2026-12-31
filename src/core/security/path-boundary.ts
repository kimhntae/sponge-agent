/**
 * core/security/path-boundary.ts
 *
 * Path access verdict — pure functions. No IO.
 *
 * Unlike the bash gate's path reading (`core/security/path-escape.ts`), which **guesses paths from the command string**,
 * this takes the paths that tools **declare as arguments**. So the bypasses demonstrated in
 * shell string checks (variable expansion, command substitution, subshells) cannot occur in
 * principle — there is no shell to expand anything.
 *
 * ⚠️ **Limitation**: in-process tools do not go through the `sandbox-exec` boundary of §6-1.
 * This verdict is the **first line** of defense for file tools. It judges a path and cannot see what happens to it
 * afterwards: symlinks are resolved by `realpathOrSelf` at declaration time (adapters), and the tool then opens that
 * judged path in a way that fails when a link has appeared on it (`platform/fs/link-free-path.ts`, T-2423). `send_file`
 * declares no path — it judges the project folder itself — and its file is opened the same way when it is uploaded
 * (`platform/fs/outgoing-file.ts`, T-2437).
 *
 * **Condition for the "first line"** (corrected 2026-09-18, updated 2026-09-26): it holds **on every
 * platform and under every configuration**. It did not hold before: boundary creation was tied to
 * kernel availability (macOS Seatbelt), so on non-macOS this verdict never ran at all, while this
 * comment and CLAUDE.md claimed it was "argument-based, hence cross-platform." Boundary computation
 * now checks no conditions (`resolveBoundaryFor` in `app/bootstrap/session-executor.ts`; the removed
 * `sandbox.enabled` used to turn it off), so that description matches reality. The kernel wrap of
 * shell processes is still macOS-only and is decided by a separate value (`KernelSandbox`).
 */
import path from "node:path";
import { assertAllAxesConsumed } from "./sandbox-axes.js";
import { isTempBunModule } from "./temp-code-caches.js";
import type { PathAccess } from "../../contracts/security/path-access.js";
import type { SandboxSpec } from "../../contracts/security/sandbox.js";

/**
 * Which rule denied it — a log identifier. Does not carry the path (same shape as `DeleteGuardRule`).
 *
 * Keeping `write-outside` (outside the boundary) and `write-carved-out` (the personal layer **inside** it)
 * apart matters because their causes differ entirely in operation: the former means a tool pointed at the
 * wrong place, the latter means a scheduled run tried to touch personal memory.
 */
export type PathBoundaryRule = "write-outside" | "write-carved-out" | "read-denied";

export type PathBoundaryDecision = { ok: true } | { ok: false; rule: PathBoundaryRule };

/**
 * Returns whether `child` is `parent` itself or lies beneath it.
 *
 * A plain `startsWith` misjudges `/a/bc` as beneath `/a/b`. It requires a boundary character (separator)
 * to prevent that misjudgment.
 */
export function isWithin(child: string, parent: string): boolean {
  const c = path.resolve(child);
  const p = path.resolve(parent);
  if (c === p) return true;
  return c.startsWith(p.endsWith(path.sep) ? p : p + path.sep);
}

/** Path depth: how many levels below the root. The measure of a "narrower" rule. */
export function pathDepth(p: string): number {
  return path.resolve(p).split(path.sep).filter((seg) => seg.length > 0).length;
}

/**
 * Read-denial verdict — **the most narrowly matching rule wins; at equal depth, deny**.
 *
 * Compares the deepest `denyReadPaths` entry containing `target` with the deepest `allowReadPaths` entry.
 * Claude Code `sandbox.filesystem` (denyRead/allowRead) and the SBPL output order
 * (`sandbox-profile.ts` — ascending depth, later entries win) must give **the same result**. Three places
 * looking at one set is why this axis exists (project-fs-boundary D-A3).
 */
export function isReadDenied(
  target: string,
  spec: Pick<SandboxSpec, "denyReadPaths" | "allowReadPaths">,
): boolean {
  const deepest = (roots: readonly string[]): number =>
    roots.reduce((max, root) => (isWithin(target, root) ? Math.max(max, pathDepth(root)) : max), -1);
  const denyDepth = deepest(spec.denyReadPaths);
  if (denyDepth < 0) return false;
  return denyDepth >= deepest(spec.allowReadPaths);
}

/**
 * Whether a write to `target` is refused by the carve-out: a listed path or anything below it, or a bun native module in
 * a temporary zone, which has no fixed path to list (`temp-code-caches.ts`). Every write decision asks this one function.
 */
export function isWriteCarvedOut(target: string, spec: Pick<SandboxSpec, "denyWritePaths">): boolean {
  return spec.denyWritePaths.some((denied) => isWithin(target, denied)) || isTempBunModule(target, spec.denyWritePaths);
}

/**
 * Judges whether the reported paths stay within the boundary.
 *
 * The boundary model follows `SandboxSpec` as-is: writes are allowlist **− carve-out**
 * (everything outside is denied, and exceptions inside it too); reads are deny-list **+ re-allow**
 * (`isReadDenied`). **Any single denial denies the whole check.**
 *
 * ⚠️ **Condition order is priority**: for writes, the carve-out is checked **before** the allowlist.
 * Reversed, the personal layer would pass for sitting inside the project, making the carve-out moot.
 * Deletion is a kind of write, so it is checked against the write allowlist; protected targets **inside**
 * the boundary are judged not by this function but by `delete-guard.ts`.
 *
 * Exhaustive via `switch` + `never`: if a mode is added and omitted here, it becomes a compile error.
 */
export function decidePathAccess(
  paths: readonly PathAccess[],
  sandbox: SandboxSpec,
): PathBoundaryDecision {
  const {
    writePaths: _w,
    denyWritePaths: _dw,
    denyReadPaths: _dr,
    allowReadPaths: _ar,
    denyOutboundPorts: _dp, // network axis — unrelated to file path judgment, ignored
    denyOutboundNetwork: _dn, // network axis — ignored, as above
    // Kernel-only: the shell can hide a zone root behind a variable; a file tool names its path, and the zone
    // root itself is inside `writePaths` here, as it was before this axis (T-077 — the tier decides file tools).
    denyUnlinkPaths: _du,
    // Kernel-only: a file tool's removal of a critical path is refused by `decideDeleteTarget` (`isCriticalPath`).
    denyUnlinkRoots: _dur,
    broadWrite: _bw, // bypass matters only with a grant (decidePathTier); this grant-less check ignores it
    // Kernel-only: a narrowed session's file tools are already refused outside the home and its reopened paths
    // (no approval surface, spec PM-11), so the shell is the one that needs it (run T-1162).
    narrowRead: _nr,
    ...rest
  } = sandbox;
  assertAllAxesConsumed(rest);

  for (const access of paths) {
    const target = path.resolve(access.path);
    switch (access.mode) {
      case "read":
        if (isReadDenied(target, sandbox)) {
          return { ok: false, rule: "read-denied" };
        }
        break;
      case "write":
      case "delete":
        // deny beats allow — this order is the whole carve-out.
        if (isWriteCarvedOut(target, sandbox)) {
          return { ok: false, rule: "write-carved-out" };
        }
        if (!sandbox.writePaths.some((allowed) => isWithin(target, allowed))) {
          return { ok: false, rule: "write-outside" };
        }
        break;
      default: {
        const unreachable: never = access;
        return unreachable;
      }
    }
  }
  return { ok: true };
}

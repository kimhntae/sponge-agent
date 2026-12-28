/**
 * app/security/policies/delete-guard-policy.ts
 *
 * The delete-guard pre-check: protected targets inside the boundary cannot be deleted, and critical paths
 * cannot be removed or moved away through the shell. It reads the file system only to resolve shell paths and to ask
 * whether a target's volume ignores letter case; its only side effect is the injected logger.
 */
import type { PolicyContext, PolicyVerdict, ToolPolicy } from "../../../contracts/security/tool-policy.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { ignoresLetterCase as volumeIgnoresLetterCase, resolveShellPath } from "../../../platform/sandbox/normalize.js";
import { decideDeleteTarget, type DeleteGuardRule } from "../../../core/security/delete-guard.js";
import { findCriticalRemoval } from "../../../core/security/critical-removal.js";

/**
 * Denies when a delete declaration (a deletion, or the source of a move — `moved`) targets a protected item **inside** the boundary (work root, managed
 * files, skills, `.git`, repo docs). The judgment is a pure function in `core/security/delete-guard.ts`.
 *
 * **Why not inside `PathBoundaryPolicy`**: that policy decides on the boundary and denies outright when
 * `sandbox === undefined` (boundary not assembled). Delete protection is a separate judgment: segment and
 * pattern rules (`.git`, repo docs, managed files, skills) still apply without writeRoots; only the
 * root-based rules are disabled.
 *
 * `InjectionWritePolicy` for writes scans **incoming content**, but deletes have no incoming content, so that
 * check is bypassed entirely. This policy fills that gap (the same attack surface as skills.md D3).
 *
 * A `bash` call carries no delete declaration, so its command string is judged as well: moving away or
 * deleting a critical path through the shell is denied by the same critical-path rule
 * (`core/security/critical-removal.ts`). Without this, the rule held for one tool only.
 */
export class DeleteGuardPolicy implements ToolPolicy {
  /**
   * @param userHome Realpath of the user home; the basis for judging critical paths
   *   (spec PM-14, decision E, 2026-09-28). Must use the same normalization as the `target`
   *   that `decideDeleteTarget` compares.
   * @param ignoresLetterCase Whether a target's volume opens a name whatever its letter case (T-2348). Asked per
   *   target, because protected names such as `.git` may lie on any volume. Tests pass an answer for volumes this
   *   machine does not have.
   */
  constructor(
    private readonly logger: StructuredLogger | undefined,
    private readonly userHome: string,
    private readonly ignoresLetterCase: (target: string) => boolean = (target) => volumeIgnoresLetterCase(target),
  ) {}

  check(context: PolicyContext): PolicyVerdict {
    return this.denyingRule(context) === null ? "allow" : "deny";
  }

  /**
   * Which rule denies this call, or `null` when the delete guard lets it through. The engine uses the
   * rule to pick the denial reason; `check` is derived from it, so the two cannot disagree. (Not named `decide`: `ToolPolicy` already uses that name for a different contract.)
   */
  denyingRule(context: PolicyContext): DeleteGuardRule | null {
    if (
      context.toolName === "bash" &&
      context.command &&
      findCriticalRemoval(context.command, this.userHome, (literal, shape) => resolveShellPath(literal, shape))
    ) {
      // Neither the command nor the path is logged — only the rule identifier.
      this.logger?.info("delete_guard.denied", { tool: context.toolName, rule: "critical-path" });
      return "critical-path";
    }
    const writeRoots = context.sandbox?.writePaths ?? [];
    // The names this project's user holds are the user's (T-1431); absent means none held — every rule applies.
    const grants = context.pathGrants;
    const held =
      grants?.heldSkeletonNames === undefined ? undefined : { home: grants.home, names: grants.heldSkeletonNames };
    // The zone roots this session opened (T-2362); absent means none — the protected names hold under every root.
    const tempZones = grants?.tempZones ?? [];
    for (const access of context.paths ?? []) {
      if (access.mode !== "delete") continue;
      const decision = decideDeleteTarget(
        access.path,
        writeRoots,
        this.userHome,
        held,
        access.moved === true,
        this.ignoresLetterCase(access.path),
        tempZones,
      );
      if (!decision.ok) {
        // Paths are not logged — only the rule identifier.
        this.logger?.info("delete_guard.denied", { tool: context.toolName, rule: decision.rule });
        return decision.rule;
      }
    }
    return null;
  }
}

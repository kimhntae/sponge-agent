/**
 * app/security/policies/managed-names-policy.ts
 *
 * Refuses a call that touches a managed file (PROJECT.md·STRUCTURE.md·todo.md·memory.md) when the skeleton
 * names its project's user holds cannot be read — an IO error reading `project.json` (T-1718).
 *
 * Why refuse: a held name is the user's own entry, not a managed file, and the write watch leaves it alone
 * (`app/projects/write-guard-recorder.ts`). Without the names the watch cannot tell the two apart: watching
 * could restore over the user's file, not watching leaves a managed file with no recovery point. Not knowing is
 * read as "may be skeleton", the closed side, the same rule as the boundary that refuses a run whose
 * `project.json` cannot be read. A hook cannot stop a call (`HookRegistry` swallows its errors), so the refusal
 * is made here, before the call runs, and its reason tells the user what could not be read.
 *
 * - The targets are the write watch's own (`managedWriteTargets`): the policy never clears a call whose
 *   targets the watch reads differently.
 * - `undefined` from the lookup (the record cannot be used or written) is not a refusal: the watch then watches
 *   every target (T-1432). Only a throw refuses.
 * - The lookup can write `project.json` (it decides names not checked yet), so the engine runs this check last:
 *   a call another check refuses never reaches it.
 * - The log carries the project and the error's name only — never a path or the error message.
 */
import type { PolicyContext, PolicyVerdict, ToolPolicy } from "../../../contracts/security/tool-policy.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { managedWriteTargets } from "../../../core/security/project-path-command.js";

export class ManagedNamesPolicy implements ToolPolicy {
  constructor(
    /** The skeleton names a project's user holds (`SkeletonNames.held`) — throws on an IO error. */
    private readonly heldNames: (projectId: string) => readonly string[] | undefined,
    private readonly logger?: StructuredLogger,
  ) {}

  check(context: PolicyContext): PolicyVerdict {
    const command = context.toolName === "bash" ? context.command : undefined;
    const projects = new Set(managedWriteTargets(command, context.paths).map((target) => target.projectId));
    for (const projectId of projects) {
      try {
        this.heldNames(projectId);
      } catch (error) {
        this.logger?.warn("security.managed_names.unreadable", {
          projectId,
          error: error instanceof Error ? error.name : "unknown",
        });
        return "deny";
      }
    }
    return "allow";
  }
}

/**
 * app/projects/project-removal.ts
 *
 * Deleting a project, end to end. The store only moves the two folders into the archive
 * (`ProjectStore.deleteProject`); everything keyed by the project's sessions that lives in this
 * process is cleared here. Both halves are needed for the name to be free again: session keys are a
 * deterministic function of project and channel, so a project created under the same name asks for
 * the very same keys and would otherwise meet the old conversation, approvals, bypass, `/context` memo,
 * shell, structure-revert notice, and scheduled jobs.
 *
 * Order, and why each step sits where it does:
 *  1. Wait for queued writes. The session file and transcript writers create parent folders, so a
 *     write landing after the move would bring the state folder back at the old name. A write asked for
 *     after the move is refused by those writers themselves (`project-liveness.ts`): the registry no longer
 *     has the project.
 *  2. Collect the project's session keys — before the move, while the session file is still there.
 *  3. Refuse if a run or a job of the project is in flight. A running run keeps writing. The project browser was
 *     closed before step 2 (an `await`); if it is running again here, refuse the same way.
 *  3a. Remove the project browser's profile (spec PM-27 — the login state must not reach the archive). Synchronous,
 *     so it stays inside the no-`await` stretch; when it fails, nothing is moved.
 *  4. Move the folders (the store).
 *  5. Clear memory — only when the move succeeded.
 * Steps 2–5 run without an `await` in between, so no run can start between the check and the move.
 * Ending the sessions (`app/agent/session-end.ts` — grants, bypass, executor state, persistent shell) is the
 * one async part: it is started in the loop and awaited at the very end.
 *
 * A cleanup step that throws is logged and the rest still run; the deletion is reported as done,
 * because the folders have already moved and saying "failed" would be untrue.
 *
 * Dependencies are narrow function ports so the order is testable without IO. The gateway assembly
 * binds them (`entrypoints/gateway/assembly/gateway-core.ts`).
 */
import type { ProjectBusy } from "../../contracts/commands/owner-commands.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import { errorMessage } from "../../contracts/errors.js";

/**
 * `refused` — nothing was touched and the user can retry later (`busy` says what is running).
 * `failed` — the move itself went wrong; the reason says what state the folders are in.
 */
export type RemoveProjectResult =
  | { ok: true; archivedTo?: string; unboundKeys: readonly string[] }
  | { ok: false; kind: "refused"; busy: ProjectBusy; reason: string }
  | { ok: false; kind: "failed"; reason: string };

export type ProjectRemovalDeps = {
  /** `ProjectStore` satisfies it structurally. */
  store: {
    deleteProject(name: string): { ok: true; archivedTo?: string; unboundKeys: readonly string[] } | { ok: false; reason: string };
  };
  /** Resolves once the project's queued file writes are on disk. Must not reject. */
  settleWrites(projectId: string): Promise<void>;
  /** Every session key of the project, from disk and memory. */
  listSessionKeys(projectId: string): string[];
  hasActiveRun(sessionKey: string): boolean;
  hasRunningJob(projectId: string): boolean;
  /** Empties the in-memory conversation of one session. */
  clearTranscript(sessionKey: string): void;
  /**
   * Ends one session — the same `SessionEnd` `sessions.delete` uses (approvals, bypass, `/context`, and the
   * persistent shell, whose working directory was the moved project folder).
   */
  endSession(sessionKey: string): Promise<void>;
  /** Drops the project's pending structure-revert notice, so a project recreated under the name does not get it. */
  forgetStructureReverted(projectId: string): void;
  /** Drops the project's cached session entries. Writes nothing. */
  forgetSessions(projectId: string): void;
  /** Takes the project's jobs out of the scheduler without rewriting the job file. */
  dropJobs(projectId: string): number;
  /**
   * The project browser (T-1471 D9). Absent when the gateway has no browser: then there is no profile to remove.
   * `close` runs before the checks; `isRunning` and `removeProfile` run in the synchronous stretch before the move.
   */
  browser?: {
    close(projectId: string): Promise<void>;
    isRunning(projectId: string): boolean;
    removeProfile(projectId: string): { readonly ok: true } | { readonly ok: false; readonly detail: string };
  };
  logger?: StructuredLogger;
};

export async function removeProject(deps: ProjectRemovalDeps, name: string): Promise<RemoveProjectResult> {
  await deps.settleWrites(name);
  // Closing Chrome is async, so it happens before the checks; the checks below see whether it started again.
  await deps.browser?.close(name);

  // No `await` from here to the end of the cleanup loop — see the header.
  const sessionKeys = deps.listSessionKeys(name);
  if (sessionKeys.some((key) => deps.hasActiveRun(key))) {
    return {
      ok: false,
      kind: "refused",
      busy: "run",
      reason: `project is busy (a run is in progress): ${name} — try again when it ends`,
    };
  }
  if (deps.hasRunningJob(name)) {
    return {
      ok: false,
      kind: "refused",
      busy: "job",
      reason: `project is busy (a scheduled job is running): ${name} — try again when it ends`,
    };
  }
  if (deps.browser?.isRunning(name) === true) {
    return {
      ok: false,
      kind: "refused",
      busy: "run",
      reason: `project is busy (its browser is in use): ${name} — try again when it ends`,
    };
  }
  const profile = deps.browser?.removeProfile(name);
  if (profile !== undefined && !profile.ok) {
    deps.logger?.warn("projects.removal.browser_profile_failed", { error: profile.detail });
    return { ok: false, kind: "failed", reason: `could not remove the project browser's login state: ${profile.detail} — nothing was moved` };
  }

  const moved = deps.store.deleteProject(name);
  if (!moved.ok) return { ok: false, kind: "failed", reason: moved.reason };

  const cleanup = (step: string, action: () => void): void => {
    try {
      action();
    } catch (error) {
      // Logs carry no project names (A-06).
      deps.logger?.warn("projects.removal.cleanup_failed", { step, error: errorMessage(error) });
    }
  };
  cleanup("dropJobs", () => deps.dropJobs(name));
  const ending: Array<Promise<void>> = [];
  for (const key of sessionKeys) {
    cleanup("clearTranscript", () => deps.clearTranscript(key));
    cleanup("endSession", () => {
      ending.push(
        deps.endSession(key).catch((error: unknown) => {
          deps.logger?.warn("projects.removal.cleanup_failed", { step: "endSession", error: errorMessage(error) });
        }),
      );
    });
  }
  cleanup("forgetSessions", () => deps.forgetSessions(name));
  cleanup("forgetStructureReverted", () => deps.forgetStructureReverted(name));

  await Promise.all(ending);
  return moved.archivedTo !== undefined
    ? { ok: true, archivedTo: moved.archivedTo, unboundKeys: moved.unboundKeys }
    : { ok: true, unboundKeys: moved.unboundKeys };
}

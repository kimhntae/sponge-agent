/**
 * app/projects/skeleton-guard.ts
 *
 * The after-command skeleton check of one session (T-1741): before each bash command the restore point is brought
 * up to date, after it what the command removed or moved is put back and one line is returned for the tool result.
 * What is covered and why the command string is not read: the header of `core/projects/skeleton-restore.ts`.
 *
 * - **Held names** are read before every command (`SkeletonNames.held`): an entry under a name this project's user
 *   holds is theirs, not skeleton, and a user can take a name over between commands. When the names cannot be read
 *   (an IO error) that command is not checked — whether an entry is the user's is unknown, and putting one back
 *   could overwrite the user's file. The write guard follows the same rule (`write-guard-recorder.ts`).
 * - **Managed files** directly under the project folder go back through `createManagedFileRestore`, the one path
 *   that puts back a managed file's content (personal-layer files get the writer's audit record). Files under the
 *   personal-layer folder and the archive folder are copied back from the point.
 * - **Managed content** is what it was right before the command (`CommandOriginals`, T-1769), not the point's: the
 *   point is a hard link, so a file emptied and then deleted is empty there too. It is taken here, after the
 *   approval, into the slot the write watch compares with, and this check keeps the slot it took. With no run id or
 *   no content in the slot, the file comes back from the point, with a warning
 *   (`project.skeleton.original_missing`) and the same changed-content notice as the files that have no copy.
 * - **Links** standing in the way are removed first. When a folder cannot be put back, nothing under it is tried: a
 *   link left there would send the write to its other side.
 * - **Never throws.** A check that fails is logged and the command's result stands — like the hooks, it never stops
 *   a run. What could not be put back is named in the line, not only logged.
 *
 * A file `move_file` takes out of `archive/` between commands is not put back: the next command's point no longer
 * holds it. What `move_file` or the structure review takes out while a command runs, in any session of the project,
 * is told to this check (`DeclaredMoves`, T-1776) and not put back either. The check collects from right before the
 * point is taken until it is done, and stops however it ends: a check left collecting would never be released.
 *
 * Accepted limits: a process the command left running in the background (`(sleep 5; rm memory.md) &`) can remove
 * an entry after the check, and the next command's point no longer holds it. Another session of the same project
 * keeps its own point, so a removal that happens while both run is put back by whichever checks. `move_file` is
 * asynchronous: a check that runs after the source's name is gone but before the tool tells of it puts the file back
 * in `archive/`; it also stays where it was taken, and the command's notice names it. The structure review has no
 * such moment. When bash calls of one run overlap, a later call's "before" is the moment its check was taken,
 * possibly in the middle of the earlier command; the slot the earlier call keeps is not affected.
 */
import type { SkeletonCheck, SkeletonGuard } from "../../contracts/projects/skeleton-guard.js";
import { isManagedFileName } from "../../core/projects/file-contracts.js";
import {
  planSkeletonRestore,
  renderSkeletonRestoredNotice,
  skeletonRestoreScope,
  takeOutFiles,
  type DeclaredMove,
  type RestorePointEntry,
  type SkeletonRestoreScope,
} from "../../core/projects/skeleton-restore.js";
import type { SkeletonRestorePoint } from "../../platform/projects/skeleton-restore-point.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import type { CommandOriginals, CommandOriginalsSlot } from "./command-originals.js";
import type { DeclaredMoves } from "./declared-moves.js";
import type { RestoreManagedFile } from "./managed-file-restore.js";

/** The code of a thrown error for a log — never its message, which can carry a path. */
const errorCode = (error: unknown): string =>
  typeof error === "object" && error !== null && "code" in error
    ? String(error.code)
    : error instanceof Error
      ? error.name
      : "unknown";

const NO_CHECK: SkeletonCheck = { afterCommand: () => "" };

export type SkeletonGuardOptions = {
  readonly projectId: string;
  readonly point: Pick<SkeletonRestorePoint, "take" | "observe" | "removeLink" | "makeFolder" | "copyBack" | "read">;
  /** `SkeletonNames.held` — `undefined` means none held; a throw means unknown. */
  readonly heldNames: (projectId: string) => readonly string[] | undefined;
  readonly restore: RestoreManagedFile;
  /** The instance the write watch compares with. */
  readonly originals: Pick<CommandOriginals, "capture">;
  /** The instance `move_file` and the structure review tell of their moves. */
  readonly declaredMoves: Pick<DeclaredMoves, "begin">;
  readonly logger: StructuredLogger;
};

export function createSkeletonGuard(options: SkeletonGuardOptions): SkeletonGuard {
  const { projectId, point, heldNames, restore, originals, declaredMoves, logger } = options;

  const putBack = (
    entries: readonly RestorePointEntry[],
    scope: SkeletonRestoreScope,
    slot: CommandOriginalsSlot | undefined,
    moves: readonly DeclaredMove[],
  ): string => {
    const plan = planSkeletonRestore(entries, point.observe(), scope, moves);
    const blocked = plan.blocked ?? [];
    if (plan.folders.length === 0 && plan.files.length === 0 && blocked.length === 0) return "";
    const links = new Set(plan.links);
    const restored: string[] = [];
    const failed: string[] = [...blocked];
    const unmade: string[] = [];
    /** Puts one entry back, unless a folder above it could not be; `label` is its name in the notice. */
    const attempt = (entry: string, label: string, step: () => void): boolean => {
      if (unmade.some((folder) => entry.startsWith(`${folder}/`))) {
        failed.push(label);
        return false;
      }
      try {
        if (links.has(entry)) point.removeLink(entry);
        step();
        restored.push(label);
        return true;
      } catch (error) {
        failed.push(label);
        logger.error("project.skeleton.restore_failed", { projectId, entry: label, error: errorCode(error) });
        return false;
      }
    };
    for (const folder of plan.folders) {
      if (!attempt(folder, `${folder}/`, () => point.makeFolder(folder))) unmade.push(folder);
    }
    // Files that came back with the point's content — only these can have come back changed.
    const fromPoint = new Set<string>();
    for (const file of plan.files) {
      attempt(file, file, () => {
        if (!isManagedFileName(file)) {
          point.copyBack(file);
          fromPoint.add(file);
          return;
        }
        // `null` (not there when the slot was taken) is no more the content before the command than a missing entry.
        const original = slot?.files.get(file) ?? undefined;
        if (original !== undefined) {
          restore(projectId, file, original, "skeleton-restore");
          return;
        }
        logger.warn("project.skeleton.original_missing", { projectId, file });
        restore(projectId, file, point.read(file), "skeleton-restore");
        fromPoint.add(file);
      });
    }
    const changed = (plan.changed ?? []).filter((file) => fromPoint.has(file));
    const takeOut = takeOutFiles([...fromPoint], scope);
    logger.warn("project.skeleton.restored", { projectId, restored, failed, changed });
    return renderSkeletonRestoredNotice(restored, failed, { changed, takeOut });
  };

  return {
    beforeCommand: (runId) => {
      let held: readonly string[];
      try {
        held = heldNames(projectId) ?? [];
      } catch (error) {
        logger.warn("project.skeleton_guard.held_unreadable", { projectId, error: errorCode(error) });
        return NO_CHECK;
      }
      const scope = skeletonRestoreScope(held);
      // Before the point is taken, so no move falls between the two.
      const watch = declaredMoves.begin(projectId);
      let entries: readonly RestorePointEntry[];
      try {
        entries = point.take(scope);
      } catch (error) {
        watch.end();
        logger.warn("project.skeleton_guard.point_failed", { projectId, error: errorCode(error) });
        return NO_CHECK;
      }
      let slot: CommandOriginalsSlot | undefined;
      try {
        slot = runId === undefined ? undefined : originals.capture(runId, projectId, held);
      } catch (error) {
        watch.end();
        throw error;
      }
      let done = false;
      return {
        afterCommand: () => {
          if (done) return "";
          done = true;
          try {
            return putBack(entries, scope, slot, watch.moves());
          } catch (error) {
            logger.error("project.skeleton_guard.check_failed", { projectId, error: errorCode(error) });
            return "";
          } finally {
            watch.end();
          }
        },
      };
    },
  };
}

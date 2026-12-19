/**
 * app/security/rollback-review-service.ts
 *
 * Asks the owner about each pending rollback candidate of a project (WS-3) and carries out the answer.
 * Called by the session executor at the start of a live-owner run, **before** the context is assembled,
 * so a rolled-back file is what that run reads.
 *
 * Why sponge asks directly instead of telling the model: the model about to run is the one reading the
 * contaminated file, so leaving "offer a rollback" to it could be skipped silently.
 *
 * Answers (scope `once` only):
 * - `once` → put the file back to the candidate's pre-image, then drop the candidate. If the restore
 *   fails the candidate stays, so the rollback point is not lost.
 * - `deny` → keep the current content and drop the candidate.
 * - `unavailable` (no surface to ask through) and `unanswered` (timeout or a failed surface, T-1929) → keep the
 *   candidate and ask again on the next live-owner run, with no limit on how often (T-1940). Not answering is not
 *   a choice to keep the content: dropping the candidate would lose the rollback point for good, while keeping it
 *   only costs one more question. The `deferred` log carries which of the two it was.
 *
 * One unanswered window ends the review for this run (T-1960): every candidate after it is kept without being
 * asked and is asked again on the next live-owner run. Each window waits up to the approval deadline, so asking
 * them all would hold the owner's run for N deadlines when nobody is there; this way the delay is at most one.
 * The skipped candidates are not looked at (not even their file name) and each gets a `deferred` log with
 * `skippedAfter` naming the file whose window went unanswered. `unavailable` does not stop the loop: it returns
 * at once, so it costs no wait.
 *
 * Never throws: a failure here must not stop the owner's run.
 */
import { ONCE_ONLY_CHOICES, type ApprovalRequest, type ApprovalResult } from "../../contracts/security/approval.js";
import type { RollbackCandidate } from "../../contracts/projects/rollback-candidate.js";
import { isManagedFileName } from "../../core/projects/file-contracts.js";
import { approvalLine } from "../../core/security/approval-display.js";
import { reviewState, windowLines } from "../../core/security/provenance.js";
import type { RollbackCandidateStore } from "../../platform/projects/rollback-candidate-store.js";
import type { ProjectStore } from "../../platform/projects/store.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import type { RestoreManagedFile } from "../projects/managed-file-restore.js";
import { errorMessage } from "../../contracts/errors.js";

export type AskRollback = (request: ApprovalRequest) => Promise<ApprovalResult>;

export type RollbackReviewService = {
  reviewPending(projectId: string, ask: AskRollback): Promise<void>;
};

/**
 * The added lines as the window shows them: they can hold text a web page planted, so each is written out as one line
 * (T-2036), and lines past the window's limit are counted.
 */
function shownLines(added: readonly string[]): string[] {
  const shown = windowLines(added.map((line) => approvalLine(line.replace(/\r$/, ""))));
  if (added.length <= shown.length) return shown;
  // The count takes the last row, so the window stays within its limit.
  const kept = shown.slice(0, -1);
  return [...kept, `…⟨+${added.length - kept.length}⟩`];
}

export function createRollbackReviewService(deps: {
  candidates: Pick<RollbackCandidateStore, "list" | "remove">;
  store: Pick<ProjectStore, "readProjectFile">;
  restore: RestoreManagedFile;
  logger: StructuredLogger;
}): RollbackReviewService {
  const { candidates, store, restore, logger } = deps;

  const requestFor = (projectId: string, candidate: RollbackCandidate, changedSince: boolean): ApprovalRequest => ({
    kind: "rollback",
    toolName: "rollback",
    mode: "write",
    scopes: ONCE_ONLY_CHOICES,
    rollback: {
      project: projectId,
      file: candidate.file,
      sources: [...new Set(candidate.sources.map((s) => s.toolName))],
      lines: shownLines(candidate.addedLines),
      changedSince,
    },
  });

  /** Returns the owner's answer, or `undefined` when the candidate was dropped without asking. */
  const reviewOne = async (
    projectId: string,
    candidate: RollbackCandidate,
    ask: AskRollback,
  ): Promise<ApprovalResult | undefined> => {
    const file = candidate.file;
    if (!isManagedFileName(file)) {
      // Only the write guard writes candidates, and it only sees managed files; anything else is a
      // hand-edited or foreign entry and is dropped rather than restored.
      logger.warn("security.provenance.invalid_candidate", { projectId, file });
      candidates.remove(projectId, file);
      return undefined;
    }
    const state = reviewState(candidate, store.readProjectFile(projectId, file));
    const fields = { projectId, file, signatureIds: candidate.signatureIds, changedSince: state === "changed-since" };
    const answer = await ask(requestFor(projectId, candidate, state === "changed-since"));
    if (answer === "once") {
      restore(projectId, file, candidate.preImage, "rollback-restore");
      candidates.remove(projectId, file);
      logger.warn("security.provenance.restored", fields);
      return answer;
    }
    if (answer === "unavailable" || answer === "unanswered") {
      logger.info("security.provenance.deferred", { ...fields, answer });
      return answer;
    }
    candidates.remove(projectId, file);
    logger.info("security.provenance.dismissed", fields);
    return answer;
  };

  return {
    async reviewPending(projectId, ask) {
      const pending = candidates.list(projectId);
      for (const [index, candidate] of pending.entries()) {
        try {
          if ((await reviewOne(projectId, candidate, ask)) === "unanswered") {
            for (const skipped of pending.slice(index + 1)) {
              logger.info("security.provenance.deferred", {
                projectId,
                file: skipped.file,
                signatureIds: skipped.signatureIds,
                answer: "unanswered",
                skippedAfter: candidate.file,
              });
            }
            return;
          }
        } catch (error) {
          logger.error("security.provenance.review_failed", {
            projectId,
            file: candidate.file,
            reason: errorMessage(error),
          });
        }
      }
    },
  };
}

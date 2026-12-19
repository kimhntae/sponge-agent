/**
 * app/projects/write-guard-recorder.ts
 *
 * Managed-file write watch — two-point hook subscriber (loop C, D4).
 *
 * - on_tool_call: keeps the original of each managed file (PROJECT.md·STRUCTURE.md·todo.md·memory.md) the call
 *   can write, **before** execution (a post-hook alone would lose the original). Which files, per tool kind:
 *   - **bash**: all four of the session's project, every command — the command string is not read (T-1748). A
 *     script or an interpreter can write `memory.md` without its name ever appearing in the command, so a target
 *     list read from the string is best effort, not a guarantee (the same layer as the skeleton check, T-1741).
 *     The copies are kept in `CommandOriginals`, shared with the skeleton check, which takes them again right before
 *     the command (T-1769). The four are small, budget-capped files. Only a file whose content the command **changed** is checked
 *     afterwards, and only then is its pre-command copy saved as a snapshot in the state folder — an unchanged
 *     file leaves nothing behind. Other projects' files are not watched for bash: their folders are inside the
 *     kernel seal, the layer that keeps a session out of them.
 *   - **file tools**: the paths the call declares (exact, not read from a string), snapshotted before execution.
 * - on_tool_result: re-reads the file and checks its state — loss of a required PROJECT.md
 *   heading (damage) or budget overrun. On damage, logs a recovery suggestion that includes
 *   the snapshot path.
 *   On high-severity injection detection, immediately restores the original captured in
 *   on_tool_call (WS-2 post-hoc safety net for writes that slipped past the InjectionWritePolicy
 *   pre-exec block via heredoc etc., 02_architect_plan D3).
 *
 *   STRUCTURE.md has a hard cap — a write over it is reverted the same way, and the revert is
 *   reported via `onStructureReverted` so the next context assembly carries it in its health signal
 *   (a hook cannot alter the tool result).
 *
 *   Below high (WS-3 provenance): when `provenance` is passed and the session ingested a tool result
 *   carrying a low-severity signature, a write whose **added lines** carry one is not reverted but kept
 *   as a rollback candidate with its pre-write content. The owner decides at the start of their next
 *   1:1 run (`app/security/rollback-review-service.ts`) — reverting here would also undo legitimate
 *   updates that merely quote such a phrase.
 *
 * A managed name the project's user holds (an older project's own `STRUCTURE.md`, T-1424) is not watched at
 * all — that entry is the user's. Only held names are left out, and only when the record says so.
 *
 * This watch is about **contents**. A managed file a command removes or moves is not this watch's to restore: the
 * after-command skeleton check does that, also without reading the command (`skeleton-guard.ts`, T-1741). A file
 * gone after the command is therefore not checked here.
 *
 * Does not interpret commands (no inference of what changed or how) — only compares and checks the file
 * state after the write. Never stops a run (keeps the hook error-swallowing contract —
 * a revert is a file-state restore, not a block, so it is compatible with that invariant).
 */
import type { HookHandler } from "../../contracts/hooks/hook-types.js";
import { checkManagedFile, type ManagedFile } from "../../core/projects/write-guard.js";
import { managedWriteTargets } from "../../core/security/project-path-command.js";
import { renderStructureMd } from "../../core/projects/structure-doc.js";
import { holdsSkeletonName } from "../../core/projects/skeleton-names.js";
import { projectIdOfSessionKey } from "../../core/routing/session-key.js";
import { scanUntrustedContent } from "../../core/security/untrusted-content-scanner.js";
import type { InjectionScanConfig } from "../../contracts/security/content-scan.js";
import type { PathAccess } from "../../contracts/security/path-access.js";
import type { Ingestion } from "../../contracts/projects/rollback-candidate.js";
import { applyContaminatedWrite, judgeContaminatedWrite } from "../../core/security/provenance.js";
import type { PersonalLayerWriter } from "../../platform/projects/personal-layer-writer.js";
import type { RollbackCandidateStore } from "../../platform/projects/rollback-candidate-store.js";
import type { ProjectStore } from "../../platform/projects/store.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import { CommandOriginals } from "./command-originals.js";
import { createManagedFileRestore } from "./managed-file-restore.js";
import { errorMessage } from "../../contracts/errors.js";
import { projectBudgets } from "../../contracts/projects/manifest.js";

/** The name of a thrown error for a log — never its message, which can carry a path. */
const errorName = (error: unknown): string => (error instanceof Error ? error.name : "unknown");

/** What the low-severity branch needs. Absent = that branch is off and behavior is as before WS-3. */
export type WriteGuardProvenance = {
  /** Low-severity ingestions this session has seen (`app/security/provenance-tracker.ts`). */
  ingestionsFor: (sessionId: string) => readonly Ingestion[];
  candidates: Pick<RollbackCandidateStore, "list" | "save">;
  now?: () => number;
};

type ManagedTarget = { projectId: string; file: ManagedFile };

/**
 * Managed-file targets of a file-tool call — every managed file it declares as written, each once (T-787: not only
 * the first). Bash does not come here: its targets are the session project's four files (`copyBeforeCommand`).
 *
 * **Why file tools are watched too**: the `on_tool_call` copy of this hook is the recovery point. A bash call
 * gets one, and a file tool must too, or the same file's recoverability would depend on the tool. Apart from the
 * pre-exec block of `InjectionWritePolicy` (bypass defense), **backup** must not depend on the tool kind.
 *
 * File tools report their path as an argument, so they are identified exactly without guessing
 * from a command string. That report is **taken from what the caller computed**
 * (`ToolCallHookContext.paths`) — `declarePathsFor` is not called again here. It used to be, without
 * passing the base (`workingDir`), so relative paths resolved against the directory where the
 * gateway was started. The policy then looked at `<project>/memory.md` while this side looked at
 * `<gateway cwd>/memory.md`, so some paths failed to recognize a managed file. Not computing the
 * same report twice removes that divergence structurally (2026-09-20).
 *
 * **SKILL.md files are deliberately excluded here** (decided 2026-08-10). This is a decision, not a gap:
 *
 * - The backup and restore of this hook depend on `store.snapshotFile` and `restoreFile` below, which
 *   follow the `ProjectFileName` contract (files directly under the project root) and copy to the state
 *   folder's snapshots — files of the **personal layer** and managed files. Skills are not in the personal layer, so the layers would mix,
 *   and `"skills/<n>/SKILL.md"` would have to be asserted as a `ManagedFile`, which breaks the convention
 *   that `as` is used only at external boundaries.
 * - Defense already has two layers, so a third adds little: ① `InjectionWritePolicy` blocks writes to an
 *   active SKILL.md **before execution** ② even if a write slips past it and the file lands on disk,
 *   `SkillLoader`'s `evaluateSkillContent` excludes it at load time so it never enters the catalog —
 *   the self-amplification path is cut there.
 * - Skills have their own backup path: `SkillDraftStore.promote` moves the previous active version to
 *   `.trash`, and `/skills delete` also moves to `.trash` instead of deleting.
 */
function managedTargets(paths: readonly PathAccess[] | undefined): ManagedTarget[] {
  return managedWriteTargets(undefined, paths);
}

/** A bash call's targets come from the after-command comparison, not from a path report or the command string. */
const isBashCall = (toolName: string): boolean => toolName === "bash";

export function createWriteGuardRecorder(options: {
  store: ProjectStore;
  /** Restores of `memory.md`·`todo.md` go through the writer; the store refuses personal-layer files. */
  writer: Pick<PersonalLayerWriter, "replaceFile">;
  logger: StructuredLogger;
  /** When not passed, the post-hoc injection scan stays enabled (fail-secure). */
  injectionScan?: InjectionScanConfig;
  /**
   * Called when a STRUCTURE.md write is reverted for exceeding the cap.
   * The next context assembly tells the agent once.
   */
  onStructureReverted?: (projectId: string) => void;
  provenance?: WriteGuardProvenance;
  /**
   * The skeleton names each project's user holds (`SkeletonNames.held`) — an entry under such a name is the
   * user's, not a managed file, so the watch leaves exactly that name alone: no snapshot, no check, no
   * restore. `undefined` (the record cannot be used or written) and an absent option leave nothing out
   * (T-1432). An IO error is not one of these: `SkeletonNames` throws it, and that project's targets are not
   * watched — whether an entry is the user's is unknown, and restoring it could overwrite the user's file. A
   * call whose names could not be read was already refused before it ran (`ManagedNamesPolicy`, T-1718); what
   * reaches here is a read that failed after the policy's, logged per project
   * (`project.write_guard.held_unreadable`). The call's other targets are watched as usual.
   */
  heldNames?: (projectId: string) => readonly string[] | undefined;
  /**
   * The pre-command copies. The Gateway passes the instance the skeleton check takes again right before the
   * command; without one the watch keeps its own, taken in the hook only.
   */
  originals?: CommandOriginals;
}): HookHandler {
  const { store, writer, logger, injectionScan, onStructureReverted, provenance, heldNames } = options;
  const originals = options.originals ?? new CommandOriginals({ store, logger });
  /** The names `projectId`'s user holds; `null` when they could not be read (logged). */
  const readHeld = (projectId: string): readonly string[] | null => {
    if (!heldNames) return [];
    try {
      return heldNames(projectId) ?? [];
    } catch (error) {
      logger.warn("project.write_guard.held_unreadable", { projectId, error: errorName(error) });
      return null;
    }
  };
  /** A file-tool call's targets without the names their project's user holds. */
  const watchedTargets = (paths: readonly PathAccess[] | undefined): ManagedTarget[] => {
    const targets = managedTargets(paths);
    if (!heldNames) return targets;
    // `null`: the names could not be read — that project's targets are left out, the others stay watched.
    const heldByProject = new Map<string, readonly string[] | null>();
    const heldIn = (projectId: string): readonly string[] | null => {
      if (heldByProject.has(projectId)) return heldByProject.get(projectId) ?? null;
      const held = readHeld(projectId);
      heldByProject.set(projectId, held);
      return held;
    };
    return targets.filter((target) => {
      const held = heldIn(target.projectId);
      return held !== null && !holdsSkeletonName(held, target.file);
    });
  };
  const restore = createManagedFileRestore({ store, writer });
  const restoreFile = (projectId: string, file: ManagedFile, content: string): void =>
    restore(projectId, file, content, "write-guard-restore");

  /** Keeps a low-severity write from an ingesting conversation as a rollback candidate. Never throws. */
  const recordCandidate = (
    projectId: string,
    file: ManagedFile,
    sessionId: string,
    before: string,
    after: string,
  ): void => {
    if (!provenance) return;
    const ingestions = provenance.ingestionsFor(sessionId);
    const judgement = judgeContaminatedWrite({ ingestions, before, after });
    if (!judgement) return;
    try {
      const next = applyContaminatedWrite(provenance.candidates.list(projectId), {
        file,
        before,
        after,
        judgement,
        ingestions,
        at: (provenance.now ?? Date.now)(),
      });
      if (!provenance.candidates.save(projectId, next)) {
        logger.warn("security.provenance.candidate_failed", { projectId, file, reason: "project_missing" });
        return;
      }
      logger.warn("security.provenance.candidate", {
        projectId,
        file,
        signatureIds: judgement.addedSignatureIds,
        sourceTools: [...new Set(ingestions.map((i) => i.toolName))],
      });
    } catch (error) {
      logger.error("security.provenance.candidate_failed", {
        projectId,
        file,
        reason: errorMessage(error),
      });
    }
  };
  // Original captured before a write — restore point on injection (key: runId:projectId:file).
  const preWriteContents = new Map<string, string>();
  const captureKey = (runId: string, projectId: string, file: string): string =>
    `${runId}:${projectId}:${file}`;

  /** Pre-execution snapshot of one target — backs up the original before execution to secure a recovery point. */
  const backUpBeforeWrite = (runId: string, target: ManagedTarget): void => {
    const snapshot = store.snapshotFile(target.projectId, target.file, `pre-write-${Date.now()}`);
    const original = store.readProjectFile(target.projectId, target.file);
    if (original !== undefined) {
      preWriteContents.set(captureKey(runId, target.projectId, target.file), original);
    }
    logger.info("project.write_guard.snapshot", {
      projectId: target.projectId,
      file: target.file,
      snapshot: snapshot ?? null,
    });
  };

  /**
   * Takes a bash command's pre-command copies (`CommandOriginals`). A file with no entry (its read failed) is not
   * checked afterwards — with no known original it would be taken for a new file and emptied. The set taken last is
   * the set checked afterwards; the check does not read held names again.
   */
  const copyBeforeCommand = (runId: string, sessionKey: string): void => {
    originals.clear(runId);
    const projectId = projectIdOfSessionKey(sessionKey);
    const held = readHeld(projectId);
    // Unknown held names: whether an entry is the user's is unknown, so this command's files are not watched.
    if (held === null) return;
    originals.capture(runId, projectId, held);
  };

  /** Checks each copied file whose content the command changed; saves its pre-command copy as the snapshot first. */
  const checkAfterCommand = (runId: string, sessionId: string): void => {
    const copy = originals.get(runId);
    originals.clear(runId);
    if (!copy) return;
    const { projectId, files } = copy;
    for (const [file, before] of files) {
      let after: string | undefined;
      try {
        after = store.readProjectFile(projectId, file);
      } catch (error) {
        logger.warn("project.write_guard.copy_failed", { projectId, file, error: errorName(error) });
        continue;
      }
      // Unchanged, or gone (a removal is the skeleton check's to put back).
      if (after === undefined || after === before) continue;
      let snapshot: string | null = null;
      if (before !== null) {
        try {
          snapshot = store.snapshotContent(projectId, file, `pre-write-${Date.now()}`, before);
        } catch (error) {
          logger.warn("project.write_guard.snapshot_failed", { projectId, file, error: errorName(error) });
        }
      }
      logger.info("project.write_guard.snapshot", { projectId, file, snapshot });
      checkAfterWrite(sessionId, { projectId, file }, before ?? undefined);
    }
  };

  /**
   * Checks one target after the write against `original`, its content before the call (`undefined`: it did not
   * exist). A `return` here ends the check of this file only — the other targets of the same call are checked on
   * their own, so a restore of one never skips another.
   */
  const checkAfterWrite = (sessionId: string, target: ManagedTarget, original: string | undefined): void => {
    let manifest: ReturnType<ProjectStore["loadManifest"]>;
    try {
      manifest = store.loadManifest(target.projectId);
    } catch (error) {
      // An IO error reading `project.json` ends this file's check only; the call's other targets are checked.
      logger.warn("project.write_guard.manifest_unreadable", {
        projectId: target.projectId,
        file: target.file,
        error: errorName(error),
      });
      return;
    }
    if (!manifest.ok) return;
    const content = store.readProjectFile(target.projectId, target.file);
    if (content === undefined) return;

    // Post-hoc injection scan — on high, restores the captured original (the run continues).
    // If the file did not exist before the write (no capture), it is neutralized to empty content —
    // it does not fall through and leave the contamination (minimal action when no delete API exists).
    if (injectionScan?.enabled !== false) {
      const scan = scanUntrustedContent(content);
      if (scan.detected && scan.severity === "high") {
        restoreFile(target.projectId, target.file, original ?? "");
        logger.warn("security.injection.restored", {
          projectId: target.projectId,
          file: target.file,
          restoredFrom: original !== undefined ? "pre-write-capture" : "neutralized-empty",
          signatureIds: scan.findings.map((f) => f.signatureId),
        });
        return;
      }
    }

    const findings = checkManagedFile(content, target.file, projectBudgets(manifest.value));
    if (findings.some((f) => f.kind === "structure_over_cap")) {
      // Hard cap — reverts to the pre-write content; a newly created file reverts to an empty table.
      restoreFile(target.projectId, target.file, original ?? renderStructureMd());
      onStructureReverted?.(target.projectId);
      logger.warn("project.write_guard.reverted", {
        projectId: target.projectId,
        file: target.file,
        reason: "structure_over_cap",
      });
      return;
    }
    if (injectionScan?.enabled !== false) {
      recordCandidate(target.projectId, target.file, sessionId, original ?? "", content);
    }
    for (const f of findings) {
      if (f.kind === "project_md_damaged" || f.kind === "structure_damaged") {
        logger.warn("project.write_guard.damaged", {
          projectId: target.projectId,
          file: target.file,
          detail: f.detail,
          hint: "can be restored from the pre-write snapshot under snapshots/ in the state folder",
        });
      } else if (f.kind === "budget_exceeded") {
        logger.info("project.write_guard.warned", {
          projectId: target.projectId,
          file: target.file,
          detail: f.detail,
        });
      }
    }
  };

  return async (ctx) => {
    if (ctx.point === "after_run") {
      // Run ended — clears captures that were never consumed (prevents leaks).
      const prefix = `${ctx.payload.runId}:`;
      for (const key of preWriteContents.keys()) {
        if (key.startsWith(prefix)) preWriteContents.delete(key);
      }
      originals.clear(ctx.payload.runId);
      return;
    }

    if (ctx.point === "on_tool_call") {
      if (isBashCall(ctx.payload.toolName)) {
        copyBeforeCommand(ctx.payload.runId, ctx.payload.sessionKey);
        return;
      }
      for (const target of watchedTargets(ctx.payload.paths)) {
        backUpBeforeWrite(ctx.payload.runId, target);
      }
      return;
    }

    if (ctx.point === "on_tool_result") {
      if (isBashCall(ctx.payload.toolName)) {
        checkAfterCommand(ctx.payload.runId, ctx.payload.sessionId);
        return;
      }
      for (const target of watchedTargets(ctx.payload.paths)) {
        const capture = captureKey(ctx.payload.runId, target.projectId, target.file);
        const original = preWriteContents.get(capture);
        preWriteContents.delete(capture);
        checkAfterWrite(ctx.payload.sessionId, target, original);
      }
      return;
    }
  };
}

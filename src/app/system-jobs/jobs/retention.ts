/**
 * app/system-jobs/jobs/retention.ts
 *
 * The state folder retention as a system job: once a day at 04:30 (after the weekly upkeep at 04:00, so
 * a fresh distillation snapshot is already there), plain code with no model. One global run walks the
 * state root and every project's state folder and applies `RETENTION_RULES`
 * (`core/system-jobs/retention.ts` — what goes and why).
 *
 * It removes those files, point folders and day folders (browser steps, turn pictures, received files) and drops those history lines, logging per rule and scope what went
 * (`system_jobs.retention.removed`, paths relative to the state folder). The first release ran a
 * remove-nothing report mode against real data first (TC-SJOB-09); that check is done, so the mode is gone.
 *
 * Every path passes `isRetentionTarget` before it is listed; one that fails is left alone with a warning.
 * A scope that cannot be read is skipped with a warning and does not stop the others.
 *
 * The job runs while sessions run. A live session's restore point is what its after-command check puts back, so the
 * order is: list a project's points, ask which sessions are live, remove — with no `await` in between, so no
 * session can start on a listed point meanwhile. When the live sessions cannot be read, none of that project's
 * points is removed: an unknown session is not an ended one.
 */
import path from "node:path";
import type { SystemJob } from "../../../contracts/system-jobs/job.js";
import { quarantinedFiles, type DataLayout, type ProjectStateLayout } from "../../../core/config/data-layout.js";
import {
  isRetentionTarget,
  planDateFolderRemovals,
  planQuarantineRemovals,
  planSkeletonPointRemovals,
  planSnapshotRemovals,
  RETENTION_RULES,
  retentionCutoffMs,
  type RetentionFileEntry,
  type RetentionRule,
  type RetentionTarget,
} from "../../../core/system-jobs/retention.js";
import { isSkeletonPointFolderName, skeletonPointFolderName } from "../../../platform/projects/skeleton-restore-point.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { errorMessage } from "../../../contracts/errors.js";

export const RETENTION_JOB_ID = "state-retention";

/** Every day at 04:30, local time. */
export const RETENTION_CRON = "30 4 * * *";

/** Listing a few folders and removing some files; generous so a slow disk is not a failure. */
export const RETENTION_JOB_TIMEOUT_MS = 120_000;

export interface RetentionFilesPort {
  listFiles(dir: string, root: string): RetentionFileEntry[];
  listFolders(dir: string, root: string): string[];
  removeFile(filePath: string): void;
  removeFolder(folderPath: string): void;
}

export interface RetentionHistoryPort {
  prune(projectId: string | undefined, beforeMs: number): number;
}

/** Everything the job needs. */
export type RetentionJobDeps = {
  readonly layout: DataLayout;
  readonly files: RetentionFilesPort;
  readonly history: RetentionHistoryPort;
  /** The projects whose state folders are walked. A folder not in this list is not touched. */
  readonly listProjects: () => string[];
  /**
   * The keys of the sessions that are live now. Required: without it nothing tells an ended session's restore
   * point from a live one. A throw means unknown.
   */
  readonly liveSessionKeys: () => readonly string[];
  readonly rules?: readonly RetentionRule[];
  readonly now?: () => number;
  readonly logger?: StructuredLogger;
};

/** The rules that remove whole day folders, and the folder each looks in. */
const DAY_FOLDERS = {
  "browser-steps": (state) => state.browserStepsDir,
  "turn-pictures": (state) => state.turnPicturesDir,
  "received-files": (state) => state.receivedFilesDir,
} as const satisfies Partial<Record<RetentionTarget, (state: ProjectStateLayout) => string>>;

function isDayFolderTarget(target: RetentionTarget): target is keyof typeof DAY_FOLDERS {
  return target in DAY_FOLDERS;
}

export function createRetentionJob(deps: RetentionJobDeps): SystemJob<void> {
  const { layout, files, history, logger } = deps;
  const rules = deps.rules ?? RETENTION_RULES;
  const now = deps.now ?? Date.now;

  /** What one rule removes in one scope (files, or point folders), as absolute paths. History is not listed here. */
  function plannedTargets(rule: RetentionRule, projectId: string | undefined, nowMs: number): string[] {
    if (rule.target === "snapshots") {
      if (projectId === undefined) return [];
      const dir = layout.projectState(projectId).snapshotsDir;
      const plan = planSnapshotRemovals(files.listFiles(dir, layout.stateDir), rule, nowMs);
      if (plan.unknown > 0) logger?.info("system_jobs.retention.unknown_snapshots", { projectId, count: plan.unknown });
      return plan.remove.map((name) => path.join(dir, name));
    }
    if (rule.target === "quarantine") {
      const state = projectId === undefined ? undefined : layout.projectState(projectId);
      const dir = state?.dir ?? layout.stateDir;
      // Only copies of rebuildable state age out; the layout marks which files hold the user's data
      // (schedules, undelivered notifications, pre-write originals — T-1235, T-1229).
      const baseNames = quarantinedFiles(layout, projectId)
        .filter((entry) => !entry.holdsUserData)
        .map((entry) => path.basename(entry.file));
      const names = files.listFiles(dir, layout.stateDir).map((entry) => entry.name);
      return planQuarantineRemovals(names, baseNames, rule, nowMs).map((name) => path.join(dir, name));
    }
    if (rule.target === "skeleton-points") {
      if (projectId === undefined) return [];
      const dir = layout.projectState(projectId).skeletonRestoreDir;
      const names = files.listFolders(dir, layout.stateDir);
      if (names.length === 0) return [];
      const live = new Set(deps.liveSessionKeys().map((key) => skeletonPointFolderName(key)));
      return planSkeletonPointRemovals(names, isSkeletonPointFolderName, live).map((name) => path.join(dir, name));
    }
    if (rule.target !== "run-history") {
      if (projectId === undefined) return [];
      const dir = DAY_FOLDERS[rule.target](layout.projectState(projectId));
      return planDateFolderRemovals(files.listFolders(dir, layout.stateDir), rule, nowMs).map((name) => path.join(dir, name));
    }
    return [];
  }

  /** Whether a rule removes whole folders (restore points, day folders) rather than files. */
  const removesFolders = (rule: RetentionRule): boolean =>
    rule.target === "skeleton-points" || isDayFolderTarget(rule.target);

  /** Removes one file or folder; a failure is logged and the file is not counted, the rest go on. */
  function removeOne(rule: RetentionRule, projectId: string | undefined, target: string): boolean {
    try {
      if (removesFolders(rule)) files.removeFolder(target);
      else files.removeFile(target);
      return true;
    } catch (error) {
      logger?.warn("system_jobs.retention.remove_failed", {
        rule: rule.id,
        projectId,
        file: path.relative(layout.stateDir, target),
        error: errorMessage(error),
      });
      return false;
    }
  }

  return {
    id: RETENTION_JOB_ID,
    scope: "global",
    schedule: { kind: "cron", expr: RETENTION_CRON },
    needs: "none",
    timeoutMs: RETENTION_JOB_TIMEOUT_MS,
    async run(_ctx, signal) {
      const nowMs = now();
      let projects: string[] = [];
      try {
        projects = deps.listProjects();
      } catch (error) {
        logger?.warn("system_jobs.retention.projects_unreadable", { error: errorMessage(error) });
      }
      let fileCount = 0;
      let pointCount = 0;
      const dayCounts = { "browser-steps": 0, "turn-pictures": 0, "received-files": 0 };
      let lineCount = 0;
      let errors = 0;
      for (const projectId of [undefined, ...projects]) {
        if (signal.aborted) return { outcome: "failed", reason: "aborted" };
        for (const rule of rules) {
          try {
            if (rule.target === "run-history") {
              const lines = history.prune(projectId, retentionCutoffMs(nowMs, rule.maxAgeDays));
              if (lines > 0) logger?.info("system_jobs.retention.removed", { rule: rule.id, projectId, lines });
              lineCount += lines;
              continue;
            }
            const targets: string[] = [];
            for (const target of plannedTargets(rule, projectId, nowMs)) {
              if (isRetentionTarget(layout, target)) targets.push(target);
              else logger?.warn("system_jobs.retention.outside_state", { rule: rule.id, projectId });
            }
            if (targets.length === 0) continue;
            const done = targets.filter((target) => removeOne(rule, projectId, target));
            logger?.info("system_jobs.retention.removed", {
              rule: rule.id,
              projectId,
              count: done.length,
              files: done.map((target) => path.relative(layout.stateDir, target)),
            });
            if (rule.target === "skeleton-points") pointCount += done.length;
            else if (isDayFolderTarget(rule.target)) dayCounts[rule.target] += done.length;
            else fileCount += done.length;
          } catch (error) {
            errors += 1;
            logger?.warn("system_jobs.retention.scope_failed", { rule: rule.id, projectId, error: errorMessage(error) });
          }
        }
      }
      const points = pointCount === 0 ? "" : ` · ${pointCount} restore points`;
      const days = (count: number, what: string): string => (count === 0 ? "" : ` · ${count} ${what} days`);
      const stepDays = days(dayCounts["browser-steps"], "browser step");
      const pictureDays = days(dayCounts["turn-pictures"], "picture");
      const fileDays = days(dayCounts["received-files"], "received file");
      const dayCount = dayCounts["browser-steps"] + dayCounts["turn-pictures"] + dayCounts["received-files"];
      const summary = `delete: ${fileCount} files · ${lineCount} history lines${points}${stepDays}${pictureDays}${fileDays}`;
      const reason = errors > 0 ? `${errors} scope(s) skipped` : undefined;
      return {
        outcome: fileCount + lineCount + pointCount + dayCount === 0 ? "nothing" : "done",
        summary,
        ...(reason === undefined ? {} : { reason }),
      };
    },
  };
}

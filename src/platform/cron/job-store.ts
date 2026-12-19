/**
 * platform/cron/job-store.ts
 *
 * Persistent storage for cron jobs added at runtime — **one file per project**
 * (`state/projects/<id>/cron.json`).
 * The owning project is set by where the job was scheduled (origin session key,
 * otherwise the run session key). The scheduler treats all jobs as one list, so
 * `load` merges them and `save` splits them. The location rules live in
 * `core/config/data-layout.ts`.
 *
 * The job list in `CronScheduler` was entirely in-memory: schedules mirrored
 * from claudecode's native `CronCreate` were all lost on process restart.
 * The problem mirroring meant to solve ("schedules that lived only in
 * subprocess memory vanish") recurs unchanged one level up.
 *
 * Error contract: a missing file is normal (empty list). **A file is read job
 * by job**: the jobs that fit are returned, and the ones that do not (a value
 * a newer build added, fields only a newer build knows — T-1635 — or a hand edit) **stay in `cron.json`** as they are on
 * disk (T-1627, replacing T-1235's copy aside): they are not run, every `save`
 * writes them back after this build's jobs, and they are reported in
 * `rejected` — the scheduler tells the owner at every start while they stay.
 * **A file that is not JSON or whose outer shape is wrong**
 * (version, `jobs` not a list) is renamed to `cron.json.corrupt-<time>` and
 * that project alone reads as empty; the other projects are returned intact
 * (a later `save` writing to that path still leaves the original behind). **A file that cannot be read**
 * is left where it is and also reads as empty. Both whole-file cases are reported in `rejected` like the
 * job-level one (T-1298), so the owner is told instead of the project's schedules silently stopping.
 * **A file a newer build wrote** (a higher version or an unknown top-level field — `contracts/persisted-format.ts`,
 * T-1542) is neither moved nor copied: its jobs that fit are returned when it has a known view, and `save` refuses
 * that project's file like an unreadable one. A job with fields only a newer build knows does not make the file
 * newer (T-1635): it is a rejected job like any other, so the project's other jobs are still saved. A newer file's
 * jobs that do not fit are left in it too — nothing will rewrite it. It is not reported in `rejected`: the
 * Gateway's start scan tells the owner about it.
 * The `.corrupt-` copy is not removed by retention — it holds the user's
 * schedules. If the state folder itself cannot be read, `{ ok:false, reason }`
 * is returned. **No path throws.** A failure to restore cron jobs must not
 * block runtime startup (the "never crash" principle set by Always-On WS-2).
 *
 * `save` reads each project's file again first (`platform/fs/json-file.ts` write policy): a file that
 * cannot be read is **not** written over — its jobs were never loaded, so writing would erase them
 * (`cron.store.write_refused`); a file broken since it was loaded is moved aside before the write.
 * The other projects are still written; once the loop is done `save` **throws** a `CronSaveRefusedError`
 * naming the refused projects, so the caller can tell the owner the schedule was not saved (T-1297) instead of
 * reporting success. The list is what lets the caller answer per project (T-1308): a refusal elsewhere does not
 * mean the job it is handling went unsaved. Any other throw from `save` is a failed write, not a refusal.
 */
import fs from "node:fs";
import {
  PERSISTED_CRON_VERSION,
  persistedCronJobsFormat,
  type PersistedCronJob,
} from "../../contracts/cron/persisted.js";
import type { CronDeliveryTarget } from "../../contracts/cron/delivery.js";
import { dataLayout, type DataLayout } from "../../core/config/data-layout.js";
import { resolveJobProjectId } from "../../core/cron/job-origin.js";
import { writeFileAtomic } from "../fs/atomic.js";
import { prepareJsonWrite, quarantineFile, readJsonFile } from "../fs/json-file.js";
import { listSubdirectories } from "../fs/list-dirs.js";
import type { StructuredLogger } from "../observability/structured-logger.js";

/**
 * One project's saved schedules that could not be loaded and need the owner told (T-1235, T-1298). Every kind
 * travels the same road — `load().rejected` to the scheduler's one notice path.
 *  - `entries`: some jobs did not fit; they stay in the file and do not run (`count`, and `origin` when a rejected
 *    job's own is valid).
 *  - `file-corrupt`: the whole file was not JSON or had the wrong outer shape; `keptPath` is where it was moved
 *    (the original path when the move failed). No `origin`: nothing in a broken file is trusted.
 *  - `file-unreadable`: the file could not be read at all and is left in place; `keptPath` is that file.
 */
export type CronRejectedJobs =
  | {
      kind: "entries";
      projectId: string;
      count: number;
      /** Where the rejected jobs' text is: the project's `cron.json` itself. */
      keptPath: string;
      /** The conversation of the first rejected job whose own `origin` is valid — where the notice belongs. */
      origin?: CronDeliveryTarget;
    }
  | { kind: "file-corrupt" | "file-unreadable"; projectId: string; keptPath: string };

export type CronJobStoreLoadResult =
  /** `rejected` is present only when some project had jobs that could not be read. */
  | { ok: true; jobs: PersistedCronJob[]; rejected?: CronRejectedJobs[] }
  | { ok: false; reason: string };

/**
 * `save` wrote every project except these, whose files could not be read and so were not written over (T-1297).
 * A typed error rather than a message to parse, so the scheduler can tell whether the job it is answering for
 * belongs to a refused project (T-1308).
 */
export class CronSaveRefusedError extends Error {
  readonly refusedProjects: readonly string[];

  constructor(refusedProjects: readonly string[]) {
    super(`cron.json write refused for project(s): ${refusedProjects.join(", ")}`);
    this.name = "CronSaveRefusedError";
    this.refusedProjects = refusedProjects;
  }
}

export interface CronJobStore {
  load(): CronJobStoreLoadResult;
  /**
   * Throws `CronSaveRefusedError` when some projects' files were refused (the others are still written), and
   * any other error when a write itself failed.
   */
  save(jobs: PersistedCronJob[]): void;
}

export class FileCronJobStore implements CronJobStore {
  private readonly layout: DataLayout;
  private readonly logger: StructuredLogger | undefined;
  private readonly now: () => number;

  constructor(options: { dataDir: string; logger?: StructuredLogger; now?: () => number }) {
    this.layout = dataLayout(options.dataDir);
    this.logger = options.logger;
    this.now = options.now ?? Date.now;
  }

  load(): CronJobStoreLoadResult {
    let projectIds: string[];
    try {
      projectIds = listSubdirectories(this.layout.projectStatesDir);
    } catch (error) {
      return { ok: false, reason: `read failed: ${String(error)}` };
    }
    const jobs: PersistedCronJob[] = [];
    const rejected: CronRejectedJobs[] = [];
    for (const projectId of projectIds) {
      const project = this.loadProject(projectId);
      jobs.push(...project.jobs);
      if (project.rejected) rejected.push(project.rejected);
    }
    return rejected.length > 0 ? { ok: true, jobs, rejected } : { ok: true, jobs };
  }

  save(jobs: PersistedCronJob[]): void {
    const byProject = new Map<string, PersistedCronJob[]>();
    for (const job of jobs) {
      // A job is saved in the project it runs in — where it was scheduled from (the scheduler's own rule).
      const projectId = resolveJobProjectId(job);
      byProject.set(projectId, [...(byProject.get(projectId) ?? []), job]);
    }
    // A project left with zero jobs gets an empty list written, not a deletion. Deleting would not
    // revive old jobs on load; absent and empty need not differ. No file is made for a project with none.
    for (const projectId of listSubdirectories(this.layout.projectStatesDir)) {
      if (!byProject.has(projectId) && fs.existsSync(this.fileOf(projectId))) byProject.set(projectId, []);
    }
    const refusedProjects: string[] = [];
    for (const [projectId, projectJobs] of byProject) {
      const filePath = this.fileOf(projectId);
      const gate = prepareJsonWrite(filePath, persistedCronJobsFormat, this.now());
      if (gate.kind === "refuse") {
        this.logger?.warn("cron.store.write_refused", { projectId, reason: gate.reason });
        refusedProjects.push(projectId);
        continue;
      }
      if (gate.backupPath !== undefined) {
        this.logger?.warn("cron.store.corrupt", { projectId, reason: gate.corruptReason, backupPath: gate.backupPath });
      }
      // The jobs this build cannot read stay in the file: taken from the file as read just now, not from the
      // load, so a hand edit made since is what is kept (T-1627).
      const kept = gate.current?.rejected.map((r) => r.raw) ?? [];
      const file = { version: PERSISTED_CRON_VERSION, jobs: [...projectJobs, ...kept] };
      writeFileAtomic(filePath, `${JSON.stringify(file, null, 2)}\n`);
    }
    if (refusedProjects.length > 0) {
      throw new CronSaveRefusedError(refusedProjects);
    }
  }

  private fileOf(projectId: string): string {
    return this.layout.projectState(projectId).cronFile;
  }

  private loadProject(projectId: string): { jobs: PersistedCronJob[]; rejected?: CronRejectedJobs } {
    const filePath = this.fileOf(projectId);
    const read = readJsonFile(filePath, persistedCronJobsFormat);
    if (read.kind === "absent") return { jobs: [] };
    if (read.kind === "newer") {
      const jobs = read.known?.jobs ?? [];
      this.logger?.warn("cron.store.newer_format", {
        projectId,
        kind: read.newer.kind,
        kept: jobs.length,
        ...(read.known !== undefined ? { broken: read.known.rejected.length } : {}),
      });
      return { jobs };
    }
    if (read.kind === "unreadable") {
      this.logger?.warn("cron.store.unreadable", { projectId, reason: read.reason });
      // The file cannot be moved, so it stays and the owner is told again at every start.
      return { jobs: [], rejected: { kind: "file-unreadable", projectId, keptPath: filePath } };
    }
    if (read.kind === "corrupt") {
      return { jobs: [], rejected: this.quarantine(projectId, filePath, read.reason) };
    }
    const parsed = read.value;
    if (parsed.rejected.length === 0) return { jobs: parsed.jobs };

    // Some jobs do not fit: they stay in the file (`save` writes them back) and do not run here.
    this.logger?.warn("cron.store.entries_rejected", {
      projectId,
      kept: parsed.jobs.length,
      rejected: parsed.rejected.map((r) => ({ index: r.index, reason: r.reason })),
    });
    const origin = parsed.rejected.find((r) => r.origin !== undefined)?.origin;
    return {
      jobs: parsed.jobs,
      rejected: {
        kind: "entries",
        projectId,
        count: parsed.rejected.length,
        keptPath: filePath,
        ...(origin ? { origin } : {}),
      },
    };
  }

  /**
   * Moves a broken file aside to preserve it. Startup continues even if the move fails; the reason is
   * logged and the owner is told where the file is (T-1298).
   */
  private quarantine(projectId: string, filePath: string, reason: string): CronRejectedJobs {
    const moved = quarantineFile(filePath, this.now());
    this.logger?.warn("cron.store.corrupt", {
      projectId,
      reason,
      ...(moved.backupPath !== undefined ? { backupPath: moved.backupPath } : { backupError: moved.error }),
    });
    return { kind: "file-corrupt", projectId, keptPath: moved.backupPath ?? filePath };
  }
}

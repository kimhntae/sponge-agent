/**
 * platform/projects/rollback-candidate-store.ts
 *
 * File IO for a project's pending rollback candidates (`contracts/projects/rollback-candidate.ts`).
 * The file lives in the state folder outside the project folder, so the agent can neither read the
 * kept pre-write content nor delete a candidate to hide its trace.
 *
 * - A damaged or mismatching file is logged and read as empty, so a broken file does not fail every run
 *   of that project. It is **not** written over: the next write moves it aside to `<file>.corrupt-<ms>`
 *   first (it holds pre-write originals), and a file that cannot be read at all is not written
 *   (`platform/fs/json-file.ts` write policy).
 * - A file a newer build wrote (T-1542) is read as its known view (otherwise as empty) and never written,
 *   moved or told as damage — the Gateway's start scan tells the owner about it.
 * - Writes replace the file atomically; calls are synchronous, so two writes in one process cannot
 *   interleave and leave a torn file.
 * - Nothing is written when the project folder is missing, so a deleted project is not revived.
 * - The owner hears about a damaged file through `onProblem` (T-1318): once when a broken file is moved
 *   aside (at the write, never at a read), and each time an unreadable one is met (the receiver tells the
 *   owner once per gateway start).
 */
import fs from "node:fs";
import {
  ROLLBACK_CANDIDATES_VERSION,
  rollbackCandidateFileFormat,
  type RollbackCandidate,
} from "../../contracts/projects/rollback-candidate.js";
import { writeFileAtomic } from "../fs/atomic.js";
import { prepareJsonWrite, readJsonFile } from "../fs/json-file.js";
import type { StructuredLogger } from "../observability/structured-logger.js";
import type { UserStoreProblemListener } from "../../contracts/projects/user-store-problem.js";

export type RollbackCandidateStoreOptions = {
  /** projectId → project folder (home); only decides whether the project exists. */
  projectDir: (projectId: string) => string;
  /** projectId → candidate file (`ProjectStore.rollbackCandidatesFile`). */
  candidatesFile: (projectId: string) => string;
  logger: StructuredLogger;
  /** Clock for the names of quarantined copies. Defaults to the system clock. */
  now?: () => number;
  /** Told about a moved-aside or unreadable file (T-1318). */
  onProblem?: UserStoreProblemListener;
};

export class RollbackCandidateStore {
  constructor(private readonly options: RollbackCandidateStoreOptions) {}

  list(projectId: string): RollbackCandidate[] {
    const read = readJsonFile(this.options.candidatesFile(projectId), rollbackCandidateFileFormat);
    if (read.kind === "ok") return read.value.items;
    if (read.kind === "newer") {
      this.options.logger.warn("rollback_candidates.newer_format", { projectId });
      return read.known?.items ?? [];
    }
    if (read.kind !== "absent") {
      this.options.logger.warn("rollback_candidates.corrupt", { projectId, kind: read.kind, reason: read.reason });
      if (read.kind === "unreadable") this.report(projectId, "unreadable", this.options.candidatesFile(projectId));
    }
    return [];
  }

  /**
   * Replaces the project's candidates. Returns false when the project folder is missing, or when the
   * current file cannot be read (or a broken one cannot be moved aside) — it is then left as it is.
   */
  save(projectId: string, items: readonly RollbackCandidate[]): boolean {
    if (!fs.existsSync(this.options.projectDir(projectId))) return false;
    const file = this.options.candidatesFile(projectId);
    const gate = prepareJsonWrite(file, rollbackCandidateFileFormat, (this.options.now ?? Date.now)());
    if (gate.kind === "refuse") {
      this.options.logger.warn("rollback_candidates.write_refused", { projectId, reason: gate.reason });
      if (gate.cause === "unreadable") this.report(projectId, "unreadable", file);
      return false;
    }
    if (gate.backupPath !== undefined) {
      this.options.logger.warn("rollback_candidates.quarantined", { projectId, reason: gate.corruptReason, backupPath: gate.backupPath });
      this.report(projectId, "corrupt", gate.backupPath);
    }
    if (items.length === 0) {
      fs.rmSync(file, { force: true });
      return true;
    }
    writeFileAtomic(file, JSON.stringify({ version: ROLLBACK_CANDIDATES_VERSION, items }));
    return true;
  }

  private report(projectId: string, kind: "corrupt" | "unreadable", file: string): void {
    this.options.onProblem?.({ store: "rollbackCandidates", kind, projectId, path: file });
  }

  /** Drops the candidate for one file. */
  remove(projectId: string, file: string): void {
    const items = this.list(projectId);
    const rest = items.filter((c) => c.file !== file);
    if (rest.length !== items.length) this.save(projectId, rest);
  }
}

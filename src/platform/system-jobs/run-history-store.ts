/**
 * platform/system-jobs/run-history-store.ts
 *
 * The system job run history — one JSON line per run, appended to `state/projects/<p>/system-jobs-runs.jsonl`
 * (global jobs: `state/system-jobs-runs.jsonl`). It answers "how many runs, where, and how many tokens"
 * after a restart, which the in-memory usage aggregate cannot. Line shape: `contracts/system-jobs/job.ts`.
 *
 * Error contract: nothing here throws. A failed append is logged (the run itself already happened). When
 * reading, a line that does not parse or match the schema is skipped and counted in one warning — one
 * torn line from a crash mid-append must not hide the rest. A line a newer build wrote (a higher `v`, T-1737) is
 * skipped too and counted in a warning of its own, and so is a line of a lower `v` that could not be moved forward
 * (T-1755). Old lines are dropped only by the retention job (`prune`), which keeps any line it cannot read — a newer
 * build's line included. It dates a line by its moved-forward value but writes back the text it read.
 */
import fs from "node:fs";
import path from "node:path";
import {
  parseSystemJobRunLine,
  SYSTEM_JOB_RUN_LINE_VERSION,
  type SystemJobRunLine,
} from "../../contracts/system-jobs/job.js";
import { dataLayout, type DataLayout } from "../../core/config/data-layout.js";
import { writeFileAtomic } from "../fs/atomic.js";
import { isNotFound } from "../fs/errors.js";
import { jsonLineFormat, parseJsonLine, parseJsonLines, type JsonLineFormat } from "../fs/json-lines.js";
import type { StructuredLogger } from "../observability/structured-logger.js";

export const RUN_LINES: JsonLineFormat<SystemJobRunLine> = jsonLineFormat({
  version: SYSTEM_JOB_RUN_LINE_VERSION,
  steps: {},
  parse: parseSystemJobRunLine,
});

export type SystemJobRunHistoryStoreOptions = {
  dataDir: string;
  logger?: StructuredLogger;
  /** How lines are read back. Omitted: `RUN_LINES`; a test passes a format of a higher version. */
  lineFormat?: JsonLineFormat<SystemJobRunLine>;
};

export class SystemJobRunHistoryStore {
  private readonly layout: DataLayout;
  private readonly lineFormat: JsonLineFormat<SystemJobRunLine>;

  constructor(private readonly options: SystemJobRunHistoryStoreOptions) {
    this.layout = dataLayout(options.dataDir);
    this.lineFormat = options.lineFormat ?? RUN_LINES;
  }

  append(projectId: string | undefined, line: SystemJobRunLine): void {
    const filePath = this.fileOf(projectId);
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.appendFileSync(filePath, `${JSON.stringify(line)}\n`, "utf-8");
    } catch (error) {
      this.options.logger?.warn("system_jobs.history.append_failed", { projectId, job: line.job, reason: String(error) });
    }
  }

  /**
   * The runs of one scope, oldest first. With `sinceMs`, only runs that **started at or after** it.
   */
  read(projectId: string | undefined, options: { sinceMs?: number } = {}): SystemJobRunLine[] {
    const filePath = this.fileOf(projectId);
    let text: string;
    try {
      text = fs.readFileSync(filePath, "utf-8");
    } catch (error) {
      if (!isNotFound(error)) {
        this.options.logger?.warn("system_jobs.history.unreadable", { projectId, reason: String(error) });
      }
      return [];
    }
    const { values, skipped, newer, older } = parseJsonLines(text, this.lineFormat);
    if (skipped > 0) this.options.logger?.warn("system_jobs.history.bad_lines", { projectId, skipped });
    if (newer > 0) this.options.logger?.warn("system_jobs.history.newer_lines", { projectId, count: newer });
    if (older > 0) this.options.logger?.warn("system_jobs.history.older_lines", { projectId, count: older });
    const { sinceMs } = options;
    return sinceMs === undefined ? values : values.filter((line) => !(Date.parse(line.startedAt) < sinceMs));
  }

  /**
   * Drops the lines of one scope that **started before** `beforeMs` (the retention rule) and returns how
   * many. A line that does not parse or match the schema is kept: what
   * cannot be dated is not removed. The file is rewritten atomically, and not at all when nothing goes.
   *
   * Read, check and rename are all synchronous, so an append from this process (also synchronous) cannot
   * land in between. If the file's size changed since it was read — another process appended — this
   * round is skipped (0) rather than drop the new line.
   */
  prune(projectId: string | undefined, beforeMs: number): number {
    const filePath = this.fileOf(projectId);
    let text: string;
    try {
      text = fs.readFileSync(filePath, "utf-8");
    } catch (error) {
      if (!isNotFound(error)) {
        this.options.logger?.warn("system_jobs.history.unreadable", { projectId, reason: String(error) });
      }
      return 0;
    }
    const kept: string[] = [];
    let removed = 0;
    for (const raw of text.split("\n")) {
      if (raw.trim() === "") continue;
      const line = parseJsonLine(raw, this.lineFormat);
      const startedMs = line.kind === "ok" ? Date.parse(line.value.startedAt) : Number.NaN;
      if (!Number.isNaN(startedMs) && startedMs < beforeMs) removed += 1;
      else kept.push(raw);
    }
    if (removed === 0) return removed;
    try {
      if (fs.statSync(filePath).size !== Buffer.byteLength(text, "utf-8")) {
        this.options.logger?.warn("system_jobs.history.prune_skipped", { projectId, reason: "changed while reading" });
        return 0;
      }
      writeFileAtomic(filePath, kept.length === 0 ? "" : `${kept.join("\n")}\n`);
    } catch (error) {
      this.options.logger?.warn("system_jobs.history.prune_failed", { projectId, reason: String(error) });
      return 0;
    }
    return removed;
  }

  private fileOf(projectId: string | undefined): string {
    return projectId === undefined ? this.layout.systemJobRunsFile : this.layout.projectState(projectId).systemJobRunsFile;
  }
}


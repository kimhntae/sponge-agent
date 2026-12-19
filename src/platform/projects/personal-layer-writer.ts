/**
 * platform/projects/personal-layer-writer.ts
 *
 * The only code path that writes to the personal layer (`memory.md`·`todo.md`·`memory/`).
 *
 * ## Why this is separate from ProjectStore
 *
 * The model's tools reach the personal layer only after the trust decision
 * (`core/security/trust-capabilities.ts`) and the boundary. Code paths — the daily log, distillation,
 * and the write-guard restore — write without a model in the loop, so they need a different gate:
 * **holding this object is the permission.** `ProjectStore` is handed to many modules and only
 * reads the personal layer (its `rewriteProjectFile` refuses personal files), so a new module that
 * receives the store cannot write here by accident.
 *
 * It is constructed once in the gateway assembly (`entrypoints/gateway/assembly/state.ts`) and passed
 * to callers as `Pick<…>` of the methods each needs; `test/tooling/personal-layer-writer-construction.test.ts`
 * keeps construction inside `src/entrypoints/`.
 *
 * Lifecycle writes (initial files on project creation, folder moves on delete) stay in the store:
 * they create or move the folder and do not write content.
 */
import fs from "node:fs";
import path from "node:path";
import {
  DAILY_LOG_DIR,
  DAILY_SUMMARY_DIR,
  DISTILL_SUMMARY_DIR,
  dailyLogFileName,
  localDayKey,
  distillSummaryFileName,
} from "../../core/projects/daily-log.js";
import { dailySummaryFileName } from "../../core/projects/daily-summary.js";
import { isPersonalFileName, type PersonalFileName } from "../../core/projects/personal-layer.js";
import { writeFileAtomic } from "../fs/atomic.js";
import type { StructuredLogger } from "../observability/structured-logger.js";
import type { ProjectStore } from "./store.js";

/**
 * The code path that replaces a personal-layer file. A new caller adds its label here, so a
 * replacement never reaches the audit log unlabeled.
 */
export type PersonalWriteCaller = "distillation" | "write-guard-restore" | "rollback-restore" | "daily-summary" | "skeleton-restore";

export class PersonalLayerWriter {
  /** `logger` is passed by the gateway assembly; without it replacements are written but not recorded. */
  constructor(
    private readonly store: Pick<ProjectStore, "projectDir">,
    private readonly logger?: StructuredLogger,
  ) {}

  /** Appends to a daily log (append-only; creates the file with a date header if it is missing). */
  appendDailyLog(name: string, date: Date, entryLine: string): void {
    const logDir = path.join(this.store.projectDir(name), ...DAILY_LOG_DIR);
    fs.mkdirSync(logDir, { recursive: true });
    const filePath = path.join(logDir, dailyLogFileName(date));
    const exists = fs.existsSync(filePath);
    const header = exists ? "" : `# ${localDayKey(date)}\n\n`;
    fs.appendFileSync(filePath, `${header}${entryLine}\n`, "utf-8");
  }

  /**
   * Writes the daily summary for a date (`memory/summary/<date>.md`), replacing an earlier one atomically and
   * creating the folder if it is missing. The content is already normalized by the caller. Recorded in the same
   * audit event as `replaceFile` (caller `daily-summary`) — it replaces a personal-layer file too.
   */
  writeDailySummary(name: string, date: Date, content: string): void {
    const summaryDir = path.join(this.store.projectDir(name), ...DAILY_SUMMARY_DIR);
    fs.mkdirSync(summaryDir, { recursive: true });
    writeFileAtomic(path.join(summaryDir, dailySummaryFileName(date)), content);
    this.logger?.info("project.personal_layer.replaced", {
      projectId: name,
      file: [...DAILY_SUMMARY_DIR, dailySummaryFileName(date)].join("/"),
      caller: "daily-summary" satisfies PersonalWriteCaller,
      bytes: Buffer.byteLength(content, "utf8"),
    });
  }

  /**
   * Replaces a personal-layer file atomically (temp file + rename). Assumes the directory exists.
   *
   * Throws for any other file, even if the type was bypassed with a cast: callers such as the
   * write-guard restore pick the file at runtime, and this writer must not become a way to write
   * `PROJECT.md` or `STRUCTURE.md`.
   *
   * Records one audit event after the write succeeds — who (`caller`), which project and file, how many
   * bytes. The content is never logged, and a failed write leaves no event (the caller observes it).
   */
  replaceFile(name: string, file: PersonalFileName, content: string, caller: PersonalWriteCaller): void {
    if (!isPersonalFileName(file)) {
      throw new Error(`PersonalLayerWriter refuses non-personal file: ${String(file)}`);
    }
    writeFileAtomic(path.join(this.store.projectDir(name), file), content);
    this.logger?.info("project.personal_layer.replaced", {
      projectId: name,
      file,
      caller,
      bytes: Buffer.byteLength(content, "utf8"),
    });
  }

  /**
   * Writes a distillation change summary to `memory/distill/<YYYY-MM-DD-HHmmss>.md` (time of `at`), creating the
   * folder if it is missing. Never overwrites: when the name is taken it uses `-2`, `-3`… so an earlier record is
   * not silently lost. Written atomically and recorded in the same audit event as `replaceFile` (caller
   * `distillation`). Returns the path written.
   */
  writeDistillSummary(name: string, at: Date, content: string): string {
    const distillDir = path.join(this.store.projectDir(name), ...DISTILL_SUMMARY_DIR);
    fs.mkdirSync(distillDir, { recursive: true });
    const base = distillSummaryFileName(at).replace(/\.md$/, "");
    let fileName = `${base}.md`;
    for (let n = 2; fs.existsSync(path.join(distillDir, fileName)); n += 1) fileName = `${base}-${n}.md`;
    const dest = path.join(distillDir, fileName);
    writeFileAtomic(dest, content);
    this.logger?.info("project.personal_layer.replaced", {
      projectId: name,
      file: [...DISTILL_SUMMARY_DIR, fileName].join("/"),
      caller: "distillation" satisfies PersonalWriteCaller,
      bytes: Buffer.byteLength(content, "utf8"),
    });
    return dest;
  }
}

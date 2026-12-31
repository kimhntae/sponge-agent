/**
 * platform/browser/visit-log-store.ts
 *
 * File IO for the visit log of the project browser (`contracts/browser/visit-log.ts`, T-1501): one JSON line per
 * entry, appended to `state/projects/<p>/browser-visits.jsonl` in the sealed state folder.
 *
 * - Calls are synchronous, so two entries in one process cannot interleave and tear a line.
 * - Before an append that would take the file past `maxBytes`, it rotates (`platform/fs/rotate-file.ts`): the
 *   current file becomes `.1`, and at most `maxBackups` older files are kept.
 * - Nothing is written when the project's state folder is missing, so a deleted project is not revived.
 * - `record` never throws: a failure is logged here as `browser.visit_record_failed` (two callers write, one place
 *   logs) and browsing goes on.
 * - Reading takes the newest lines from the current file and then the backups. A line that does not parse or fit
 *   the schema is skipped and counted in one warning — one torn line from a crash mid-append must not hide the rest.
 *   A line a newer build wrote (a higher `v`, T-1737) is skipped too and counted in a warning of its own, and so is
 *   a line of a lower `v` that could not be moved forward (T-1755).
 */
import fs from "node:fs";
import path from "node:path";
import {
  VISIT_LOG_VERSION,
  isVisitLine,
  type BrowserVisitLogPort,
  type BrowserVisitLogReader,
  type VisitEntry,
  type VisitLine,
} from "../../contracts/browser/visit-log.js";
import { errorMessage } from "../../contracts/errors.js";
import { isRecord } from "../../contracts/parse.js";
import { isNotFound } from "../fs/errors.js";
import { optionalParser } from "../fs/json-file.js";
import { jsonLineFormat, parseJsonLines, type JsonLineFormat } from "../fs/json-lines.js";
import { rotateFile } from "../fs/rotate-file.js";
import type { StructuredLogger } from "../observability/structured-logger.js";

export const VISIT_LOG_MAX_BYTES = 2 * 1024 * 1024;
export const VISIT_LOG_MAX_BACKUPS = 2;

export type VisitLogStoreOptions = {
  /** projectId → `browser-visits.jsonl` (`DataLayout.projectState(p).browserVisitsFile`). */
  readonly visitsFile: (projectId: string) => string;
  readonly logger: StructuredLogger;
  readonly now?: () => Date;
  readonly maxBytes?: number;
  readonly maxBackups?: number;
  /** How lines are read back. Omitted: `VISIT_LINES`; a test passes a format of a higher version. */
  readonly lineFormat?: JsonLineFormat<VisitLine>;
};

export class VisitLogStore implements BrowserVisitLogPort, BrowserVisitLogReader {
  constructor(private readonly options: VisitLogStoreOptions) {}

  record(projectId: string, entry: VisitEntry): void {
    const failed = this.append(projectId, entry);
    if (failed !== undefined) this.options.logger.warn("browser.visit_record_failed", { projectId, reason: failed });
  }

  recent(projectId: string, limit: number): readonly VisitLine[] {
    const file = this.options.visitsFile(projectId);
    const lineFormat = this.options.lineFormat ?? VISIT_LINES;
    const newest: VisitLine[] = [];
    let skipped = 0;
    let newer = 0;
    let older = 0;
    for (const candidate of [file, ...this.backups(file)]) {
      if (newest.length >= limit) break;
      const text = this.readText(projectId, candidate);
      if (text === undefined) continue;
      const read = parseJsonLines(text, lineFormat, { newestFirst: true, limit: limit - newest.length });
      newest.push(...read.values);
      skipped += read.skipped;
      newer += read.newer;
      older += read.older;
    }
    if (skipped > 0) this.options.logger.warn("browser_visits.bad_lines", { projectId, skipped });
    if (newer > 0) this.options.logger.warn("browser_visits.newer_lines", { projectId, count: newer });
    if (older > 0) this.options.logger.warn("browser_visits.older_lines", { projectId, count: older });
    return newest;
  }

  /** Writes one line; returns why it was not written, or undefined. */
  private append(projectId: string, entry: VisitEntry): string | undefined {
    const now = this.options.now?.() ?? new Date();
    const text = `${JSON.stringify({ v: VISIT_LOG_VERSION, at: now.toISOString(), ...entry })}\n`;
    // A line outside the stored form would be skipped on every read; refuse it here instead. The check reads the
    // line as it will be stored, so an absent optional field and one set to undefined are the same.
    if (!isVisitLine(JSON.parse(text))) return "invalid";
    const file = this.options.visitsFile(projectId);
    if (!fs.existsSync(path.dirname(file))) return "no-project";
    try {
      const size = fileSize(file);
      if (size > 0 && size + Buffer.byteLength(text, "utf-8") > (this.options.maxBytes ?? VISIT_LOG_MAX_BYTES)) {
        rotateFile(file, this.options.maxBackups ?? VISIT_LOG_MAX_BACKUPS);
      }
      fs.appendFileSync(file, text, "utf-8");
      return undefined;
    } catch (error) {
      return errorMessage(error);
    }
  }

  private backups(file: string): string[] {
    const count = this.options.maxBackups ?? VISIT_LOG_MAX_BACKUPS;
    return Array.from({ length: count }, (_, i) => `${file}.${i + 1}`);
  }

  private readText(projectId: string, file: string): string | undefined {
    try {
      return fs.readFileSync(file, "utf-8");
    } catch (error) {
      if (!isNotFound(error)) this.options.logger.warn("browser_visits.unreadable", { projectId, reason: errorMessage(error) });
      return undefined;
    }
  }
}

export const VISIT_LINES: JsonLineFormat<VisitLine> = jsonLineFormat({
  version: VISIT_LOG_VERSION,
  steps: {
    // 1 → 2 only widened `outcome` (T-1859): a version 1 line is a version 2 line once its `v` says so.
    1: (raw) => (isRecord(raw) ? { ...raw, v: 2 } : raw),
    // 2 → 3 only widened `reason` (T-1942): the same holds.
    2: (raw) => (isRecord(raw) ? { ...raw, v: 3 } : raw),
  },
  parse: optionalParser((value: unknown) => (isVisitLine(value) ? value : undefined)),
});

function fileSize(file: string): number {
  try {
    return fs.statSync(file).size;
  } catch (error) {
    if (isNotFound(error)) return 0;
    throw error;
  }
}

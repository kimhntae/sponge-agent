/**
 * platform/browser/site-experience-store.ts
 *
 * File IO for the site memory of the project browser (`contracts/browser/site-experience.ts`, T-1473). One file
 * per project, `state/projects/<p>/browser-sites.json`, in the sealed state folder: the browser tools write it
 * through this store and the context assembly reads it, and the agent can do neither.
 *
 * - Follows the shared JSON write policy (`platform/fs/json-file.ts`): a broken file is moved aside and the
 *   records start again (the copy is rebuildable state — `quarantinedFiles`), a file that cannot be read at all is
 *   not written over. A file a newer build wrote (T-1542) is read as its known view (otherwise as empty) and
 *   never moved or written — a visit is then not recorded.
 * - Calls are synchronous, so two page reads in one process cannot interleave and leave a torn file.
 * - Nothing is written when the project's state folder is missing, so a deleted project is not revived.
 * - `record` never throws: a failure is the result and the browser tool goes on (the memory must not stop browsing).
 */
import fs from "node:fs";
import path from "node:path";
import {
  EMPTY_SITE_EXPERIENCE,
  SITE_EXPERIENCE_VERSION,
  isBlockSignalName,
  isSiteHost,
  siteExperienceFileFormat,
  type SiteExperienceFile,
  type SiteExperiencePort,
  type SiteExperienceRecordResult,
  type SiteVisit,
} from "../../contracts/browser/site-experience.js";
import { errorMessage } from "../../contracts/errors.js";
import { applySiteVisit } from "../../core/browser/site-experience.js";
import { writeFileAtomic } from "../fs/atomic.js";
import { prepareJsonWrite, readJsonFile } from "../fs/json-file.js";
import type { StructuredLogger } from "../observability/structured-logger.js";

export type SiteExperienceStoreOptions = {
  /** projectId → `browser-sites.json` (`DataLayout.projectState(p).browserSitesFile`). */
  readonly sitesFile: (projectId: string) => string;
  readonly logger: StructuredLogger;
  readonly now?: () => Date;
};

export class SiteExperienceStore implements SiteExperiencePort {
  constructor(private readonly options: SiteExperienceStoreOptions) {}

  read(projectId: string): SiteExperienceFile {
    const read = readJsonFile(this.options.sitesFile(projectId), siteExperienceFileFormat);
    if (read.kind === "ok") return read.value;
    if (read.kind === "newer") {
      this.options.logger.warn("browser_sites.newer_format", { projectId });
      return read.known ?? EMPTY_SITE_EXPERIENCE;
    }
    if (read.kind !== "absent") {
      this.options.logger.warn("browser_sites.unreadable", { projectId, kind: read.kind, reason: read.reason });
    }
    return EMPTY_SITE_EXPERIENCE;
  }

  record(projectId: string, visit: SiteVisit): SiteExperienceRecordResult {
    // A host or signal outside the stored form would make the whole file fail its check on the next read.
    if (!isSiteHost(visit.site) || (visit.outcome.kind === "blocked" && !isBlockSignalName(visit.outcome.signal))) {
      return { ok: false, reason: "invalid" };
    }
    const file = this.options.sitesFile(projectId);
    if (!fs.existsSync(path.dirname(file))) return { ok: false, reason: "no-project" };
    const now = this.options.now?.() ?? new Date();
    try {
      const gate = prepareJsonWrite(file, siteExperienceFileFormat, now.getTime());
      if (gate.kind === "refuse") return { ok: false, reason: "unreadable", detail: gate.reason };
      if (gate.backupPath !== undefined) {
        this.options.logger.warn("browser_sites.quarantined", { projectId, reason: gate.corruptReason, backupPath: gate.backupPath });
      }
      const current = gate.current ?? { version: SITE_EXPERIENCE_VERSION, sites: [] };
      writeFileAtomic(file, JSON.stringify(applySiteVisit(current, visit, now)));
      return { ok: true };
    } catch (error) {
      return { ok: false, reason: "io", detail: errorMessage(error) };
    }
  }
}

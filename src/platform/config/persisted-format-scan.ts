/**
 * platform/config/persisted-format-scan.ts
 *
 * Finds the persisted files a newer build wrote (T-1542). The stores keep such a file read-only — never moved
 * aside, never written over (`contracts/persisted-format.ts`) — and that is silent from inside a store, so the
 * Gateway reads every one of them once at start and tells the owner (`entrypoints/gateway/start.ts`), and again for
 * each `status`; `sponge doctor` reads them too. All three take the list through `newer-format-files.ts` (T-1760).
 *
 * `GLOBAL_PERSISTED_FILES` and `PROJECT_PERSISTED_FILES` are the lists of files the rule covers, each with the
 * **same** reading the store uses, so the scan never judges a file differently from its store. Left out on purpose: the user's config file (its own
 * policy — start refused when broken; a newer build's config is judged by its version alone and joins the list in
 * `newer-format-files.ts`), the model list cache (fetched again and overwritten), and the line files
 * (transcripts, run history, browser visits — a line a newer build wrote is skipped and counted when the file is
 * read, the file never moved).
 *
 * Reads only. A file that is missing, unreadable or broken is not this scan's news — the store that reads it
 * reports those. An older file the start-time upgrade could not move forward (T-1732, `persisted-upgrade.ts`, which
 * walks these same lists) is: it is kept read-only the same way and named in its own group of the notice.
 */
import { cronLastRunFileFormat } from "../../contracts/cron/last-run.js";
import { persistedCronJobsFormat } from "../../contracts/cron/persisted.js";
import { watchCursorFileFormat } from "../../contracts/cron/watch-cursor.js";
import { siteExperienceFileFormat } from "../../contracts/browser/site-experience.js";
import { webGrantFileFormat } from "../../contracts/security/web-grants.js";
import { missedNotificationsFormat } from "../../contracts/projects/missed-inbox-file.js";
import { profileStateFileFormat } from "../../contracts/models/profile-state.js";
import {
  isNewerParse,
  type NewerFileConsequence,
  type NewerFormat,
  type PersistedFormat,
  type PersistedUpgrade,
} from "../../contracts/persisted-format.js";
import { validateProjectManifest } from "../../contracts/projects/manifest.js";
import { validateProjectRegistry } from "../../contracts/projects/registry.js";
import { rollbackCandidateFileFormat } from "../../contracts/projects/rollback-candidate.js";
import {
  structureAppliedRecordFormat,
  structureProposalFormat,
  structureReviewStateFormat,
} from "../../contracts/projects/structure-review.js";
import { parseConversationListFile } from "../../contracts/sessions/conversation-list-file.js";
import { parseSessionStoreFile } from "../../contracts/sessions/session-store-file.js";
import { newerApprovalManifestFormat } from "../../contracts/skills/approval.js";
import { secretListFileFormat, secretValuesFileFormat } from "../../contracts/secrets/secret-files.js";
import { systemJobStateFileFormat } from "../../contracts/system-jobs/job.js";
import path from "node:path";
import type { DataLayout, ProjectStateLayout, StructureReviewLayout } from "../../core/config/data-layout.js";
import { readJsonFile } from "../fs/json-file.js";
import { listSubdirectories } from "../fs/list-dirs.js";

/** How one file kind tells that a newer build wrote it; `undefined` when it did not. */
type NewerOf = (raw: unknown) => NewerFormat | undefined;

function newerOfFormat<T>(format: PersistedFormat<T>): NewerOf {
  return (raw) => {
    const read = format.parse(raw);
    return isNewerParse(read) ? read.newer : undefined;
  };
}

/**
 * One file kind the rule covers: where it is (the layout decides the name) and how its store reads it. `upgrade` is
 * how its format moves an older file forward at start (`persisted-upgrade.ts`); a kind without it has no older
 * version to move yet — the first format change after release adds its steps.
 */
export type PersistedFileEntry<Where> = {
  readonly fileOf: (where: Where) => string;
  readonly newerOf: NewerOf;
  readonly consequence?: NewerFileConsequence;
  readonly upgrade?: PersistedUpgrade;
};

export type ProjectWhere = { readonly state: ProjectStateLayout; readonly review: StructureReviewLayout };

/** The files under `state/` that belong to no project. */
export const GLOBAL_PERSISTED_FILES: readonly PersistedFileEntry<DataLayout>[] = [
  {
    fileOf: (layout) => layout.projectRegistryFile,
    newerOf: (raw) => {
      const read = validateProjectRegistry(raw);
      return read.ok ? read.readOnly : read.newer;
    },
  },
  { fileOf: (layout) => layout.profilesFile, newerOf: newerOfFormat(profileStateFileFormat) },
  { fileOf: (layout) => layout.systemJobsFile, newerOf: newerOfFormat(systemJobStateFileFormat) },
  { fileOf: (layout) => layout.secretListFile, newerOf: newerOfFormat(secretListFileFormat) },
  { fileOf: (layout) => layout.secretValuesFile, newerOf: newerOfFormat(secretValuesFileFormat) },
];

/** The files under `state/projects/<name>/`. */
export const PROJECT_PERSISTED_FILES: readonly PersistedFileEntry<ProjectWhere>[] = [
  {
    fileOf: ({ state }) => state.manifestFile,
    newerOf: (raw) => {
      const read = validateProjectManifest(raw);
      return read.ok ? read.readOnly : read.newer;
    },
  },
  {
    fileOf: ({ state }) => state.skillApprovalsFile,
    newerOf: newerApprovalManifestFormat,
    consequence: "project_skills_off",
  },
  {
    fileOf: ({ state }) => state.sessionStoreFile,
    newerOf: (raw) => parseSessionStoreFile(raw)?.newer,
  },
  {
    fileOf: ({ state }) => state.conversationListFile,
    newerOf: (raw) => parseConversationListFile(raw)?.newer,
  },
  { fileOf: ({ state }) => state.cronFile, newerOf: newerOfFormat(persistedCronJobsFormat) },
  { fileOf: ({ state }) => state.cronLastRunFile, newerOf: newerOfFormat(cronLastRunFileFormat) },
  { fileOf: ({ state }) => state.cronWatchFile, newerOf: newerOfFormat(watchCursorFileFormat) },
  {
    fileOf: ({ state }) => state.missedInboxFile,
    newerOf: newerOfFormat(missedNotificationsFormat),
  },
  {
    fileOf: ({ state }) => state.missedInboxTakenFile,
    newerOf: newerOfFormat(missedNotificationsFormat),
  },
  {
    fileOf: ({ state }) => state.rollbackCandidatesFile,
    newerOf: newerOfFormat(rollbackCandidateFileFormat),
  },
  { fileOf: ({ state }) => state.systemJobsFile, newerOf: newerOfFormat(systemJobStateFileFormat) },
  { fileOf: ({ state }) => state.browserSitesFile, newerOf: newerOfFormat(siteExperienceFileFormat) },
  { fileOf: ({ state }) => state.webGrantsFile, newerOf: newerOfFormat(webGrantFileFormat) },
  {
    fileOf: ({ review }) => review.stateFile,
    newerOf: newerOfFormat(structureReviewStateFormat),
  },
  {
    fileOf: ({ review }) => review.proposalFile,
    newerOf: newerOfFormat(structureProposalFormat),
  },
  {
    fileOf: ({ review }) => review.appliedFile,
    newerOf: newerOfFormat(structureAppliedRecordFormat),
  },
];

/**
 * One file a newer build wrote, or an older one not moved forward. `name` is its path under the state folder of its scope (`cron.json`,
 * `structure-review/state.json`) — no project name, so it can be logged. `projectId` is absent for a global file.
 */
export type NewerFormatFile = {
  readonly path: string;
  readonly name: string;
  readonly projectId?: string;
  readonly newer: NewerFormat;
  readonly consequence?: NewerFileConsequence;
};

/** Reads a file as plain JSON, for a judgment made on the raw value. */
export const RAW_JSON: PersistedFormat<unknown> = { parse: (raw) => ({ ok: true, value: raw }) };

/** One covered file on disk with what its kind's entry says of it. `name` and `projectId` as in `NewerFormatFile`. */
export type CoveredFile = {
  readonly path: string;
  readonly name: string;
  readonly projectId?: string;
  readonly entry: Omit<PersistedFileEntry<unknown>, "fileOf">;
};

/** The tables to walk; unset, the real ones (tests pass their own). */
export type PersistedFileTables = {
  readonly global?: readonly PersistedFileEntry<DataLayout>[];
  readonly project?: readonly PersistedFileEntry<ProjectWhere>[];
};

/**
 * Every covered file path: the global ones, then each project folder under `state/projects/` (every folder there,
 * registered or not — the stores read them by folder). Shared by the scan and the start-time upgrade, so the two
 * walk the same files. A project state folder that cannot be listed throws; a missing one holds no project.
 */
export function coveredFiles(layout: DataLayout, tables: PersistedFileTables = {}): CoveredFile[] {
  const files: CoveredFile[] = [];
  for (const entry of tables.global ?? GLOBAL_PERSISTED_FILES) {
    const file = entry.fileOf(layout);
    files.push({ path: file, name: path.relative(layout.stateDir, file), entry });
  }
  for (const projectId of listSubdirectories(layout.projectStatesDir)) {
    const where = { state: layout.projectState(projectId), review: layout.projectStructureReview(projectId) };
    for (const entry of tables.project ?? PROJECT_PERSISTED_FILES) {
      const file = entry.fileOf(where);
      files.push({ path: file, name: path.relative(where.state.dir, file), projectId, entry });
    }
  }
  return files;
}

function newerAt(file: string, newerOf: NewerOf): NewerFormat | undefined {
  const read = readJsonFile(file, RAW_JSON);
  return read.kind === "ok" ? newerOf(read.value) : undefined;
}

/**
 * Every covered file a newer build wrote, or an older one the start-time upgrade did not move forward
 * (`kind: "older"`, T-1732). A file that cannot be read is skipped; a project state folder that cannot be listed
 * throws (the caller logs it — the start goes on).
 */
export function findNewerFormatFiles(layout: DataLayout, tables: PersistedFileTables = {}): NewerFormatFile[] {
  const found: NewerFormatFile[] = [];
  for (const file of coveredFiles(layout, tables)) {
    const newer = newerAt(file.path, file.entry.newerOf);
    if (newer === undefined) continue;
    const consequence = file.entry.consequence;
    found.push({
      path: file.path,
      name: file.name,
      ...(file.projectId !== undefined ? { projectId: file.projectId } : {}),
      newer,
      ...(consequence !== undefined ? { consequence } : {}),
    });
  }
  return found;
}

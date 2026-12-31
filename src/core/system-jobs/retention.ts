/**
 * core/system-jobs/retention.ts
 *
 * Retention of the files sponge writes into its state folder and never removes on its own: copies taken
 * before a managed file is overwritten (snapshots), broken files moved aside (`<file>.corrupt-<ms>`),
 * the system job run history, and the skeleton restore points of ended sessions. **The rules are the data below** — a new kind of file that piles up is one
 * more entry, run by the single retention job (`app/system-jobs/jobs/retention.ts`).
 *
 * Pure: these functions take names and times and return what to remove; listing and removing is the job's
 * (through `platform/system-jobs/retention-files.ts`). A rule carries no path — the job resolves each
 * target through the data layout — so a rule cannot point outside `state/`. `isRetentionTarget` is the
 * last check before anything is listed for removal: inside `state/`, never a transcript, never an archive
 * of a deleted project. The home folders are out of reach by design (spec WM-03, WM-04).
 *
 * Age rules, each in plain milliseconds from `now` (no calendar, so no midnight or time zone edge): a file
 * exactly `maxAgeDays` old stays, one millisecond older goes.
 * - snapshots — grouped by the managed file they copy (the longest managed file name the snapshot name
 *   ends with; labels contain `-` too). Within a group, newest first by mtime; a snapshot goes when it is
 *   past `keepNewestPerSource` **or** older than `maxAgeDays`. A name that ends with no managed file name
 *   is never removed, only counted — sponge does not guess what an unknown file is.
 * - quarantine — the age is the `<ms>` in the name, not the mtime: moving a file aside keeps the
 *   original's mtime. A name whose stamp is not all digits is kept. Only the base names the job passes are
 *   aged out; the job takes them from the data layout's `quarantinedFiles`, leaving out the files that
 *   hold the user's data (the cron file's copies are the user's schedules — T-1235).
 * - run history — lines older than the cutoff by `startedAt` (`platform/system-jobs/run-history-store.ts`).
 * - browser step days (T-1868) — one folder per UTC day of the browser's step log. The age is the end of the day the
 *   name gives (the next UTC midnight), so a folder goes only when every picture in it is past the age; the name, not
 *   the mtime, because copying a folder changes its mtime. A name that is not a real date is kept.
 * - turn picture days (T-2231) — the pictures the user attached to a turn, one folder per UTC day of the same shape
 *   (`core/sessions/turn-picture-id.ts`), aged the same way. The transcript keeps the reference, so `picture_view`
 *   can say a picture is gone instead of not knowing it.
 * - received file days (T-2398) — the files the user sent, one folder per UTC day of the same shape, aged the same way.
 *
 * One rule has no age:
 * - skeleton points (T-1749) — one folder per session, named by a digest of its key. A point goes when its session
 *   is not live, however new it is; a live session's point stays, however old. Its hard links would otherwise keep
 *   the disk space of files the user deleted. A folder not named like a point is kept. Live = the sessions the
 *   session executor holds, idle ones included (the job asks right before removing).
 */
import path from "node:path";
import type { DataLayout } from "../config/data-layout.js";
import { MANAGED_FILE_NAMES } from "../projects/file-contracts.js";

export const DAY_MS = 86_400_000;

/** What a rule applies to. Each kind is resolved to its folders by the retention job. */
export type RetentionTarget = RetentionRule["target"];

export type AgeRetentionRule = {
  readonly id: string;
  readonly target: "snapshots" | "quarantine" | "run-history" | "browser-steps" | "turn-pictures" | "received-files";
  readonly maxAgeDays: number;
  /** Snapshots only: at most this many copies of each managed file are kept (the age limit still applies). */
  readonly keepNewestPerSource?: number;
};

/** Judged by whether the session is live, never by age. */
export type SkeletonPointRetentionRule = {
  readonly id: string;
  readonly target: "skeleton-points";
};

export type RetentionRule = AgeRetentionRule | SkeletonPointRetentionRule;

/** How long a picture the user attached is kept, in days (T-2231). `picture_view` tells the model the same number. */
export const TURN_PICTURE_MAX_AGE_DAYS = 7;

/** How long a file the user sent is kept, in days (T-2398). The note about the file tells the model the same number. */
export const RECEIVED_FILE_MAX_AGE_DAYS = 7;

/**
 * The retention rules (set 2026-10-25; skeleton points 2026-11-29; browser steps 2026-12-04 — 7 days: a day is too short
 * to look back at yesterday's scheduled run, 30 would pile up logged-in pages and disk; turn pictures 2026-12-24, the
 * same 7 days; received files 2026-12-28, the same). Transcripts are deliberately
 * absent: they are the user's conversations.
 */
export const RETENTION_RULES: readonly RetentionRule[] = [
  { id: "snapshots", target: "snapshots", maxAgeDays: 30, keepNewestPerSource: 20 },
  { id: "quarantine", target: "quarantine", maxAgeDays: 30 },
  { id: "run-history", target: "run-history", maxAgeDays: 90 },
  { id: "skeleton-points", target: "skeleton-points" },
  { id: "browser-steps", target: "browser-steps", maxAgeDays: 7 },
  { id: "turn-pictures", target: "turn-pictures", maxAgeDays: TURN_PICTURE_MAX_AGE_DAYS },
  { id: "received-files", target: "received-files", maxAgeDays: RECEIVED_FILE_MAX_AGE_DAYS },
];

export type RetentionFileEntry = { readonly name: string; readonly mtimeMs: number };

/** Anything that started (or was written) before this moment is past the rule's age. */
export function retentionCutoffMs(nowMs: number, maxAgeDays: number): number {
  return nowMs - maxAgeDays * DAY_MS;
}

/** The managed file a snapshot name copies, or `undefined` when the name ends with none. */
export function snapshotSource(name: string): string | undefined {
  let best: string | undefined;
  for (const file of MANAGED_FILE_NAMES) {
    const suffix = `-${file}`;
    if (name.length > suffix.length && name.endsWith(suffix) && (best === undefined || file.length > best.length)) {
      best = file;
    }
  }
  return best;
}

export type SnapshotPlan = { readonly remove: readonly string[]; readonly unknown: number };

export function planSnapshotRemovals(
  entries: readonly RetentionFileEntry[],
  rule: Pick<AgeRetentionRule, "maxAgeDays" | "keepNewestPerSource">,
  nowMs: number,
): SnapshotPlan {
  const cutoff = retentionCutoffMs(nowMs, rule.maxAgeDays);
  const keep = rule.keepNewestPerSource ?? Number.POSITIVE_INFINITY;
  const groups = new Map<string, RetentionFileEntry[]>();
  let unknown = 0;
  for (const entry of entries) {
    const source = snapshotSource(entry.name);
    if (source === undefined) {
      unknown += 1;
      continue;
    }
    const group = groups.get(source) ?? [];
    group.push(entry);
    groups.set(source, group);
  }
  const remove: string[] = [];
  for (const group of groups.values()) {
    // Newest first; equal mtimes are ordered by name so the same folder always gives the same plan.
    const ordered = [...group].sort((a, b) => b.mtimeMs - a.mtimeMs || (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
    ordered.forEach((entry, index) => {
      if (index >= keep || entry.mtimeMs < cutoff) remove.push(entry.name);
    });
  }
  return { remove: remove.sort(), unknown };
}

/** When a quarantined copy of one of `baseNames` was made (the `<ms>` in its name), or `undefined`. */
export function quarantineStampMs(name: string, baseNames: readonly string[]): number | undefined {
  for (const base of baseNames) {
    const prefix = `${base}.corrupt-`;
    if (!name.startsWith(prefix)) continue;
    const stamp = name.slice(prefix.length);
    return /^\d+$/.test(stamp) ? Number(stamp) : undefined;
  }
  return undefined;
}

export function planQuarantineRemovals(
  names: readonly string[],
  baseNames: readonly string[],
  rule: Pick<AgeRetentionRule, "maxAgeDays">,
  nowMs: number,
): string[] {
  const cutoff = retentionCutoffMs(nowMs, rule.maxAgeDays);
  return names
    .filter((name) => {
      const stamp = quarantineStampMs(name, baseNames);
      return stamp !== undefined && stamp < cutoff;
    })
    .sort();
}

const DAY_FOLDER = /^(\d{4})-(\d{2})-(\d{2})$/;

/** The UTC midnight that ends the day a `YYYY-MM-DD` name gives, or `undefined` when the name is not a real date. */
export function dayFolderEndMs(name: string): number | undefined {
  const match = DAY_FOLDER.exec(name);
  if (!match) return undefined;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const start = Date.UTC(year, month - 1, day);
  const date = new Date(start);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return undefined;
  return start + DAY_MS;
}

/** The day folders that go: named like a date, and the whole day past the rule's age. */
export function planDateFolderRemovals(names: readonly string[], rule: Pick<AgeRetentionRule, "maxAgeDays">, nowMs: number): string[] {
  const cutoff = retentionCutoffMs(nowMs, rule.maxAgeDays);
  return names
    .filter((name) => {
      const end = dayFolderEndMs(name);
      return end !== undefined && end < cutoff;
    })
    .sort();
}

/** The point folders that go: named like a point, and not the point of a live session. */
export function planSkeletonPointRemovals(
  names: readonly string[],
  isPointName: (name: string) => boolean,
  liveNames: ReadonlySet<string>,
): string[] {
  return names.filter((name) => isPointName(name) && !liveNames.has(name)).sort();
}

function isInside(parent: string, target: string): boolean {
  const rel = path.relative(parent, target);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Whether a path may be listed for removal: strictly inside `state/`, not under the archive of deleted
 * projects, not under any project's transcript folder. String check only — links are refused by the
 * platform listing, which resolves real paths.
 */
export function isRetentionTarget(layout: Pick<DataLayout, "stateDir" | "archiveDir" | "projectStatesDir" | "projectState">, target: string): boolean {
  const resolved = path.resolve(target);
  if (!isInside(path.resolve(layout.stateDir), resolved)) return false;
  if (resolved === path.resolve(layout.archiveDir) || isInside(path.resolve(layout.archiveDir), resolved)) return false;
  const projectStates = path.resolve(layout.projectStatesDir);
  if (isInside(projectStates, resolved)) {
    const project = path.relative(projectStates, resolved).split(path.sep)[0];
    if (project === undefined || project === "") return false;
    const transcripts = path.resolve(layout.projectState(project).transcriptsDir);
    if (resolved === transcripts || isInside(transcripts, resolved)) return false;
  }
  return true;
}

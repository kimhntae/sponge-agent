/**
 * core/cron/watch.ts
 *
 * The `watch` rules of a cron job — pure functions, no IO.
 *
 * A job may name paths under the shared zone (`watch`). When nothing under them was written after the
 * job's last **successful** run, the occurrence is skipped without calling the model. The scan itself
 * (IO) lives in `platform/cron/watch-store.ts`; this module owns the rules that registration and the
 * scheduler both depend on, so that they are written once:
 *
 * - **Path form**: a watch path is relative to the shared zone (decided with the user on 2026-10-16 —
 *   an absolute path would break every job when the data folder moves). Registration does not need to
 *   know where the shared zone is: rejecting absolute paths and anything that normalizes to `..` keeps
 *   the path inside it. The scheduler checks the stored value again at run time, because the job file
 *   can be edited by hand.
 * - **Verdict**: a file is new when its mtime is strictly later than the cursor. No cursor means "never
 *   ran successfully", so every file counts as new — but an empty or missing path still skips, so a
 *   first occurrence with nothing to read is not an empty run.
 */
import path from "node:path";
import { MODEL_COPY } from "../../contracts/model-copy/catalog.js";
import { fillTemplate } from "../text/template.js";

export type WatchPathResult = { ok: true; value: string } | { ok: false; reason: string };
export type WatchPathsResult = { ok: true; value: string[] } | { ok: false; reason: string };

/** Normalizes one watch path, or says why it cannot be one. */
export function normalizeWatchPath(raw: string): WatchPathResult {
  if (raw.length === 0) return { ok: false, reason: "empty path" };
  if (path.isAbsolute(raw) || path.win32.isAbsolute(raw)) {
    return { ok: false, reason: fillTemplate(MODEL_COPY.results.cronWatch.absolutePath, { path: raw }) };
  }
  let normalized = path.normalize(raw);
  while (normalized.length > 1 && normalized.endsWith(path.sep)) normalized = normalized.slice(0, -1);
  if (normalized === ".." || normalized.startsWith(`..${path.sep}`)) {
    return { ok: false, reason: `path "${raw}" leaves the shared zone` };
  }
  return { ok: true, value: normalized };
}

/**
 * Normalizes a whole `watch` list. One bad entry rejects the list — registering a job that watches only
 * part of what was asked would silently skip runs the caller expected. Duplicates (after normalization)
 * collapse to one, keeping the first position.
 */
export function normalizeWatchPaths(raw: readonly string[]): WatchPathsResult {
  if (raw.length === 0) return { ok: false, reason: "watch needs at least one path" };
  const out: string[] = [];
  for (const entry of raw) {
    const normalized = normalizeWatchPath(entry);
    if (!normalized.ok) return normalized;
    if (!out.includes(normalized.value)) out.push(normalized.value);
  }
  return { ok: true, value: out };
}

/** Whether a file written at `mtimeMs` is new relative to the cursor (`undefined` = no successful run yet). */
export function isNewerThanCursor(mtimeMs: number, cursorMs: number | undefined): boolean {
  return cursorMs === undefined || mtimeMs > cursorMs;
}

/**
 * What a scan of one watch path found.
 * - `changed` — a file newer than the cursor exists (the scan stops at the first one)
 * - `unchanged` — the path exists and nothing under it is newer (an empty folder lands here)
 * - `missing` — the path does not exist, or a stored path no longer passes `normalizeWatchPath`
 * - `truncated` — the scan hit its entry limit without finding a new file, so it cannot tell
 */
export type WatchScan = "changed" | "unchanged" | "missing" | "truncated";

export type WatchDecision = {
  /** Run the occurrence (true) or skip it without calling the model (false). */
  run: boolean;
  /** Watch paths that do not exist — each one is warned about, whatever the verdict. */
  missing: string[];
  /** Watch paths whose scan was cut short — each one is warned about; the verdict leans to running. */
  truncated: string[];
};

/**
 * Combines the per-path scans into one verdict. Any changed path runs the job. A path that could not be
 * judged (`truncated`) also runs it: being wrong that way costs one extra run, while the other way loses
 * data silently.
 */
export function decideWatch(scans: ReadonlyArray<{ path: string; scan: WatchScan }>): WatchDecision {
  const missing = scans.filter((s) => s.scan === "missing").map((s) => s.path);
  const truncated = scans.filter((s) => s.scan === "truncated").map((s) => s.path);
  const run = scans.some((s) => s.scan === "changed") || truncated.length > 0;
  return { run, missing, truncated };
}

/**
 * core/browser/site-experience.ts
 *
 * The site memory of the project browser (T-1473) as pure functions: folding one page read into the records,
 * and the `<browser_sites>` summary the context carries. No IO — the store (`platform/browser/site-experience-store.ts`)
 * reads and writes the file, the browser tools decide what a read was.
 *
 * - **What is kept** is "last" values only: last visit, last read without a block per window kind, last block.
 *   History is not needed to pick the next step, and a file of last values cannot grow past `MAX_SITES` records.
 * - **The summary changes by the day.** Dates are written as local days, so the same records give the same text
 *   all day: the block sits in the variable part of the context (assembly rebuilds it every run), and a new visit
 *   to a known site that day does not change it.
 * - **Only the newest sites are shown** (`SUMMARY_SITES`), so the prompt cost stays small however many sites the
 *   project has opened.
 */
import type { SiteExperienceFile, SiteRecord, SiteVisit } from "../../contracts/browser/site-experience.js";
import { BROWSER_WINDOW_KINDS } from "../../contracts/security/browser-grants.js";
import { MODEL_COPY } from "../../contracts/model-copy/catalog.js";
import { localDayKey } from "../projects/daily-log.js";
import { fillTemplate } from "../text/template.js";

/** Records kept per project; past it, the site visited longest ago is dropped. */
export const MAX_SITES = 200;
/** Sites shown in the session summary, newest visit first. */
export const SUMMARY_SITES = 15;

const COPY = MODEL_COPY.messages.browserSites;

/** Folds one page read into the records — a new object; the input is not changed. */
export function applySiteVisit(file: SiteExperienceFile, visit: SiteVisit, now: Date): SiteExperienceFile {
  const at = now.toISOString();
  const previous = file.sites.find((record) => record.site === visit.site);
  const next: SiteRecord = {
    site: visit.site,
    lastVisit: at,
    ...(visit.outcome.kind === "worked"
      ? { worked: { ...previous?.worked, [visit.window]: at } }
      : previous?.worked
        ? { worked: { ...previous.worked } }
        : {}),
    ...(visit.outcome.kind === "blocked"
      ? { lastBlock: { at, window: visit.window, signal: visit.outcome.signal } }
      : previous?.lastBlock
        ? { lastBlock: { ...previous.lastBlock } }
        : {}),
  };
  const others = file.sites.filter((record) => record.site !== visit.site);
  const kept = newestFirst(others).slice(0, MAX_SITES - 1);
  return { version: file.version, sites: [next, ...kept] };
}

/**
 * The `<browser_sites>` body: the header sentence and one line per site, newest visit first. Empty string when
 * nothing was recorded — the caller then adds no block at all.
 */
export function renderBrowserSites(file: SiteExperienceFile): string {
  if (file.sites.length === 0) return "";
  const lines = newestFirst(file.sites)
    .slice(0, SUMMARY_SITES)
    .map((record) => fillTemplate(COPY.line, { site: record.site, parts: siteParts(record).join("; ") }));
  return [COPY.header, ...lines].join("\n");
}

function siteParts(record: SiteRecord): string[] {
  const parts: string[] = [];
  for (const window of BROWSER_WINDOW_KINDS) {
    const at = record.worked?.[window];
    if (at !== undefined) parts.push(fillTemplate(COPY.worked, { window: COPY.window[window], date: day(at) }));
  }
  if (record.lastBlock) {
    parts.push(
      fillTemplate(COPY.blocked, {
        signal: record.lastBlock.signal,
        window: COPY.window[record.lastBlock.window],
        date: day(record.lastBlock.at),
      }),
    );
  }
  parts.push(fillTemplate(COPY.visited, { date: day(record.lastVisit) }));
  return parts;
}

/** Newest visit first; ties keep the host order so the text never depends on file order. */
function newestFirst(sites: readonly SiteRecord[]): SiteRecord[] {
  return [...sites].sort((a, b) =>
    a.lastVisit === b.lastVisit ? a.site.localeCompare(b.site) : a.lastVisit < b.lastVisit ? 1 : -1,
  );
}

function day(iso: string): string {
  return localDayKey(new Date(iso));
}

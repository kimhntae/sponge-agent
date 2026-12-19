/**
 * core/security/browser-pace.ts
 *
 * How fast and how far a scheduled run may move through pages (T-1472, browser spec "decided" list, limits).
 *
 * - **Only scheduled runs are limited** (the `unattended` trust column). Nobody watches them, so the load they put on a site is bounded: at least
 *   `SCHEDULED_PAGE_GAP_MS` between pages and at most `SCHEDULED_PAGE_LIMIT` pages in one run. One default for every
 *   site — per-site settings were rejected (policy scattered across data). The numbers are the pace measured
 *   without a single block (T-1470: 28 pages at 5–9 s apart). A live conversation is not limited here; the user is
 *   watching, and the fleet's 2 s spacing between actions still applies to it.
 * - **A page is an action that can bring up another page**: opening an address, pressing an element, or typing with
 *   submit. It is counted when it starts. Counting real main-frame navigations instead could not stop the one past
 *   the limit (it is known only afterwards) and would miss in-page tabs that load the site just the same.
 * - **The gap is measured from the end of the previous page action to the start of the next**, the same yardstick
 *   as the fleet's spacing.
 *
 * Pure: the caller keeps the state per run and passes the clock.
 */
import type { InputTrust } from "../../contracts/projects/context.js";
import { trustCapabilities } from "./trust-capabilities.js";

export const SCHEDULED_PAGE_GAP_MS = 5_000;
export const SCHEDULED_PAGE_LIMIT = 30;

/** What one run has done so far: pages started, and when the last page action ended (absent before the first). */
export type PageRunState = { readonly pages: number; readonly lastPageEndedAt?: number };

export type PageStep = { readonly kind: "go"; readonly waitMs: number } | { readonly kind: "limit" };

export function decidePageStep(input: { readonly trust: InputTrust; readonly state: PageRunState; readonly now: number }): PageStep {
  if (!trustCapabilities(input.trust).unattended) return { kind: "go", waitMs: 0 };
  const { pages, lastPageEndedAt } = input.state;
  if (pages >= SCHEDULED_PAGE_LIMIT) return { kind: "limit" };
  if (lastPageEndedAt === undefined) return { kind: "go", waitMs: 0 };
  return { kind: "go", waitMs: Math.max(0, lastPageEndedAt + SCHEDULED_PAGE_GAP_MS - input.now) };
}

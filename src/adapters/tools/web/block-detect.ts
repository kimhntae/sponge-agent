/**
 * adapters/tools/web/block-detect.ts — bot-block detection (pure functions).
 *
 * When a `web_fetch` result shows a block signal (CAPTCHA marker or 403/429), the result is kept **as is** and
 * `blocked`, `blockSignal`, and `notice` are added. Content is never discarded, so a false positive loses no
 * information. The notice (T-1997) sends the model to the project browser once — that tool asks the user for the
 * site — and stops it there when the browser is refused or blocked too. It says "if you have that tool" because a
 * conversation with other people's messages and a tool policy can leave the browser tools out, and this module does
 * not know which tools a session lists. A `robots.txt` refusal never comes here: only the scheduled-job pre-check
 * reads that file, with a notice of its own. The bundled `web-access` skill documents the same signal list as text;
 * this module is the enforcement at the tool level.
 *
 * A fetched page whose body is empty is NOT a block (T-1477): nothing refused the request — a script
 * draws the page and a plain fetch cannot see it. The skill calls this "needs a browser". It gets its
 * own notice and no `blocked` marker, so one marker keeps one meaning and the model does not tell the
 * user "blocked" and "needs a browser" about the same page.
 *
 * An empty search result is NOT a block either (T-1478): the search ran and found nothing, and a
 * browser would not change that. It gets its own notice ("change the query") and no `blocked` marker.
 *
 * A page open in the project browser is judged by `judgeOpenPage` (T-2007), with the same markers and the same refusing
 * statuses. A browser page says more than a fetch, and the site memory keeps the answer, so a 403 is called a block only
 * when nothing speaks against it: not for a long body (the page itself came), not in the logged-in window and not where
 * the page offers a login (the account or its permission may be missing). Those, and a 401, are `unclear`. A 429 counts
 * requests, so a login does not explain it. `Access Denied` on a refused page is the refusal in words, not a bot check,
 * so the status decides there. The same words on a page that came without a refusing status (a 200 screen) are no bot
 * check either (T-2015): `denied-in-words` has its own notice and the site memory keeps nothing, as for `unclear`.
 */
import { MODEL_COPY } from "../../../contracts/model-copy/catalog.js";

export interface BlockFinding {
  /** Which signal marked the page as blocked — reported to the user verbatim. */
  signal: string;
}

/** Block pages are short. This cap skips long normal documents that merely mention `captcha`. */
export const BLOCK_MARKER_MAX_CHARS = 5_000;

const BLOCK_MARKERS: ReadonlyArray<{ re: RegExp; signal: string }> = [
  { re: /\bncaptcha\b/i, signal: "ncaptcha" },
  { re: /\brecaptcha\b/i, signal: "recaptcha" },
  { re: /\bhcaptcha\b/i, signal: "hcaptcha" },
  { re: /\bcaptcha\b/i, signal: "captcha" },
  { re: /\bAccess Denied\b/i, signal: "access-denied" },
  { re: /\bJust a moment\b/i, signal: "just-a-moment" },
  { re: /cf-chl|challenge-platform/i, signal: "challenge" },
];

export const BLOCK_NOTICE: string = MODEL_COPY.results.blockNotice;

export const EMPTY_PAGE_NOTICE: string = MODEL_COPY.results.emptyPageNotice;

export const EMPTY_RESULTS_NOTICE: string = MODEL_COPY.results.emptyResultsNotice;

/** Judges by HTTP status alone — 403 or 429. */
export function detectBlockByStatus(status: number | undefined): BlockFinding | undefined {
  return status === 403 || status === 429 ? { signal: `http-${status}` } : undefined;
}

/** Extracts the status from an error message (`Web fetch failed (403): …`) and judges by it. */
export function detectBlockInErrorMessage(message: string): BlockFinding | undefined {
  const match = /\((403|429)\)/.exec(message);
  return match ? { signal: `http-${match[1]}` } : undefined;
}

/** Judges the body: blocked when a short body has a block marker. An empty body is not a block — see `isEmptyPage`. */
export function detectBlockInText(text: string): BlockFinding | undefined {
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > BLOCK_MARKER_MAX_CHARS) return undefined;
  const hit = BLOCK_MARKERS.find((m) => m.re.test(trimmed));
  return hit ? { signal: hit.signal } : undefined;
}

/** What the browser read of the page it shows. `status` is the top document's; absent when the page does not tell it. */
export type OpenPage = {
  readonly status?: number | undefined;
  /** The page's text without its title. */
  readonly text: string;
  readonly title?: string;
  /** How long the page's whole text is when `text` may be cut; without it `text` is the whole. */
  readonly textLength?: number | undefined;
  readonly loggedIn: boolean;
  readonly elements: ReadonlyArray<{ readonly kind: string; readonly href?: string }>;
};

/** `bot-check`: the user can solve it in the window. `refused`: the site said no. `unclear`: a block or a missing login. */
export type OpenPageVerdict =
  | { readonly kind: "bot-check"; readonly signal: string }
  | { readonly kind: "refused"; readonly signal: string; readonly status: number }
  /** The page says `Access Denied` but no refusing status came with it (T-2015): not a bot check, and nothing to remember. */
  | { readonly kind: "denied-in-words" }
  | { readonly kind: "unclear"; readonly status: number };

/** Judges a page open in the browser; `undefined` is a page that reads normally. */
export function judgeOpenPage(page: OpenPage): OpenPageVerdict | undefined {
  const { status } = page;
  const refusal = detectBlockByStatus(status);
  const answeredNo = refusal !== undefined || status === 401;
  if ((page.textLength ?? page.text.trim().length) > BLOCK_MARKER_MAX_CHARS) return undefined;
  const shown = `${page.title ?? ""}\n${page.text}`;
  const marker = detectBlockInText(shown);
  if (marker && !onlyAccessDenied(shown)) return { kind: "bot-check", signal: marker.signal };
  if (marker && !answeredNo) return { kind: "denied-in-words" };
  if (status === undefined || !answeredNo) return undefined;
  if (refusal && (status === 429 || !(page.loggedIn || page.elements.some(offersLogin)))) {
    return { kind: "refused", signal: refusal.signal, status };
  }
  return { kind: "unclear", status };
}

function onlyAccessDenied(text: string): boolean {
  return BLOCK_MARKERS.every((m) => m.signal === "access-denied" || !m.re.test(text));
}

const LOGIN_ADDRESS = /(?<![a-z0-9])(?:log|sign)[-_]?in(?![a-z0-9])/i;

/** A password field, or a link whose host or path names a login. The query is left out: it may name any page. */
function offersLogin(element: OpenPage["elements"][number]): boolean {
  if (element.kind === "input:password") return true;
  if (element.href === undefined) return false;
  const url = URL.parse(element.href);
  return url !== null && LOGIN_ADDRESS.test(`${url.host}${url.pathname}`);
}

/** Attaches block markers to a result object — existing fields are left untouched. */
export function withBlockNotice<T extends Record<string, unknown>>(
  result: T,
  finding: BlockFinding | undefined,
): T | (T & { blocked: true; blockSignal: string; notice: string }) {
  if (!finding) return result;
  return { ...result, blocked: true as const, blockSignal: finding.signal, notice: BLOCK_NOTICE };
}

/** True when the body is empty or whitespace only — a page that needs a browser, not a block. */
export function isEmptyPage(text: string): boolean {
  return text.trim().length === 0;
}

/** Attaches the needs-a-browser notice to a result object — no block marker, existing fields untouched. */
export function withEmptyPageNotice<T extends Record<string, unknown>>(result: T): T & { notice: string } {
  return { ...result, notice: EMPTY_PAGE_NOTICE };
}

/** Attaches the change-the-query notice to a search result with zero hits — no block marker, fields untouched. */
export function withEmptyResultsNotice<T extends Record<string, unknown>>(result: T): T & { notice: string } {
  return { ...result, notice: EMPTY_RESULTS_NOTICE };
}

/**
 * adapters/tools/cron/cron-tool-text.ts
 *
 * The pre-check warning of `cron_create`. One finding is told to two receivers: the user reads it on
 * screen in the display language (`cronToolText`), and the model reads it at the end of the tool result
 * (`create-tool.ts` binds the model's words with `bindCronToolWords` and asks for both).
 *
 * The user's words are in `contracts/copy/<locale>/cron-tool.json`, the model's in the model-copy catalog
 * (`results.cronPrecheck`). Both shapes are the same, so one renderer builds both sentences from one set of
 * findings. They are kept apart so that tidying a screen text does not change what the model reads. The English
 * words are equal except two browser reasons, measured on the model: `browser-site` adds that opening the site in the
 * conversation does not count (T-1946), and `browser-logged-in` adds what the job cannot do because of it (T-2161).
 * `blocked`, `unavailable` and `persistence` end with the same closing sentence: a pre-check is a result, not a
 * promise about the run. Tool names are inserted unchanged.
 */
import { mapLocales, type Locale } from "../../../contracts/config/locale.js";
import { CATALOGS } from "../../../contracts/copy/catalogs.js";
import { fillTemplate } from "../../../core/text/template.js";
import type { CronBlockReason, CronBlockedTool } from "../../../contracts/cron/dry-run.js";

type CronToolWords = {
  checkFailed: string;
  /** The check ran out of its time limit — told apart so the user knows why it did not finish. */
  checkTimedOut: string;
  skipped: string;
  /** The same fact for a change to an existing job ("changed", not "registered"). */
  skippedUpdate: string;
  blocked: string;
  /** One short phrase per refusal reason, shown after the tool name (`bash — <phrase>`). */
  blockReasons: Readonly<Record<CronBlockReason, string>>;
  unavailable: string;
  /** Addresses the job's browser would open that the site's `robots.txt` keeps automated visitors out of (T-1472). */
  robotsDisallowed: string;
  /** Addresses whose `robots.txt` could not be read — told, never passed over as allowed. */
  robotsUnchecked: string;
  /** Sites the user just approved always, and that the steps after them were not checked (T-2162). */
  sitesApproved: string;
  /** Sites the user approved whose approval could not be saved. */
  sitesUnsaved: string;
  persistence: string;
};

/** Binds one set of words. Exported for the model's side, which `create-tool.ts` binds from the catalog. */
export function bindCronToolWords(c: CronToolWords) {
  return {
    checkFailed: c.checkFailed,
    checkTimedOut: c.checkTimedOut,
    skipped: c.skipped,
    skippedUpdate: c.skippedUpdate,
    /** `tools` is the rendered list — see `renderBlockedTools`. */
    blocked: (tools: string): string => fillTemplate(c.blocked, { tools }),
    blockReasons: c.blockReasons,
    unavailable: (tools: string): string => fillTemplate(c.unavailable, { tools }),
    /** `urls` is the rendered list, joined by the caller like `tools`. */
    robotsDisallowed: (urls: string): string => fillTemplate(c.robotsDisallowed, { urls }),
    robotsUnchecked: (urls: string): string => fillTemplate(c.robotsUnchecked, { urls }),
    sitesApproved: (sites: string): string => fillTemplate(c.sitesApproved, { sites }),
    sitesUnsaved: (sites: string): string => fillTemplate(c.sitesUnsaved, { sites }),
    persistence: c.persistence,
  };
}

export type CronToolText = ReturnType<typeof bindCronToolWords>;

/** Each refused tool with its reasons, in one receiver's words — `bash — <reason>, write_file — <reason> · <reason>`. */
export function renderBlockedTools(text: CronToolText, tools: readonly CronBlockedTool[]): string {
  return tools
    .map(({ tool, reasons }) => `${tool} — ${reasons.map((reason) => text.blockReasons[reason]).join(" · ")}`)
    .join(", ");
}

const BY_LOCALE = mapLocales((locale) => bindCronToolWords(CATALOGS[locale].cronTool));

export const cronToolText = (locale: Locale): CronToolText => BY_LOCALE[locale];

/**
 * contracts/cron/dry-run.ts
 *
 * Pre-check port for `cron_create` at registration time.
 *
 * ## Why a port
 *
 * The check needs one LLM call plus a tool policy decision, and both are `app` assets. `cron_create`
 * lives in `adapters`, so it cannot import them directly (layer direction). A narrow contract is placed
 * here and the implementation injected, like `getSessionKey` and `getOrigin` in `CronToolDeps`.
 *
 * ## What it does not guarantee
 *
 * This check only asks whether the instruction uses a tool that policy blocks in the `deferred-owner`
 * context. It cannot rule out the model taking a different approach at actual fire time,
 * depending on the data and conditions then, so the warning text must also state that limit.
 *
 * It sees the instruction **as registered**, and nothing else. An instruction hidden in text the job
 * reads while it runs (a web page, a calendar event written by someone else) does not exist at
 * registration, so no result here vouches for it. That path is guarded where the write happens
 * (`InjectionWritePolicy`) and by the after-the-fact restore, not by this check. The "external text may
 * persist" warning below says the same thing to the user.
 */

/**
 * Why the check saw a tool refused, in words the user can act on. Picked from the refusal's layer and
 * rule by `core/cron/block-reason.ts`; anything it cannot name more precisely is `policy`.
 */
export const CRON_BLOCK_REASONS = [
  "instruction-write",
  "personal",
  "outside-path",
  "scheduled-tool",
  /** The browser would not open the site in a scheduled run — no persistent approval, or an inner address (T-1472). */
  "browser-site",
  /** The job opens the logged-in window, which a scheduled run never opens — no approval changes it (T-2161). */
  "browser-logged-in",
  "policy",
] as const;

export type CronBlockReason = (typeof CRON_BLOCK_REASONS)[number];

/** One refused tool and the distinct reasons it was refused, in `CRON_BLOCK_REASONS` order. */
export type CronBlockedTool = {
  readonly tool: string;
  readonly reasons: readonly CronBlockReason[];
};

/**
 * A site the job's browser would open in the anonymous window once the user approves it always (T-2162). `site` is the
 * host the browser verdict judges; `urls` are the addresses on it the job asked for, each once. Sites are listed once,
 * in the order the job asked for them.
 */
export type CronApprovableSite = { readonly site: string; readonly urls: readonly string[] };

/** What the `robots.txt` lookups found — the two lists of the report, on their own. */
export type CronRobotsReport = {
  readonly robotsDisallowed: readonly string[];
  readonly robotsUnchecked: readonly string[];
};

export type CronDryRunReport =
  /**
   * The check finished. If `blockedTools` is empty, no tool was blocked. A tool counts as blocked when a
   * check reported a refusal for its call (`AttemptInput.onToolDenied`) — the refusal sentence is not read.
   * Entries are sorted by tool name.
   *
   * `unavailableTools` has a **different cause than blocked**: a tool **not registered** in this environment
   * (e.g. no `bash` on Linux without a sandbox, while the skill catalog is visible), so loosening the policy does not fix it. It is required:
   * if an implementation omits it, it cannot be told apart from "nothing to warn" and passes silently.
   *
   * `readsExternalContent` and `writesPersistentLayers` are required for the same reason. The first is true
   * when a tool that returns text written by someone else (`EXTERNAL_TEXT_READ_TOOLS`, derived from the tools' `ingestsExternal` fact) was called
   * and not denied. The second is true when a check denied a write to the personal layer or the instruction
   * layer, through a file tool or `bash` (the files later sessions read as memory or obey as instructions). Together they mean "outside
   * text could be written into files later sessions trust".
   *
   * `robotsDisallowed` and `robotsUnchecked` (T-1472) are the addresses the job's browser would open (a
   * `browser_open` call no check refused) that the site's `robots.txt` asks crawlers to stay out of, and those
   * whose `robots.txt` could not be read. Required for the same reason: an empty list must mean "checked, nothing
   * to tell", never "not looked at".
   *
   * `approvableSites` (T-2162) are the sites refused only because they have no persistent approval: the registration
   * asks the user about each. `otherSiteBlocked` says a `browser-site` refusal had another cause (an address inside
   * the user's computer), which no approval lifts. Both come from the refusal's rule, never from its sentence.
   */
  | {
      readonly ok: true;
      readonly blockedTools: readonly CronBlockedTool[];
      readonly unavailableTools: readonly string[];
      readonly readsExternalContent: boolean;
      readonly writesPersistentLayers: boolean;
      readonly robotsDisallowed: readonly string[];
      readonly robotsUnchecked: readonly string[];
      readonly approvableSites: readonly CronApprovableSite[];
      readonly otherSiteBlocked: boolean;
    }
  /**
   * The check itself failed (provider error, timeout, etc.).
   *
   * **This is not a "pass".** Silence would let users misread it as one, defeating the purpose of
   * this warning, which exists to prevent a "silent failure at fire time".
   *
   * `timedOut` is set only when the check itself ran out of its time limit, so the user is told why
   * instead of a bare "could not run" (a check that reads the web several times can take minutes).
   * `reason` is a free sentence for the log and is never matched. Unlike the fields above, it is
   * optional: when it is missing, the failure is still shown as a failure, never as a pass.
   */
  | { readonly ok: false; readonly reason: string; readonly timedOut?: true };

export interface CronDryRunPort {
  /**
   * Tries the scheduled instruction once in the `deferred-owner` context to observe blocked tools.
   *
   * **Does not block registration**: the result is used only as warning text. Implementations must never
   * throw; they must return `{ok:false}` instead. A failed check must not become a failed registration.
   */
  inspect(input: {
    readonly prompt: string;
    /** Session key the job actually runs under; used for project attribution (usage totals, skill root). */
    readonly sessionKey: string;
  }): Promise<CronDryRunReport>;

  /**
   * The same `robots.txt` lookup `inspect` makes, for the addresses of sites the user approved after it (T-2162).
   * Separate, so nothing is requested from a site before the user allowed it. The same limit applies per call.
   * Implementations must not throw.
   */
  checkRobots(urls: readonly string[]): Promise<CronRobotsReport>;
}

/**
 * Whether a site's `robots.txt` lets an automated visitor fetch `url` (T-1472). `unchecked` when the file could not
 * be read (a server error, no connection, an address the fetch guard refuses) — never read as allowed. The port
 * keeps the app-layer pre-check free of network code; the implementation is `adapters/tools/web/robots-check.ts`.
 * Implementations must not throw.
 */
export type RobotsVerdict = "allowed" | "disallowed" | "unchecked";
export type RobotsCheck = (url: string, signal?: AbortSignal) => Promise<RobotsVerdict>;

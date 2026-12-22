/**
 * adapters/tools/cron/cron-tool-deps.ts
 *
 * What the cron tools (`cron_create`, `cron_update`, `cron_list`, `cron_delete`) and their shared checks
 * (`registration-checks.ts`) receive from the assembly. A file of its own so the tools and the checks
 * depend on these types without depending on each other (no import cycle).
 */
import type { Locale } from "../../../contracts/config/locale.js";
import type { NoticeCallback } from "../../../contracts/execution.js";
import type { CronRegistrar } from "../../../contracts/cron/registrar.js";
import type { CronDeliveryTarget } from "../../../contracts/cron/delivery.js";
import type { CronDryRunPort } from "../../../contracts/cron/dry-run.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import type { ApprovalRequest, ApprovalResult } from "../../../contracts/security/approval.js";
import type { SessionTrust } from "../../../contracts/projects/context.js";
import type { AuthorizeWebAddresses } from "../../../contracts/security/web-grants.js";

/**
 * One fact told to two receivers. `forModel` goes into the tool result and is English for every user —
 * its words are in the model-copy catalog, not the display catalog; `forUser` goes to the screen in the
 * display language.
 */
export type TwoReceiverNotice = { readonly forModel: string; readonly forUser: string };

export type CronToolDeps = {
  readonly registrar: CronRegistrar;
  /**
   * sessionKey of the current run context: the job's **origin** (ownership check and delivery
   * address). Injected as a closure by session-executor.
   */
  readonly getSessionKey: () => string;
  /**
   * The session's trust, read when a tool runs. Only a `live-owner` session lists the whole project's
   * jobs (`visible-jobs.ts`). **Absent means the narrow side** — the session's own jobs — so an assembly
   * that does not pass it (tests, the pre-check) can never widen the list.
   */
  readonly getTrust?: () => SessionTrust;
  /**
   * The conversation (sessionId) a session key is looking at right now, read when a tool runs. Two keys that
   * look at the same conversation are one session to the cron tools: the CLI and the owner's DM can share one
   * (T-942, T-1409), and a job made from either is "this-session" in the other (T-1821). **Absent, or
   * `undefined` for either key, means the keys alone decide** — two unknown conversations are not the same one.
   */
  readonly conversationOf?: (sessionKey: string) => string | undefined;
  /**
   * The origin channel and session that results are delivered to. **A getter, not a snapshot**:
   * the session's channel type is recorded only *after* the tool registry is assembled
   * (`session-executor`), so capturing the value at assembly time would freeze a Telegram job
   * to the local route (`cli`) and send deliveries to the wrong place.
   */
  readonly getOrigin?: () => CronDeliveryTarget;
  /**
   * Pre-registration dry run. If not injected, the check is skipped, so assembly paths that do
   * not know about it (tests, standalone CLI) are not blocked from registering.
   *
   * **Never used to block registration.** The result is appended only as a warning message
   * (a user-confirmed requirement).
   */
  readonly dryRun?: CronDryRunPort;
  /**
   * The notification path shown directly to the user. **A getter**: it is a per-run callback, but
   * this registry is assembled once per session, so capturing the assembly-time value would drop
   * notices from later runs (same as `getOrigin`).
   *
   * Why the tool result alone is not enough: the tool result is a string sent **to the model**,
   * and the model writes the sentence the user sees. If the warning drops out of the model's
   * summary, the user cannot see it. A notice is emitted by the runtime directly to the user, and
   * the CLI renders it in warning color.
   */
  readonly getNotice?: () => NoticeCallback | undefined;
  /**
   * Called right after registration succeeds. If it returns text, that text is sent both to the end
   * of the result string and to `getNotice` (the Gateway's session-mode notice that scheduled jobs
   * stop on restart). If not injected or `undefined`, nothing is appended.
   */
  readonly registrationNotice?: () => TwoReceiverNotice | undefined;
  /** The display language of what goes to `getNotice`. The tool result itself is English for every user. */
  readonly locale: Locale;
  readonly logger?: StructuredLogger;
  /** For deterministic tests. Defaults to `() => new Date()`. */
  readonly now?: () => Date;
  /**
   * The zone the schedule line of the approval window is written in for a job with no zone of its own.
   * Absent means the process's own zone — what the scheduler fires in. Tests pin it.
   */
  readonly timeZone?: string;
  /**
   * The "register without the pre-check?" window. Bound to the session by the assembly and sent straight
   * to the approval port with scope `once` only — never through the grant store. Absent means nothing is
   * asked and the check runs.
   */
  readonly requestApproval?: (request: ApprovalRequest) => Promise<ApprovalResult>;
  /**
   * Asks before an instruction that opens a web address which first appeared after web text was read is saved (spec
   * PM-33, user decision 2026-12-14): a scheduled run opens it with no one to ask. Bound to the session by
   * `registrations.ts`.
   */
  readonly authorizeAddresses?: AuthorizeWebAddresses;
  /**
   * Records that the user approved a site always, for the anonymous window of the project browser (spec PM-30,
   * T-2162). Narrower than the grant store on purpose: a cron tool can write no other approval. Absent (no browser in
   * this environment): the registration asks about no site.
   */
  readonly approveSiteAlways?: (target: { readonly site: string; readonly domain: boolean }) => { readonly ok: boolean };
};

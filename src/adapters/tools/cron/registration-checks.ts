/**
 * adapters/tools/cron/registration-checks.ts
 *
 * The checks an instruction goes through before it becomes (or replaces) a job's prompt, shared by
 * `cron_create` and `cron_update` so the two tools cannot drift apart. The order they run in is written in
 * `create-tool.ts`'s header table; `cron_update` follows the same order, and only when the instruction
 * changes.
 *
 * ## Asking for the sites a job needs (T-2162, spec PM-30)
 *
 * A scheduled run opens only sites with a persistent approval, and nobody is there to ask. So after the pre-check
 * (`dryRunNotice`) each site it reported as refused only for that is asked about, one window per site, lasting scopes
 * only. The job is saved before any window opens and no answer undoes it.
 * - "No" leaves that site blocked and the next one is asked; no answer, no way to ask, or a stopped run ends the asking.
 * - Only an approval that was **saved** counts: it leaves the blocked warning, its addresses get the `robots.txt`
 *   lookup, and the user is told that the steps behind the site were not checked. The check is not run again.
 * - Asked only where a lasting approval may be offered (`persistentGrant`); bypass is not looked at, so it skips
 *   nothing (PM-26).
 *
 * ## A one-shot job waits for these checks (T-2180)
 *
 * "In one minute" comes while the pre-check runs or a site window is open, and a one-shot job refused then has no later
 * occurrence for the approval to help. So `dryRunNotice` holds the job (`CronRegistrar.holdOneShot`) from the save
 * until the last answer, whatever the answers are. A throw or a stopped run releases it too.
 */
import { MODEL_COPY } from "../../../contracts/model-copy/catalog.js";
import { ONCE_ONLY_CHOICES, type ApprovalResult } from "../../../contracts/security/approval.js";
import type { CronApprovableSite, CronBlockedTool, CronDryRunReport, CronRobotsReport } from "../../../contracts/cron/dry-run.js";
import type { BrowserSiteGrant } from "../../../contracts/security/browser-grants.js";
import { approvalLine, approvalSite, approvalValue } from "../../../core/security/approval-display.js";
import { grantCovers } from "../../../core/security/browser-access.js";
import { domainCandidate } from "../../../core/security/browser-site.js";
import { trustCapabilities } from "../../../core/security/trust-capabilities.js";
import { scanUntrustedContent, wrapUntrustedContent } from "../../../core/security/untrusted-content-scanner.js";
import { bindCronToolWords, cronToolText, renderBlockedTools, type CronToolText } from "./cron-tool-text.js";
import type { CronToolDeps, TwoReceiverNotice } from "./cron-tool-deps.js";
import { errorMessage } from "../../../contracts/errors.js";
import { addressesInInstruction } from "../../../core/security/web-address.js";
import { WEB_APPROVAL_UNSAVED, notScheduledText } from "../web-address-refusal.js";

/** The pre-check warnings as the model reads them (`results.cronPrecheck`). */
const CRON_TOOL_MODEL_TEXT: CronToolText = bindCronToolWords(MODEL_COPY.results.cronPrecheck);
type CheckDeps = Pick<
  CronToolDeps,
  "registrar" | "logger" | "dryRun" | "requestApproval" | "locale" | "authorizeAddresses" | "getTrust" | "approveSiteAlways"
>;
/** The call the checks run for: which tool asks, the job it saved, and the run's abort signal. */
type CheckedCall = {
  readonly toolName: "cron_create" | "cron_update";
  readonly jobId: string;
  readonly signal: AbortSignal;
};

/**
 * Check 1: the injection scan of an instruction. `high` refuses it (`undefined`); a lower finding wraps it as
 * untrusted; a clean instruction is kept as it is.
 */
export function scanInstruction(deps: CheckDeps, prompt: string): string | undefined {
  const scan = scanUntrustedContent(prompt);
  if (scan.detected && scan.severity === "high") {
    deps.logger?.warn("cron.tool.blocked", {
      signatureIds: scan.findings.map((f) => f.signatureId),
    });
    return undefined;
  }
  return scan.detected && scan.findings ? wrapUntrustedContent(prompt, scan.findings) : prompt;
}

/** What the model reads when check 1 refuses an instruction. */
export const INJECTION_REFUSED =
  "❌ Schedule refused: a suspected injection pattern was detected in the scheduled message.";

/**
 * Check 1a: the web addresses in an instruction (spec PM-33). Asked by the same verdict as `web_fetch`, before anything
 * else opens the address or saves it: the pre-check runs the instruction for real, and the job would open it on every
 * run. `refusal` is what the model reads; nothing may be saved then. `notice` goes into the result.
 */
export async function authorizeInstructionAddresses(
  deps: CheckDeps,
  toolName: "cron_create" | "cron_update",
  prompt: string,
): Promise<{ readonly refusal?: string; readonly notice?: string }> {
  const uses = deps.authorizeAddresses === undefined ? [] : addressesInInstruction(prompt);
  if (deps.authorizeAddresses === undefined || uses.length === 0) return {};
  const outcome = await deps.authorizeAddresses({ toolName, uses, forSchedule: true });
  if (outcome.ok) return outcome.unsaved ? { notice: WEB_APPROVAL_UNSAVED } : {};
  deps.logger?.info("cron.tool.web_address_refused", { toolName, reason: outcome.reason });
  return { refusal: notScheduledText(outcome) };
}

/**
 * The model's short name, or undefined when it must be derived from the instruction instead.
 *
 * The name comes back into the model's context in the header of every delivered result, so it gets the
 * same scan as the instruction. Any finding drops it rather than refusing the job: a name is only a
 * label, and the derived one comes from an instruction that already passed the scan.
 */
export function acceptedName(deps: CheckDeps, name: string | undefined): string | undefined {
  if (name === undefined) return undefined;
  const scan = scanUntrustedContent(name);
  if (!scan.detected) return name;
  deps.logger?.warn("cron.tool.name_ignored", {
    signatureIds: scan.findings.map((f) => f.signatureId),
  });
  return undefined;
}

/**
 * Check 2: the "register without the pre-check?" window. True only when the user answered `once`.
 * No check port means there is nothing to skip, so nothing is asked and no warning is made.
 * A window that cannot be shown (no way to ask, `unavailable`, a throw) returns false: the check runs,
 * which is what happened before this question existed.
 */
export async function confirmSkipDryRun(
  deps: CheckDeps,
  toolName: "cron_create" | "cron_update",
  detail: { project: string; schedule: string; watch?: readonly string[]; prompt: string },
): Promise<boolean> {
  const request = deps.requestApproval;
  if (!deps.dryRun || !request) return false;
  let answer: ApprovalResult | "error";
  try {
    answer = await request({
      kind: "cron",
      toolName,
      mode: "write",
      cron: {
        // Shown written out (T-2039); the job is saved with the text as the model gave it.
        project: approvalLine(detail.project),
        schedule: approvalLine(detail.schedule),
        ...(detail.watch !== undefined ? { watch: detail.watch.map(approvalLine) } : {}),
        prompt: approvalValue(detail.prompt),
        purpose: "skip-dry-run",
        ...(toolName === "cron_update" ? { action: "update" as const } : {}),
      },
      scopes: ONCE_ONLY_CHOICES,
    });
  } catch (error) {
    deps.logger?.warn("cron.dry_run.choice_failed", { error: errorMessage(error) });
    answer = "error";
  }
  return answer === "once";
}

/**
 * Told to both receivers when the user chose to go ahead without the check. A change to an existing job
 * has its own words: "registered" would be wrong for it.
 */
export function skippedNotice(deps: CheckDeps, action: "create" | "update" = "create"): TwoReceiverNotice {
  deps.logger?.info("cron.dry_run.skipped", {});
  const user = cronToolText(deps.locale);
  return action === "update"
    ? { forModel: CRON_TOOL_MODEL_TEXT.skippedUpdate, forUser: user.skippedUpdate }
    : { forModel: CRON_TOOL_MODEL_TEXT.skipped, forUser: user.skipped };
}

/** What the user's answers left: the sites now approved for good, and those whose approval could not be saved. */
type SiteAnswers = { readonly approved: readonly CronApprovableSite[]; readonly unsaved: readonly string[] };

/** Asks about each site the pre-check found lacking only a persistent approval, and records the yes answers. */
async function askForSites(deps: CheckDeps, call: CheckedCall, sites: readonly CronApprovableSite[]): Promise<SiteAnswers> {
  const approved: CronApprovableSite[] = [];
  const unsaved: string[] = [];
  const { requestApproval, approveSiteAlways } = deps;
  const trust = deps.getTrust?.().trust;
  if (!requestApproval || !approveSiteAlways || trust === undefined || !trustCapabilities(trust).persistentGrant) {
    return { approved, unsaved };
  }
  const saved: BrowserSiteGrant[] = [];
  for (const entry of sites) {
    const { site } = entry;
    // An earlier "whole domain" answer can already cover this one.
    if (saved.some((grant) => grantCovers(grant, site, "anonymous"))) {
      approved.push(entry);
      continue;
    }
    if (call.signal.aborted) break;
    const domain = domainCandidate(site);
    let answer: ApprovalResult;
    try {
      answer = await requestApproval({
        kind: "browser",
        toolName: call.toolName,
        mode: "read",
        scopes: domain === null ? ["persistent"] : ["persistent", "persistent-domain"],
        browser: {
          site: approvalSite(site),
          window: "anonymous",
          ...(domain !== null ? { domain: approvalSite(domain) } : {}),
          purpose: "schedule",
        },
      });
    } catch (error) {
      deps.logger?.warn("cron.site_approval.failed", { error: errorMessage(error) });
      break;
    }
    // The site is not logged, like the other site approvals.
    deps.logger?.info("cron.site_approval.answered", { toolName: call.toolName, answer });
    if (answer === "unanswered" || answer === "unavailable") break;
    const target =
      answer === "persistent"
        ? { site, domain: false }
        : answer === "persistent-domain" && domain !== null
          ? { site: domain, domain: true }
          : undefined;
    if (target === undefined) continue;
    if (saveSiteApproval(deps, approveSiteAlways, target)) {
      saved.push({ ...target, window: "anonymous" });
      approved.push(entry);
    } else unsaved.push(site);
  }
  return { approved, unsaved };
}

/** A store that throws counts as one that could not save: the job is already registered, so nothing may fail here. */
function saveSiteApproval(
  deps: CheckDeps,
  approve: NonNullable<CheckDeps["approveSiteAlways"]>,
  target: { readonly site: string; readonly domain: boolean },
): boolean {
  try {
    return approve(target).ok;
  } catch (error) {
    deps.logger?.warn("cron.site_approval.save_threw", { error: errorMessage(error) });
    return false;
  }
}

/** The `robots.txt` lookup of the approved sites' addresses. A port that throws counts as unchecked, not as allowed. */
async function robotsOfApproved(deps: CheckDeps, approved: readonly CronApprovableSite[]): Promise<CronRobotsReport> {
  const urls = approved.flatMap((entry) => entry.urls);
  if (!deps.dryRun || urls.length === 0) return { robotsDisallowed: [], robotsUnchecked: [] };
  try {
    return await deps.dryRun.checkRobots(urls);
  } catch (error) {
    deps.logger?.warn("cron.tool.robots_threw", { error: errorMessage(error) });
    return { robotsDisallowed: [], robotsUnchecked: urls };
  }
}

/** The refused tools without the site reason, which every site behind it no longer has. */
function withoutSiteReason(tools: readonly CronBlockedTool[]): CronBlockedTool[] {
  return tools
    .map(({ tool, reasons }) => ({ tool, reasons: reasons.filter((reason) => reason !== "browser-site") }))
    .filter(({ reasons }) => reasons.length > 0);
}

/**
 * Check 3: turns the dry run result into a warning message. Called **after saving**: even if the
 * check is slow or fails, the save itself must already be complete (availability NFR).
 *
 * Why a check failure is not silenced: the purpose of this warning is to prevent "silent failure
 * at fire time". If a check failure were silent, the user would take it as a pass, which reverses
 * the purpose.
 *
 * Between the check and the message, the user is asked about the sites that lack only a persistent approval (the
 * file header), and the message says what the answers left.
 *
 * Call it with no `await` since the save: the one-shot job is held from the first line on (the file header).
 */
export async function dryRunNotice(
  deps: CheckDeps,
  prompt: string,
  sessionKey: string,
  call: CheckedCall,
): Promise<TwoReceiverNotice | undefined> {
  if (!deps.dryRun) return undefined;
  const release = deps.registrar.holdOneShot(call.jobId);
  // The pre-check does not see the run's signal, so a stopped run releases the job without waiting for it.
  call.signal.addEventListener("abort", release, { once: true });
  if (call.signal.aborted) release();
  try {
    return await checkAndAsk(deps, deps.dryRun, prompt, sessionKey, call);
  } finally {
    call.signal.removeEventListener("abort", release);
    release();
  }
}

/** The pre-check, the site questions and the message of `dryRunNotice`. */
async function checkAndAsk(
  deps: CheckDeps,
  dryRun: NonNullable<CheckDeps["dryRun"]>,
  prompt: string,
  sessionKey: string,
  call: CheckedCall,
): Promise<TwoReceiverNotice | undefined> {
  // The port contract says it does not throw; this adds one more guard, because an implementation
  // that breaks it would also lose the already-completed save's result text (job id, next run).
  let report: CronDryRunReport;
  try {
    report = await dryRun.inspect({ prompt, sessionKey });
  } catch (err) {
    deps.logger?.warn("cron.tool.dry_run_threw", {
      error: errorMessage(err),
    });
    report = { ok: false, reason: "dry run threw" };
  }
  const sites = report.ok ? report.approvableSites : [];
  const { approved, unsaved } = await askForSites(deps, call, sites);
  const robots = await robotsOfApproved(deps, approved);
  const siteReasonGone = report.ok && approved.length > 0 && approved.length === sites.length && !report.otherSiteBlocked;
  // One sentence per finding, built twice from the same findings.
  const render = (text: CronToolText): string => {
    if (!report.ok) return report.timedOut ? text.checkTimedOut : text.checkFailed;
    const lines: string[] = [];
    const blockedTools = siteReasonGone ? withoutSiteReason(report.blockedTools) : report.blockedTools;
    if (blockedTools.length > 0) lines.push(text.blocked(renderBlockedTools(text, blockedTools)));
    if (approved.length > 0) lines.push(text.sitesApproved(approved.map(({ site }) => site).join(", ")));
    if (unsaved.length > 0) lines.push(text.sitesUnsaved(unsaved.join(", ")));
    // A different cause from a blocked tool: this is an **environment** problem that relaxing the policy
    // cannot fix, so the remedy differs (do not use the skill, or change the environment).
    if (report.unavailableTools.length > 0) lines.push(text.unavailable(report.unavailableTools.join(", ")));
    // Both facts together are the path outside text takes into files later sessions trust. Either alone adds
    // nothing: a write attempt already shows up as a blocked tool, and a job that only reads is ordinary.
    if (report.readsExternalContent && report.writesPersistentLayers) lines.push(text.persistence);
    // The site asks automated visitors to stay out (T-1472): the job is already registered, so the user decides
    // whether to keep it — the model's sentence tells it to ask and how to delete.
    const disallowed = [...new Set([...report.robotsDisallowed, ...robots.robotsDisallowed])];
    const unchecked = [...new Set([...report.robotsUnchecked, ...robots.robotsUnchecked])];
    if (disallowed.length > 0) lines.push(text.robotsDisallowed(disallowed.join(", ")));
    if (unchecked.length > 0) lines.push(text.robotsUnchecked(unchecked.join(", ")));
    return lines.join("\n");
  };
  const forUser = render(cronToolText(deps.locale));
  return forUser ? { forModel: render(CRON_TOOL_MODEL_TEXT), forUser } : undefined;
}

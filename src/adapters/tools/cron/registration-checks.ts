/**
 * adapters/tools/cron/registration-checks.ts
 *
 * The checks an instruction goes through before it becomes (or replaces) a job's prompt, shared by
 * `cron_create` and `cron_update` so the two tools cannot drift apart. The order they run in is written in
 * `create-tool.ts`'s header table; `cron_update` follows the same order, and only when the instruction
 * changes.
 */
import { MODEL_COPY } from "../../../contracts/model-copy/catalog.js";
import { ONCE_ONLY_CHOICES, type ApprovalResult } from "../../../contracts/security/approval.js";
import type { CronDryRunReport } from "../../../contracts/cron/dry-run.js";
import { approvalLine, approvalValue } from "../../../core/security/approval-display.js";
import { scanUntrustedContent, wrapUntrustedContent } from "../../../core/security/untrusted-content-scanner.js";
import { bindCronToolWords, cronToolText, renderBlockedTools, type CronToolText } from "./cron-tool-text.js";
import type { CronToolDeps, TwoReceiverNotice } from "./cron-tool-deps.js";
import { errorMessage } from "../../../contracts/errors.js";
import { addressesInInstruction } from "../../../core/security/web-address.js";
import { WEB_APPROVAL_UNSAVED, notScheduledText } from "../web-address-refusal.js";

/** The pre-check warnings as the model reads them (`results.cronPrecheck`). */
const CRON_TOOL_MODEL_TEXT: CronToolText = bindCronToolWords(MODEL_COPY.results.cronPrecheck);
type CheckDeps = Pick<CronToolDeps, "logger" | "dryRun" | "requestApproval" | "locale" | "authorizeAddresses">;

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

/**
 * Check 3: turns the dry run result into a warning message. Called **after saving**: even if the
 * check is slow or fails, the save itself must already be complete (availability NFR).
 *
 * Why a check failure is not silenced: the purpose of this warning is to prevent "silent failure
 * at fire time". If a check failure were silent, the user would take it as a pass, which reverses
 * the purpose.
 */
export async function dryRunNotice(
  deps: CheckDeps,
  prompt: string,
  sessionKey: string,
): Promise<TwoReceiverNotice | undefined> {
  if (!deps.dryRun) return undefined;
  // The port contract says it does not throw; this adds one more guard, because an implementation
  // that breaks it would also lose the already-completed save's result text (job id, next run).
  let report: CronDryRunReport;
  try {
    report = await deps.dryRun.inspect({ prompt, sessionKey });
  } catch (err) {
    deps.logger?.warn("cron.tool.dry_run_threw", {
      error: errorMessage(err),
    });
    report = { ok: false, reason: "dry run threw" };
  }
  // One sentence per finding, built twice from the same findings.
  const render = (text: CronToolText): string => {
    if (!report.ok) return report.timedOut ? text.checkTimedOut : text.checkFailed;
    const lines: string[] = [];
    if (report.blockedTools.length > 0) lines.push(text.blocked(renderBlockedTools(text, report.blockedTools)));
    // A different cause from a blocked tool: this is an **environment** problem that relaxing the policy
    // cannot fix, so the remedy differs (do not use the skill, or change the environment).
    if (report.unavailableTools.length > 0) lines.push(text.unavailable(report.unavailableTools.join(", ")));
    // Both facts together are the path outside text takes into files later sessions trust. Either alone adds
    // nothing: a write attempt already shows up as a blocked tool, and a job that only reads is ordinary.
    if (report.readsExternalContent && report.writesPersistentLayers) lines.push(text.persistence);
    // The site asks automated visitors to stay out (T-1472): the job is already registered, so the user decides
    // whether to keep it — the model's sentence tells it to ask and how to delete.
    if (report.robotsDisallowed.length > 0) lines.push(text.robotsDisallowed(report.robotsDisallowed.join(", ")));
    if (report.robotsUnchecked.length > 0) lines.push(text.robotsUnchecked(report.robotsUnchecked.join(", ")));
    return lines.join("\n");
  };
  const forUser = render(cronToolText(deps.locale));
  return forUser ? { forModel: render(CRON_TOOL_MODEL_TEXT), forUser } : undefined;
}

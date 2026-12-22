/**
 * app/cron/dry-run.ts
 *
 * `CronDryRunPort` implementation — runs the scheduled instruction once under the same trust
 * coordinates as cron, and collects the tools a check refused.
 *
 * ## Why the instruction is actually run
 *
 * The instruction is natural language. Which tool to use is decided by the model at that moment,
 * so static analysis cannot tell. Running it once is the only honest answer, and the NFR allows
 * that delay (one LLM call at registration) — accuracy over speed.
 *
 * ## Why the tools are not executed
 *
 * The tool **list** matches a real session, but `ProbeToolRegistry` blocks execution. The policy
 * decision runs before registry delegation, and tools that refuse by themselves (the bash path gate)
 * run only their checks in a probe, so refusals are still observed; only the side effect of
 * the instruction actually running at registration is removed. Emptying the list as well would
 * stop the model from calling any tool, so nothing would look blocked and the check would pass falsely.
 *
 * ## How refusals are read
 *
 * Every check reports its refusal as a structure — layer and path rule — through `onToolDenied`, before
 * the refusal sentence reaches `onToolResult`. The sentence is never parsed: a tool counts as blocked
 * because a check said so, and `core/cron/block-reason.ts` reads why. On the claudecode path the refusal
 * comes from the MCP server under a different call id than the CLI stream's, so a refusal whose id is
 * unknown is matched to a call with the same name and input (`matchCall`).
 *
 * ## robots.txt (T-1472)
 *
 * The addresses the job's browser would open are the `browser_open` calls no check refused (the browser's own
 * verdict refuses a site without a persistent approval). After the run, each distinct address — at most
 * `MAX_ROBOTS_CHECKS` — is checked once against its site's `robots.txt` through the injected `robots` port. This
 * is the only time sponge looks at it: a job's runs do not check again. A check that cannot read the file, or
 * throws, lists the address as unchecked — never as allowed.
 *
 * ## Sites the user could approve (T-2162)
 *
 * A `browser_open` refused with the rule `scheduled-not-persistent` would open once the site is approved always, so
 * its site is reported (`approvableSites`) and the registration asks about it. This check only reports: it asks
 * nothing and requests nothing from such a site. The addresses of the sites the user then allows come back through
 * `checkRobots`, the same lookup as above.
 *
 * ## Why a dedicated session key is used
 *
 * If the check run joined the job's real session, its transcript and registry cache would be
 * polluted. It inherits only the project and separates the rest, following the same pattern as
 * the distillation service: maintenance work runs outside the conversation session.
 */
import { randomUUID } from "node:crypto";
import {
  CRON_BLOCK_REASONS,
  type RobotsCheck,
  type RobotsVerdict,
  type CronRobotsReport,
  type CronBlockReason,
  type CronBlockedTool,
  type CronDryRunPort,
  type CronDryRunReport,
} from "../../contracts/cron/dry-run.js";
import type { AttemptExecutor } from "../../contracts/execution.js";
import { bashCommandOf } from "../../core/tools/bash-command.js";
import { blockReasonOf, isPersistentLayerWrite } from "../../core/cron/block-reason.js";
import { checkBrowserUrl } from "../../core/security/browser-url.js";
import { isExternalTextReadTool } from "../security/tool-capability-tables.js";
import {
  storeSessionKey,
  normalizeStoreSessionKey,
} from "../../core/routing/session-key.js";
import { describeSessionKey } from "../../core/routing/session-key-view.js";
import { CRON_SESSION_TRUST } from "../../core/routing/session-trust.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import { errorMessage } from "../../contracts/errors.js";
import { awakeTimeoutSignal, type AwakeTimer } from "../../platform/clock/wake-signal.js";
import { stableKey } from "../../core/tools/tool-input-key.js";

/** Suffix that separates the check run from the real job session. */
const DRY_RUN_SESSION_REST = "cron:dry-run";
/**
 * Web tools really run during the check (a search takes 15–23 s), so an instruction that searches a few
 * times needs minutes; a check that runs out of time reports `timedOut` instead of a bare failure. The limit
 * counts awake time (T-1564): it bounds the model's run, not the user's wait, so a check the Mac slept
 * through is not reported as out of time the instant it wakes.
 */
const DRY_RUN_TIMEOUT_MS = 180_000;
/** The most addresses one check looks up `robots.txt` for — each is one outside request at registration. */
export const MAX_ROBOTS_CHECKS = 10;

type CheckModel = { readonly provider: string; readonly model: string };

export type CronDryRunOptions = {
  /**
   * **A getter.** The check must use a session executor with the tool registry attached (without a
   * registry, no policy denial can happen, so the check always reports nothing blocked). That executor
   * is built after this port because of assembly order.
   */
  readonly executor: () => AttemptExecutor | undefined;
  /**
   * The model for the check, asked for each check: the default model can change while the Gateway runs.
   * If unknown, the check is not run and is reported as a failure (it does not stay silent).
   */
  readonly resolveModel: () => CheckModel | undefined | Promise<CheckModel | undefined>;
  /**
   * Reads a site's `robots.txt` for an address the job's browser would open. Required, so an assembly that
   * forgets it does not compile — a missing check would read as "nothing to tell".
   */
  readonly robots: RobotsCheck;
  readonly logger?: StructuredLogger;
  /** For test determinism. Signal for the default `DRY_RUN_TIMEOUT_MS` timeout. */
  readonly signal?: () => AbortSignal;
  /** What the default time limit counts — the gateway's wake signal. Absent: wall time. */
  readonly timer?: AwakeTimer;
};

export function createCronDryRun(options: CronDryRunOptions): CronDryRunPort {
  return {
    checkRobots: (urls) => lookUpRobots(options, urls),
    async inspect({ prompt, sessionKey }): Promise<CronDryRunReport> {
      const executor = options.executor();
      const modelRef = await options.resolveModel();
      if (!executor || !modelRef) {
        options.logger?.warn("cron.dry_run.failed", { reason: "executor_unavailable" });
        return { ok: false, reason: "The executor or the model for the check is not ready." };
      }

      // Always a store key of the job's project (an attempt takes nothing else); a key outside the `project:`
      // namespace reads as the default project's, as everywhere else.
      const dryRunKey = storeSessionKey({
        projectId: describeSessionKey(normalizeStoreSessionKey(sessionKey)).projectId,
        rest: DRY_RUN_SESSION_REST,
      });

      /** Calls seen so far, by toolUseId — the name, the input as a match key, and whether a check refused it. */
      const calls = new Map<string, { name: string; inputKey: string; denied: boolean; settled: boolean; openUrl?: string }>();
      /** Refusals whose call has not shown up yet (claudecode: the MCP server may report before the stream). */
      const unmatchedDenials: { name: string; inputKey: string }[] = [];
      /** Refused tool → the distinct reasons. */
      const blocked = new Map<string, Set<CronBlockReason>>();
      /** Tool the model expects but this environment does not register — distinct from being blocked. */
      const unavailable = new Set<string>();
      /** An external-text tool call was not denied, so its text would reach the job at fire time. */
      let readsExternalContent = false;
      /** A check denied a write to the personal or instruction layer. */
      let writesPersistentLayers = false;
      /** Site → its addresses, refused only for want of a persistent approval. A `Map` keeps the order they came in. */
      const approvable = new Map<string, Set<string>>();
      /** A site refusal that no approval lifts. */
      let otherSiteBlocked = false;

      /**
       * The call a refusal belongs to: its own id when known, else the first unsettled, unrefused call with
       * the same name and input. By input, not by order: parallel calls of one tool would otherwise swap.
       */
      const matchCall = (id: string, name: string, inputKey: string): string | undefined => {
        if (calls.has(id)) return id;
        for (const [callId, call] of calls) {
          if (!call.settled && !call.denied && call.name === name && call.inputKey === inputKey) return callId;
        }
        return undefined;
      };

      // Without a timer (tests, assemblies without a wake signal) the limit is wall time, as before. The awake
      // signal aborts with the reason text `AbortSignal.timeout` gives, so a check out of time reads the same.
      const limit = options.signal
        ? { signal: options.signal(), cancel: () => {} }
        : options.timer
          ? awakeTimeoutSignal(options.timer, DRY_RUN_TIMEOUT_MS, "The operation was aborted due to timeout")
          : { signal: AbortSignal.timeout(DRY_RUN_TIMEOUT_MS), cancel: () => {} };
      const abortSignal = limit.signal;
      try {
        await executor({
          runId: `cron-dry-run-${randomUUID()}`,
          sessionId: dryRunKey,
          attempt: 1,
          provider: modelRef.provider,
          model: modelRef.model,
          history: [],
          turn: prompt,
          sessionKey: dryRunKey,
          abortSignal,
          // The same constant a real cron run gets — if the two diverged, the check would inspect a
          // different world and could pass while firing is blocked, or the reverse.
          sessionTrust: CRON_SESSION_TRUST,
          // The tool list is shown as-is, but **nothing is executed** — side effects from the check would
          // mean scheduling alone runs the instruction once.
          probeTools: true,
          onProbeUnavailable: (names) => {
            for (const name of names) unavailable.add(name);
          },
          onToolCall: (toolUseId, toolName, args) => {
            const inputKey = stableKey(args);
            const early = unmatchedDenials.findIndex((d) => d.name === toolName && d.inputKey === inputKey);
            if (early !== -1) unmatchedDenials.splice(early, 1);
            const openUrl = browserOpenUrl(toolName, args);
            calls.set(toolUseId, {
              name: toolName,
              inputKey,
              denied: early !== -1,
              settled: false,
              ...(openUrl !== undefined ? { openUrl } : {}),
            });
            const command = bashCommandOf(toolName, args);
            // Every call, refused or not, so a log tells "the model never called the write" apart from
            // "it called it and the check missed it". Only the bash command, as a real run's log shows it.
            options.logger?.info("cron.dry_run.call", command === undefined ? { tool: toolName } : { tool: toolName, command });
          },
          onToolDenied: (call, denial) => {
            // Tool policy and the bash path gate are separate layers, but to the user both
            // mean "this job cannot use that tool". Cron has no one to approve, so a command that
            // needs approval for an outside path is refused too, and counts here.
            const reasons = blocked.get(call.name) ?? new Set<CronBlockReason>();
            const reason = blockReasonOf(denial);
            reasons.add(reason);
            blocked.set(call.name, reasons);
            if (isPersistentLayerWrite(denial)) writesPersistentLayers = true;
            if (reason === "browser-site") {
              const url = denial.rule === "scheduled-not-persistent" ? browserOpenUrl(call.name, call.input) : undefined;
              const address = url === undefined ? undefined : checkBrowserUrl(url);
              if (url !== undefined && address?.ok) {
                approvable.set(address.host, (approvable.get(address.host) ?? new Set<string>()).add(url));
              } else otherSiteBlocked = true;
            }
            const inputKey = stableKey(call.input);
            const matched = matchCall(call.id, call.name, inputKey);
            const seen = matched === undefined ? undefined : calls.get(matched);
            if (seen) seen.denied = true;
            else unmatchedDenials.push({ name: call.name, inputKey });
          },
          onToolResult: (toolUseId) => {
            const call = calls.get(toolUseId);
            // Only marks the call as answered; the signals are judged once, after the check ends.
            if (call) call.settled = true;
          },
        });
      } catch (err) {
        const reason = errorMessage(err);
        // Judged from the signal this check created, not from the thrown error: providers throw a bare
        // abort error with no cause, and a message containing "timeout" may come from anything.
        if (ranOutOfTime(abortSignal)) {
          options.logger?.warn("cron.dry_run.failed", { reason, timedOut: true });
          return { ok: false, reason, timedOut: true };
        }
        options.logger?.warn("cron.dry_run.failed", { reason });
        return { ok: false, reason };
      } finally {
        // The limit guards the run only; the robots lookups below bound themselves.
        limit.cancel();
      }

      // A call no check refused counts as one that would run — also when its result never arrived (the
      // stream ended first), so the warning does not drop silently. A refusal is only known from `onToolDenied`.
      const openUrls: string[] = [];
      for (const call of calls.values()) {
        if (call.denied) continue;
        if (isExternalTextReadTool(call.name)) readsExternalContent = true;
        if (call.openUrl !== undefined && !openUrls.includes(call.openUrl)) openUrls.push(call.openUrl);
      }
      const robots = await lookUpRobots(options, openUrls);

      const blockedTools: CronBlockedTool[] = [...blocked.keys()].sort().map((tool) => ({
        tool,
        reasons: CRON_BLOCK_REASONS.filter((reason) => blocked.get(tool)?.has(reason) === true),
      }));
      const unavailableTools = [...unavailable].sort();
      options.logger?.info("cron.dry_run.done", {
        blockedCount: blockedTools.length,
        unavailableCount: unavailableTools.length,
        readsExternalContent,
        writesPersistentLayers,
      });
      return {
        ok: true,
        blockedTools,
        unavailableTools,
        readsExternalContent,
        writesPersistentLayers,
        ...robots,
        approvableSites: [...approvable].map(([site, urls]) => ({ site, urls: [...urls] })),
        otherSiteBlocked,
      };
    },
  };
}

/** Looks up `robots.txt` for the first `MAX_ROBOTS_CHECKS` of `urls`, which the caller made distinct. */
async function lookUpRobots(
  options: Pick<CronDryRunOptions, "robots" | "logger">,
  urls: readonly string[],
): Promise<CronRobotsReport> {
  const robotsDisallowed: string[] = [];
  const robotsUnchecked: string[] = [];
  const looked = urls.slice(0, MAX_ROBOTS_CHECKS);
  for (const url of looked) {
    const verdict = await checkRobots(options.robots, url, options.logger);
    if (verdict === "disallowed") robotsDisallowed.push(url);
    else if (verdict === "unchecked") robotsUnchecked.push(url);
  }
  // A log of its own, only when the job's browser would open something: the completion log's fields stay as
  // they were for every check that never touches the browser.
  if (looked.length > 0) {
    options.logger?.info("cron.dry_run.robots", {
      checked: looked.length,
      disallowed: robotsDisallowed.length,
      unchecked: robotsUnchecked.length,
    });
  }
  return { robotsDisallowed, robotsUnchecked };
}

/** The address a `browser_open` call asks for, or undefined for any other call or an input without one. */
function browserOpenUrl(toolName: string, args: unknown): string | undefined {
  if (toolName !== "browser_open" || typeof args !== "object" || args === null || !("url" in args)) return undefined;
  return typeof args.url === "string" ? args.url : undefined;
}

/** One `robots.txt` lookup; a port that breaks its no-throw contract counts as unchecked, not as allowed. */
async function checkRobots(robots: RobotsCheck, url: string, logger: StructuredLogger | undefined): Promise<RobotsVerdict> {
  try {
    return await robots(url);
  } catch (err) {
    logger?.warn("cron.dry_run.robots_threw", { error: errorMessage(err) });
    return "unchecked";
  }
}

/** Whether the check's signal ended because its time limit passed (`awakeTimeoutSignal` and `AbortSignal.timeout` set this reason). */
function ranOutOfTime(signal: AbortSignal): boolean {
  if (!signal.aborted) return false;
  const reason: unknown = signal.reason;
  return reason instanceof Error && reason.name === "TimeoutError";
}


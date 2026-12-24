/**
 * adapters/tools/cron/create-tool.ts
 *
 * `cron_create` — the model schedules a message to itself. Shared by all providers (via MCP).
 *
 * Replaces the claudecode native `CronCreate` mirror (`executor.ts`). The mirror was unreachable
 * code, blocked by the tool isolation denylist (#115).
 *
 * **Why the injection scan stays**: `prompt` is later re-injected into the pipeline as a new
 * message, detached in time from the turn that made this tool_use. Even if the caller (the model)
 * is trusted, an injection slipped in through an earlier turn cannot be ruled out, so this path
 * is treated as new external input.
 *
 * ## The checks a registration goes through, in order
 *
 * | # | Check | Where | Effect |
 * |---|---|---|---|
 * | 1 | Injection scan of the instruction (`scanUntrustedContent`) | before anything is saved | `high` refuses the registration; lower findings wrap the text as untrusted |
 * | 1a | Web addresses in the instruction (`authorizeInstructionAddresses`, spec PM-33) | before the window, the save and the pre-check, all of which lead to the address being opened | anything but a yes refuses the registration |
 * | 2 | "Register without the pre-check?" window (`confirmSkipDryRun`) | before saving | only `once` skips check 3; any other outcome runs it |
 * | 2a | Past-time recheck of a one-shot (`recheckOneShotTime`) | right before saving, window or not | a time that went by while the window was open refuses the registration with the same text as a past time at parse |
 * | — | Registration (`registrar.addJob`) | — | the job exists from here on |
 * | 3 | Pre-check warning (`dryRunNotice`) | **after** registering | warns only, never blocks: blocked tools, unavailable tools, and "outside text could persist" |
 * | 3a | "Always allow this site?" windows, inside check 3 (`registration-checks.ts` header, spec PM-30) | after registering | a yes records a lasting browser approval; no answer undoes the registration |
 *
 * A one-shot job does not fire until check 3 is over (`registration-checks.ts` header, T-2180).
 *
 * Check 3 comes last so a slow or failed pre-check cannot lose a registration. It sees the instruction as
 * registered; an instruction hidden in text the job reads while it runs is outside what any of these guarantee
 * (that path is guarded at the write by `InjectionWritePolicy` and by the after-the-fact restore).
 */
import { MODEL_COPY } from "../../../contracts/model-copy/catalog.js";
import { randomUUID } from "node:crypto";
import type { Tool } from "../../../contracts/tools/registry.js";
import { defineTool, implementTool, toolFailure, type ToolInput } from "../define-tool.js";
import { CronCreateInputSchema } from "../../../contracts/cron/cron-tool.js";
import type { CronToolDeps, TwoReceiverNotice } from "./cron-tool-deps.js";
import { recheckOneShotTime, toCronRegistrationSchedule } from "./schedule.js";
import { buildScheduleLine, formatNextRun } from "./schedule-line.js";
import { normalizeWatchPaths } from "../../../core/cron/watch.js";
import { cronJobName, isDerivedName } from "../../../core/cron/job-name.js";
import {
  INJECTION_REFUSED,
  acceptedName,
  authorizeInstructionAddresses,
  confirmSkipDryRun,
  dryRunNotice,
  scanInstruction,
  skippedNotice,
} from "./registration-checks.js";
import { projectIdOfSessionKey } from "../../../core/routing/session-key.js";
import { CRON_REST_PREFIX } from "../../../core/routing/session-key-utils.js";
import { errorMessage } from "../../../contracts/errors.js";

export const CRON_CREATE_TOOL = defineTool("cron_create", MODEL_COPY.tools.cron_create, CronCreateInputSchema, {
  mutates: true,
  shapesLaterSessions: false,
  schedules: true,
  readsOwnerRecords: false,
  administersProjects: false,
  opensSites: false,
  ingestsExternal: false,
  declaresPaths: false,
  probeRunsReal: false,
  sendsFiles: false,
  onlyOnChannel: null,
});

export function createCronCreateTool(deps: CronToolDeps): Tool {
  return implementTool(CRON_CREATE_TOOL, { execute: (input, signal) => run(deps, input, signal) });
}

async function run(deps: CronToolDeps, parsed: ToolInput<typeof CRON_CREATE_TOOL>, signal: AbortSignal): Promise<unknown> {

  const message = scanInstruction(deps, parsed.prompt);
  if (message === undefined) throw toolFailure(INJECTION_REFUSED);

  const now = deps.now ?? (() => new Date());
  const result = toCronRegistrationSchedule(parsed.when, parsed.recurring, now);
  if (!result.ok) throw toolFailure(`❌ Scheduling failed: ${result.error}`);

  let watch: string[] | undefined;
  if (parsed.watch !== undefined) {
    // Checked before registering: a path that escapes the shared zone must not become a job at all.
    const normalized = normalizeWatchPaths(parsed.watch);
    if (!normalized.ok) throw toolFailure(`❌ Scheduling failed: watch — ${normalized.reason}.`);
    // A one-shot schedule that skips would never fire again, so watch needs a recurring schedule.
    if (result.schedule.kind !== "cron") {
      throw toolFailure("❌ Scheduling failed: watch works only with a recurring schedule (a cron expression without recurring:false).");
    }
    watch = normalized.value;
  }

  const id = `${CRON_REST_PREFIX}${randomUUID()}`;
  const givenName = acceptedName(deps, parsed.name);
  const name_ = cronJobName(parsed.prompt, givenName);
  const sessionKey = deps.getSessionKey();
  // A schedule made from the model's `when` has no zone of its own: the next run is shown in the process zone.
  const nextStr = result.nextRunAtMs ? formatNextRun(result.nextRunAtMs, deps.timeZone) : "next run time unknown";

  const ownProject = projectIdOfSessionKey(sessionKey);
  const origin = deps.getOrigin?.();

  const addresses = await authorizeInstructionAddresses(deps, "cron_create", parsed.prompt);
  if (addresses.refusal !== undefined) throw toolFailure(addresses.refusal);

  // Asked before saving, so the answer cannot arrive after the check (an outside request) already went out.
  // Only `once` skips the check; every other outcome — denial, a timeout, no window, a throw — runs it.
  const skipDryRun = await confirmSkipDryRun(deps, "cron_create", {
    project: ownProject,
    schedule: buildScheduleLine({
      schedule: result.schedule,
      nextRunAtMs: result.nextRunAtMs,
      locale: deps.locale,
      ...(deps.timeZone !== undefined ? { timeZone: deps.timeZone } : {}),
    }),
    ...(watch !== undefined ? { watch } : {}),
    prompt: message,
  });

  // Parsing already refused a past time, but the window above can stay open past `at`. Checked on every
  // path, window or not, so the past-time rule has one place right before the job exists.
  const passed = recheckOneShotTime(result.schedule, now().getTime());
  if (passed !== undefined) {
    deps.logger?.warn("cron.tool.time_passed_before_register", { id, scheduleKind: result.schedule.kind });
    throw toolFailure(`❌ Scheduling failed: ${passed}`);
  }

  const registered = deps.registrar.addJob({
    id,
    name: name_,
    schedule: result.schedule,
    message,
    sessionKey,
    ...(origin ? { origin } : {}),
    ...(watch !== undefined ? { watch } : {}),
    nameAuto: isDerivedName(givenName),
  });

  if (!registered.ok && registered.reason === "rejected") {
    deps.logger?.warn("cron.tool.register_failed", { id, scheduleKind: result.schedule.kind });
    throw toolFailure("❌ Scheduling failed: the scheduler could not register the job (duplicate id, or it is disabled).");
  }
  deps.logger?.info("cron.tool.registered", { id, scheduleKind: result.schedule.kind });
  // T-1221: the job runs, but the job file could not be written — a success line alone would hide that.
  const unsaved = registered.ok ? undefined : "⚠️ The schedule could not be saved, so it is running now but will be lost when sponge restarts.";
  if (unsaved !== undefined) deps.logger?.warn("cron.tool.save_failed", { id, scheduleKind: result.schedule.kind });
  const base = `✅ Scheduled (id: ${id}) — next run: ${nextStr}${result.schedule.kind === "cron" ? " (recurring)" : ""}`;
  const warning = skipDryRun
    ? skippedNotice(deps)
    : await dryRunNotice(deps, message, sessionKey, { toolName: "cron_create", jobId: id, signal });
  // Same fact, two strings, because the receivers differ: the tool result is what the model acts on
  // (English for every user); the notice is the warning the user sees directly (the display language).
  // With only one path, the other side misses it.
  //
  // Each notice carries the exact lines this result gives the same fact, so a screen that prints both
  // can show it once. The two copies are in different languages, so nothing else ties them together.
  const notify = deps.getNotice?.();
  if (warning) {
    notify?.(skipDryRun ? "cron_dry_run_skipped" : "cron_dry_run", warning.forUser, { toolResultText: warning.forModel });
  }
  const persistence = registrationNotice(deps);
  const persistenceLine = persistence ? `ℹ️ ${persistence.forModel}` : undefined;
  // Guidance, not a warning: nothing was blocked and nothing may fail.
  if (persistence && persistenceLine) {
    notify?.("cron_session_mode", persistence.forUser, { toolResultText: persistenceLine, severity: "info" });
  }
  return [base, unsaved, addresses.notice, warning?.forModel, persistenceLine]
    .filter((part) => part !== undefined)
    .join("\n");
}

/**
 * Notice right after registration (e.g. in session mode, scheduled jobs stop on restart).
 * A failed notice does not lose the registration result.
 */
function registrationNotice(deps: CronToolDeps):TwoReceiverNotice | undefined {
  try {
    return deps.registrationNotice?.();
  } catch (err) {
    deps.logger?.warn("cron.tool.registration_notice_threw", {
      error: errorMessage(err),
    });
    return undefined;
  }
}

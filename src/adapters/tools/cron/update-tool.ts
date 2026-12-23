/**
 * adapters/tools/cron/update-tool.ts
 *
 * `cron_update` changes a scheduled job in place: the id plus only the `cron_create` fields to change.
 *
 * Changing a job used to mean deleting it and creating a new one. That dropped its run history and moved
 * where results go, and when the delete was refused but the create went through, two copies ran side by
 * side (T-308). Here the id, the run history, where results go and the session that made the job are kept;
 * only the given fields change, and the next run is computed from the new rule.
 *
 * - **Who may change a job**: exactly the jobs `cron_delete` may remove — the same `visible-jobs.ts`
 *   functions decide both, so `cron_list`'s `deletable` answers for this tool too. An id the caller cannot
 *   see gets the same answer as an id that does not exist; a settings-file job points at `cron.jobs`.
 * - **Checks**: a changed `prompt` goes through `cron_create`'s checks in the same order (its header table):
 *   injection scan, the web addresses in it (spec PM-33), the "change without the pre-check?" window, the past-time recheck, the save, then the
 *   pre-check warning with its "always allow this site?" windows. An unchanged `prompt` skips the scan, the window and the pre-check — the instruction
 *   already passed them when it was saved. `when`, `recurring` and `watch` are read and checked exactly as
 *   `cron_create` reads them.
 * - **Names**: a name given in the call wins. Without one, a changed `prompt` renames a job whose name was
 *   derived from its instruction (`nameAuto: true`); a name the user gave stays (T-310), and so does the name
 *   of a job saved before `nameAuto` was recorded. A skipped pre-check on a change says
 *   "changed", not "registered".
 * - **One step**: the save is one `registrar.updateJob`. If the job file cannot be written, nothing changes
 *   and the old job keeps running — there is no moment with the old job gone and the new one missing.
 */
import { MODEL_COPY } from "../../../contracts/model-copy/catalog.js";
import type { Tool } from "../../../contracts/tools/registry.js";
import { defineTool, implementTool, toolFailure, type ToolInput } from "../define-tool.js";
import { CronUpdateInputSchema } from "../../../contracts/cron/cron-tool.js";
import type {
  CronEntrySchedule,
  CronJobPatch,
  CronRegistrationEntry,
  CronRegistrationSchedule,
} from "../../../contracts/cron/registrar.js";
import { normalizeWatchPaths } from "../../../core/cron/watch.js";
import { cronJobName, isDerivedName, nameIsAuto } from "../../../core/cron/job-name.js";
import type { CronToolDeps } from "./cron-tool-deps.js";
import { recheckOneShotTime, toCronRegistrationSchedule } from "./schedule.js";
import { buildScheduleLine, formatNextRun } from "./schedule-line.js";
import { deleteVerdict, findVisibleJob, listVisibleJobs } from "./visible-jobs.js";
import { scheduleNotFound } from "./not-found.js";
import {
  INJECTION_REFUSED,
  acceptedName,
  authorizeInstructionAddresses,
  confirmSkipDryRun,
  dryRunNotice,
  scanInstruction,
  skippedNotice,
} from "./registration-checks.js";

export const CRON_UPDATE_TOOL = defineTool("cron_update", MODEL_COPY.tools.cron_update, CronUpdateInputSchema, {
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

/** The fields a call can change, in the order the result names them. */
type ChangeableField = "when" | "recurring" | "prompt" | "name" | "watch";

const NOTHING_TO_CHANGE =
  "❌ Nothing to change: pass at least one of when, recurring, prompt, name or watch with a value different from the job's current one.";

function settingsFileJob(id: string): string {
  return `❌ ${id} comes from the settings file (cron.jobs); it can only be changed by editing that file.`;
}

/** The rule as `when` text, so a call that gives only `recurring` reads it the way `cron_create` would. */
function whenTextOf(schedule: CronRegistrationSchedule): string {
  return schedule.kind === "cron" ? schedule.expr : schedule.at;
}

/** A rule the cron tools can make; `every` exists only on settings-file jobs, which this tool never changes. */
function toolSchedule(schedule: CronEntrySchedule): CronRegistrationSchedule | undefined {
  return schedule.kind === "every" ? undefined : schedule;
}

function sameSchedule(a: CronRegistrationSchedule, b: CronRegistrationSchedule): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function createCronUpdateTool(deps: CronToolDeps): Tool {
  return implementTool(CRON_UPDATE_TOOL, { execute: (input, signal) => run(deps, input, signal) });
}

async function run(deps: CronToolDeps, input: ToolInput<typeof CRON_UPDATE_TOOL>, signal: AbortSignal): Promise<unknown> {
  const { id, when, recurring, prompt, name: givenName, watch: givenWatch } = input;
  if (when === undefined && recurring === undefined && prompt === undefined && givenName === undefined && givenWatch === undefined) {
    throw toolFailure(NOTHING_TO_CHANGE);
  }
  const sessionKey = deps.getSessionKey();

  // The target and the verdict come from `visible-jobs.ts`, the same functions `cron_delete` and
  // `cron_list`'s `deletable` use.
  const visible = listVisibleJobs(deps);
  const target = findVisibleJob(visible, id);
  if (target === undefined) {
    deps.logger?.warn("cron.tool.update_out_of_scope", { id, sessionKey });
    throw toolFailure(scheduleNotFound(id));
  }
  const currentSchedule = toolSchedule(target.schedule);
  if (!deleteVerdict(target).deletable || currentSchedule === undefined) {
    deps.logger?.warn("cron.tool.update_out_of_scope", { id, sessionKey, fromConfig: true });
    throw toolFailure(settingsFileJob(id));
  }

  const now = deps.now ?? (() => new Date());
  const changed = new Set<ChangeableField>();
  const patch: { -readonly [K in keyof CronJobPatch]: CronJobPatch[K] } = {};

  // The rule — read exactly as cron_create reads `when` + `recurring`.
  let schedule = currentSchedule;
  let nextRunAtMs = target.nextRunAtMs;
  if (when !== undefined || recurring !== undefined) {
    const result = toCronRegistrationSchedule(when ?? whenTextOf(currentSchedule), recurring, now);
    if (!result.ok) throw toolFailure(`❌ Scheduling failed: ${result.error}`);
    if (!sameSchedule(result.schedule, currentSchedule)) {
      schedule = result.schedule;
      nextRunAtMs = result.nextRunAtMs;
      patch.schedule = result.schedule;
      if (when !== undefined) changed.add("when");
      if (recurring !== undefined && result.schedule.kind !== currentSchedule.kind) changed.add("recurring");
      if (!changed.has("when") && !changed.has("recurring")) changed.add("when");
    }
  }

  let watch = target.watch;
  if (givenWatch !== undefined) {
    // Checked before saving: a path that escapes the shared zone must not reach the job at all.
    const normalized = normalizeWatchPaths(givenWatch);
    if (!normalized.ok) throw toolFailure(`❌ Scheduling failed: watch — ${normalized.reason}.`);
    if (JSON.stringify(normalized.value) !== JSON.stringify(target.watch ?? null)) {
      watch = normalized.value;
      patch.watch = normalized.value;
      changed.add("watch");
    }
  }
  // A one-shot schedule that skips would never fire again, so watch needs a recurring schedule — whether
  // the watch or the rule is the field that changed.
  if (watch !== undefined && schedule.kind !== "cron") {
    throw toolFailure("❌ Scheduling failed: watch works only with a recurring schedule (a cron expression without recurring:false).");
  }

  // Compared with the stored instruction: sending back what cron_list showed is not a change, and an
  // unchanged instruction does not go through the checks again.
  const promptChanged = prompt !== undefined && prompt !== target.prompt;

  if (givenName !== undefined) {
    // A name given in this call always wins; it is recorded as the user's unless it is blank (derived).
    const accepted = acceptedName(deps, givenName);
    const newName = accepted === undefined ? undefined : cronJobName(prompt ?? target.prompt, accepted);
    if (accepted !== undefined && newName !== undefined && newName !== target.name) {
      patch.name = newName;
      patch.nameAuto = isDerivedName(accepted);
      changed.add("name");
    }
  } else if (promptChanged && nameIsAuto(target)) {
    // The name was derived from the old instruction, so a new instruction renames the job. A name the
    // user gave stays: only the fields that were asked for change (T-308).
    const newName = cronJobName(prompt);
    if (newName !== target.name) {
      patch.name = newName;
      patch.nameAuto = true;
      changed.add("name");
    }
  }

  if (promptChanged) changed.add("prompt");
  if (changed.size === 0) throw toolFailure(NOTHING_TO_CHANGE);

  // Check 1 — the injection scan, only for a new instruction.
  let message: string | undefined;
  if (promptChanged) {
    message = scanInstruction(deps, prompt);
    if (message === undefined) throw toolFailure(INJECTION_REFUSED);
    patch.message = message;
  }

  // Check 1a — the web addresses in a new instruction. Refused, the job keeps its old one.
  const addresses = promptChanged ? await authorizeInstructionAddresses(deps, "cron_update", prompt) : {};
  if (addresses.refusal !== undefined) throw toolFailure(addresses.refusal);

  // Check 2 — the window, only for a new instruction. As in cron_create, only `once` skips the pre-check;
  // every other outcome still saves and runs it.
  const skipDryRun =
    message !== undefined
      ? await confirmSkipDryRun(deps, "cron_update", {
          project: visible.projectId,
          schedule: buildScheduleLine({
            schedule,
            nextRunAtMs,
            locale: deps.locale,
            ...(deps.timeZone !== undefined ? { timeZone: deps.timeZone } : {}),
          }),
          ...(watch !== undefined ? { watch } : {}),
          prompt: message,
        })
      : false;

  // Check 2a — a one-shot time that went by (while the window was open, or before the call) is refused
  // with the same text as cron_create, on every path.
  const passed = recheckOneShotTime(schedule, now().getTime());
  if (passed !== undefined) {
    deps.logger?.warn("cron.tool.time_passed_before_update", { id, scheduleKind: schedule.kind });
    throw toolFailure(`❌ Scheduling failed: ${passed}`);
  }

  const fields = (["when", "recurring", "prompt", "name", "watch"] as const).filter((field) => changed.has(field));
  const result = deps.registrar.updateJob(id, patch);
  if (!result.ok) {
    deps.logger?.warn("cron.tool.update_failed", { id, reason: result.reason });
    if (result.reason === "not-found") throw toolFailure(scheduleNotFound(id));
    if (result.reason === "config") throw toolFailure(settingsFileJob(id));
    throw toolFailure("❌ Update failed: the job file could not be written, so nothing changed — the job still runs as it was.");
  }
  // Field names only: the instruction itself stays out of the log.
  deps.logger?.info("cron.tool.updated", { id, fields });

  const base = resultLine(deps, result.entry, fields);
  if (message === undefined) return base;

  // Check 3 — after saving, as in cron_create, so a slow or failed pre-check cannot lose the change.
  const warning = skipDryRun ? skippedNotice(deps, "update") : await dryRunNotice(deps, message, sessionKey, { toolName: "cron_update", jobId: id, signal });
  if (warning) {
    deps.getNotice?.()?.(skipDryRun ? "cron_dry_run_skipped" : "cron_dry_run", warning.forUser, {
      toolResultText: warning.forModel,
    });
  }
  return [base, addresses.notice, warning?.forModel].filter((part) => part !== undefined).join("\n");
}

/** What changed and when the job runs next. */
function resultLine(deps: CronToolDeps, entry: CronRegistrationEntry, fields: readonly ChangeableField[]): string {
  const zone = entry.tz ?? deps.timeZone;
  const next = entry.nextRunAtMs !== undefined ? formatNextRun(entry.nextRunAtMs, zone) : "next run time unknown";
  const recurringTag = entry.schedule.kind === "cron" ? " (recurring)" : "";
  return `✅ Updated (id: ${entry.id}) — changed: ${fields.join(", ")} — next run: ${next}${recurringTag}`;
}

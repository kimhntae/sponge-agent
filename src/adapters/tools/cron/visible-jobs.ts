/**
 * adapters/tools/cron/visible-jobs.ts
 *
 * Which scheduled jobs the cron tools show to the calling session, and which of them `cron_delete` will
 * remove and `cron_update` will change — the one place both decisions live. `cron_list` (what it lists, what
 * it opens in detail, and its `deletable` field), `cron_delete` (what it removes) and `cron_update` (what it
 * changes) call only these functions, so the list can never promise a deletion or a change the tools refuse
 * (T-307, T-308).
 *
 * Visibility:
 * - **Owner talking 1:1 right now (`live-owner`)**: every message job of the session's project, whichever
 *   session created it. Without this the owner's Telegram DM answered "no jobs" while a job made from the
 *   CLI of the same project was running (T-146).
 * - **Anything else, or trust not injected**: only the session's own jobs. A group chat or a scheduled run
 *   must not see the owner's schedule. The policy table already hides the cron tools from those sessions;
 *   this check stays so that an assembly handing the registry out unfiltered still cannot widen the list.
 *
 * An id outside the visible set is treated exactly like an id that does not exist, so neither tool reveals
 * that another session or project has a job.
 *
 * The job's project comes from `resolveJobProjectId`, the same rule the scheduler and the job store use.
 */
import type { CronRegistrationEntry } from "../../../contracts/cron/registrar.js";
import { resolveJobProjectId } from "../../../core/cron/job-origin.js";
import { normalizeStoreSessionKey } from "../../../core/routing/session-key.js";
import { describeSessionKey } from "../../../core/routing/session-key-view.js";
import { trustCapabilities } from "../../../core/security/trust-capabilities.js";
import type { CronToolDeps } from "./cron-tool-deps.js";

export type VisibleJobs = {
  /** `project` = the whole project of the caller; `session` = the caller's own jobs only. */
  readonly scope: "project" | "session";
  /** The caller's session key, normalized the way job origin keys are. */
  readonly callerKey: string;
  /** The caller's project. */
  readonly projectId: string;
  readonly jobs: readonly CronRegistrationEntry[];
  /**
   * Whether a session key is the caller's own session — what `cron_list` calls `this-session` and what
   * `cron_delete` deletes without naming another session (`isCallerSession`).
   */
  readonly isCaller: (sessionKey: string) => boolean;
};

type VisibleJobsDeps = Pick<CronToolDeps, "registrar" | "getSessionKey" | "getTrust" | "conversationOf">;

export function listVisibleJobs(deps: VisibleJobsDeps): VisibleJobs {
  const sessionKey = deps.getSessionKey();
  const callerKey = normalizeStoreSessionKey(sessionKey);
  const projectId = describeSessionKey(callerKey).projectId;
  const isCaller = (key: string): boolean => isCallerSession(key, callerKey, deps.conversationOf);
  const trust = deps.getTrust?.();
  if (trust === undefined || !trustCapabilities(trust.trust).projectSchedules) {
    return { scope: "session", callerKey, projectId, jobs: deps.registrar.listJobs(sessionKey), isCaller };
  }
  const jobs = deps.registrar
    .listJobs()
    .filter((job) => resolveJobProjectId(job) === projectId);
  return { scope: "project", callerKey, projectId, jobs, isCaller };
}

/**
 * One session to the cron tools: the same normalized key (one conversation spelled two ways, T-1409), or two keys
 * looking at the same conversation right now (T-1821 — the CLI and the owner's DM sharing one). The conversation
 * is read now, not when the job was made: after `/clear` on the creating key its older jobs belong to a session
 * that looks elsewhere. Visibility is not decided here — only how a visible job's session is named.
 */
function isCallerSession(
  key: string,
  callerKey: string,
  conversationOf: ((sessionKey: string) => string | undefined) | undefined,
): boolean {
  const storeKey = normalizeStoreSessionKey(key);
  if (storeKey === callerKey) return true;
  if (conversationOf === undefined) return false;
  const theirs = conversationOf(storeKey);
  return theirs !== undefined && theirs === conversationOf(callerKey);
}

/** The visible job with this id, or `undefined` when it does not exist or the caller cannot see it. */
export function findVisibleJob(visible: VisibleJobs, id: string): CronRegistrationEntry | undefined {
  return visible.jobs.find((job) => job.id === id);
}

export type DeleteVerdict =
  | { readonly deletable: true }
  | { readonly deletable: false; readonly reason: "config" };

/**
 * Whether `cron_delete` removes this visible job — and so whether `cron_update` changes it. Settings-file
 * jobs are refused whoever made them, the caller's own included: removing or changing one only touches
 * memory and the file brings it back on restart (T-273).
 */
export function deleteVerdict(job: CronRegistrationEntry): DeleteVerdict {
  return job.fromConfig ? { deletable: false, reason: "config" } : { deletable: true };
}

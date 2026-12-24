/**
 * adapters/channels/cli/session-init-apply.ts
 *
 * Applying a `session.init` response, kept out of the CLI entrypoint so it can be called with a fake renderer
 * (T-1228). `createSessionInitApply` builds the only function that applies a response; the entrypoint wires it.
 */
import path from "node:path";
import type { SessionInitResult } from "../../../contracts/gateway/payloads.js";
import { buildMissedMessages } from "./missed-notifications.js";
import type { CliText } from "./cli-text.js";
import type { RunningSystemJob } from "../../../contracts/gateway/system-job-activity.js";
import type { CronJobSnapshot } from "../../../contracts/cron/activity.js";
import type { SessionTrust } from "../../../contracts/projects/context.js";

export type SystemJobsSnapshotTarget = {
  setSystemJobs?(jobs: readonly RunningSystemJob[]): void;
};

/**
 * Replaces the shown system job runs with the response's list, only when the field is there. An absent
 * field (an older gateway's answer) leaves the list as it is,
 * while an empty list clears it.
 */
export function applyRunningSystemJobs(result: SessionInitResult, renderer: SystemJobsSnapshotTarget): void {
  if (result.runningSystemJobs === undefined) return;
  renderer.setSystemJobs?.(result.runningSystemJobs);
}

export type CronJobsSnapshotTarget = {
  setCronJobs?(jobs: readonly CronJobSnapshot[]): void;
};

/**
 * Replaces the shown schedule states with the response's list of this project's schedules (T-185), only
 * when the field is there — the same absent/empty rule as `applyRunningSystemJobs`.
 */
export function applyCronJobs(result: SessionInitResult, renderer: CronJobsSnapshotTarget): void {
  if (result.cronJobs === undefined) return;
  renderer.setCronJobs?.(result.cronJobs);
}

export type SessionIndicatorsTarget = {
  setSessionTrust?(trust: SessionTrust | undefined): void;
  setTelegramBinding?(bound: boolean): void;
  setBypass?(on: boolean): void;
};

/**
 * Sets the status line's per-session indicators from a server's `session.init` answer (T-1213). The answer is
 * the source: no trust clears the badge, and Telegram shows bound only on `true`, so a switch never leaves the
 * previous project's values behind. bypass follows the answer too, except when the answer has no readable value:
 * then the shown state is kept and `onBypassUnreadable` reports it — turning it off would claim the server
 * stopped bypassing when it may not have.
 *
 * Pass only a server's answer — never a result made up on this side.
 */
export function applySessionIndicators(
  result: SessionInitResult,
  renderer: SessionIndicatorsTarget,
  onBypassUnreadable: () => void,
): void {
  renderer.setSessionTrust?.(result.trust);
  renderer.setTelegramBinding?.(result.telegramBound === true);
  if (result.bypass === undefined) onBypassUnreadable();
  else renderer.setBypass?.(result.bypass);
}

/** What applying a `session.init` answer draws on. Only the Ink renderer has the optional members. */
export type SessionInitApplyTarget = SessionIndicatorsTarget & SystemJobsSnapshotTarget & CronJobsSnapshotTarget & {
  setSessionKey?(sessionKey: string): void;
  setWorkspaceDir?(label: string): void;
  showSystemMessage?(text: string, severity?: "info" | "warning"): void;
};

export type SessionInitApplyDeps = {
  renderer: SessionInitApplyTarget;
  /** `cliText(locale)` — the missed-notification, work-folder and unreadable-bypass sentences. */
  text: Pick<CliText, "missed" | "workspaceDir" | "bypassUnreadable">;
  /** The user's home folder: a work folder under it is shown as `~/…`. */
  homeDir: string;
  /** Fetches the session's skill catalog again; it differs per project. */
  refreshSkillCatalog: () => void;
  warn: (event: string, data: Record<string, unknown>) => void;
};

/**
 * Builds the one function that applies a server's `session.init` answer (first join, reconnect, project
 * switch — one sequence, so a change cannot reach only one copy). The answer is already the window's
 * conversation: the client entered it when the answer arrived (T-1228), so the status line takes the key here.
 *
 * The work folder is the session's home, not where the CLI was launched (D-A6). The first value shows in the
 * banner, which cannot be reprinted (`ReplApp` gives it a line when the banner went out before it); later changes are announced in one line, and an unchanged value (a
 * reconnect) is not announced again. That last-shown value lives in this closure.
 */
export function createSessionInitApply(deps: SessionInitApplyDeps): (result: SessionInitResult) => void {
  const { renderer, text } = deps;
  let shownWorkspaceDir: string | undefined;
  const label = (dir: string): string =>
    dir === deps.homeDir || dir.startsWith(deps.homeDir + path.sep) ? "~" + dir.slice(deps.homeDir.length) : dir;

  return (result) => {
    renderer.setSessionKey?.(result.sessionKey);
    // Trust, Telegram binding and bypass come from this answer, not from what the window showed before (T-1213).
    applySessionIndicators(result, renderer, () => {
      deps.warn("cli.session.init.bypass_unreadable", { sessionKey: result.sessionKey });
      renderer.showSystemMessage?.(text.bypassUnreadable);
    });
    // System job runs already in progress when this connection opened (T-184).
    applyRunningSystemJobs(result, renderer);
    // This project's schedules, running or counting down, as of this connection (T-185).
    applyCronJobs(result, renderer);
    deps.refreshSkillCatalog();
    // Cron results and security alerts queued while no window showed this project. Cleared once sent.
    for (const message of buildMissedMessages(result.missed, text.missed)) {
      renderer.showSystemMessage?.(message.text, message.level);
    }
    if (result.workspaceDir && result.workspaceDir !== shownWorkspaceDir) {
      const isFirst = shownWorkspaceDir === undefined;
      shownWorkspaceDir = result.workspaceDir;
      const shown = label(result.workspaceDir);
      // Renderers without a banner (non-TTY plain text) also announce the first value in one line.
      const hasBanner = renderer.setWorkspaceDir !== undefined;
      renderer.setWorkspaceDir?.(shown);
      if (!isFirst || !hasBanner) renderer.showSystemMessage?.(text.workspaceDir(shown));
    }
  };
}

export type RejoinDeps = {
  /** Applies an accepted answer (the function `createSessionInitApply` built). */
  apply(result: SessionInitResult): void;
  /** The structured log line kept for every refusal. */
  warn(event: string, fields: Record<string, unknown>): void;
  /** Shows a warning line on the chat screen. */
  show(message: string): void;
  text: Pick<CliText["connection"], "rejoinFailed">;
};

/**
 * The reconnect's `session.init` (T-1242): the window re-registers its conversation on the new connection. A
 * refusal or a missing answer leaves the window off its conversation — input would go nowhere it can see — so
 * besides the log it is said on screen. Only the reconnect uses this: the first join and a `/project` switch
 * await their own answer and say a refusal in their own words.
 */
export async function rejoinSession(init: Promise<SessionInitResult>, deps: RejoinDeps): Promise<void> {
  let result: SessionInitResult;
  try {
    result = await init;
  } catch (err) {
    deps.warn("cli.session.init.failed", { error: String(err) });
    deps.show(deps.text.rejoinFailed(err instanceof Error ? err.message : String(err)));
    return;
  }
  deps.apply(result);
}

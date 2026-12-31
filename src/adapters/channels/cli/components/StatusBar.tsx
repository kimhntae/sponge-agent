import React, { useEffect, useState } from "react";
import { Box, Text } from "ink";
import { projectIdOfSessionKey } from "../../../../core/routing/session-key.js";
import { personalReadAllowed } from "../../../../core/projects/personal-layer.js";
import type { SessionTrust } from "../../../../contracts/projects/context.js";
import { trustCapabilities } from "../../../../core/security/trust-capabilities.js";
import type { CronJobView } from "./repl-reducer.js";
import type { SystemJobActivityPayload } from "../../../../contracts/gateway/system-job-activity.js";
import { COLOR } from "../theme.js";
import type { CliText } from "../cli-text.js";

type StatusText = CliText["status"];

type Props = {
  tokenInput: number | null;
  tokenOutput: number | null;
  isRunning?: boolean;
  runStartTime: number | null;
  activity?: string | null;
  model?: string;
  sessionKey?: string;
  /** Model that the most recently completed run actually used */
  lastRunModel?: string;
  /** Whether that model ran in place of the one the run was meant for */
  lastRunSubstituted?: boolean;
  /** Session trust coordinates decided by the server. Warning shows only when an axis is narrowed. */
  sessionTrust?: SessionTrust;
  /** Whether a Telegram channel is bound to the current project */
  telegramBound?: boolean;
  /** User schedules, one entry per job, of any project (filtered to this session's project here). T-185 */
  cronJobs?: readonly CronJobView[];
  /** System job runs in progress, of any project (filtered to this session's project here). */
  systemJobs?: readonly SystemJobActivityPayload[];
  /** State of `/bypass on` (spec PM-14 decision D). Stays displayed while it is on. */
  bypassOn?: boolean;
  text: StatusText;
};

function fmt(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

export function computeTokenText(tokenInput: number | null, tokenOutput: number | null): string {
  if (tokenInput === null || tokenOutput === null) return "tokens: N/A";
  if (tokenInput === 0 && tokenOutput === 0) return "tokens: 0";
  return `↑${fmt(tokenInput)} ↓${fmt(tokenOutput)} (${fmt(tokenInput + tokenOutput)} total)`;
}

/** Upper bound on the project label so the status bar fits one line. A projectId can reach 64 characters. */
const PROJECT_LABEL_MAX = 20;

/**
 * Extracts the display project label from a session key.
 * Returns null while the key is not yet resolved, so it never wrongly assumes the default project.
 */
export function computeProjectLabel(sessionKey: string | undefined): string | null {
  if (!sessionKey?.trim()) return null;
  const projectId = projectIdOfSessionKey(sessionKey);
  if (projectId.length <= PROJECT_LABEL_MAX) return projectId;
  return `${projectId.slice(0, PROJECT_LABEL_MAX - 1)}…`;
}

/**
 * bypass segment (spec PM-14 decision D). Stays visible while on.
 * It expands permissions, the opposite of the trust warning (`trustSeg`), so it sits in
 * the more prominent slot (left) to avoid confusion with the trust warning.
 */
export function computeBypassSegment(bypassOn: boolean | undefined): string | null {
  return bypassOn ? "● BYPASS" : null;
}

/**
 * Session isolation warning segment.
 *
 * Returns null in a normal session where the owner talks directly, since an always-on badge
 * is noise rather than information.
 *
 * **The wording is split per axis.** It used to be a single phrase covering memory and write access.
 * Since the axes split, some combinations can no longer be expressed by it: a cron session
 * can read memory, yet its writes are blocked.
 * The wording still states the reason: users need to know why the agent cannot recall yesterday's
 * conversation, or why it refuses file edits, and those two now have different causes.
 */
export function computeTrustSegment(trust: SessionTrust | undefined, text: StatusText): string | null {
  if (!trust) return null;
  const off: string[] = [];
  // Same decision the run uses (spec PM-25): a scheduled run shows memory off too.
  if (!personalReadAllowed(trust)) off.push(text.memory);
  if (!trustCapabilities(trust.trust).personalWrite) off.push(text.write);
  return off.length > 0 ? `🔒 ${off.join("·")} off` : null;
}

/**
 * Channel presence segment (CLI Ambient Status WS-1).
 *
 * Returns null when there is no binding, so nothing appears in normal use. `telegramBound`
 * being `undefined` (the server could not decide) also yields null (display is fail-soft).
 */
export function computeChannelPresenceSegment(telegramBound: boolean | undefined): string | null {
  return telegramBound ? "⇄ telegram" : null;
}

/** If the next run falls within this window after the end, it counts as imminent and a countdown is shown. */
const CRON_IMMINENT_WINDOW_MS = 10 * 60_000;

/**
 * System job segment (T-174 D5) — sponge's own background work (distillation, structure review, …),
 * kept apart from the user's schedules. Shown while a run of this session's project, or a global job, is in
 * progress; another project's work is not shown (nor named). No countdown: system jobs are not something
 * the user waits for.
 */
export function computeSystemJobSegment(
  running: readonly SystemJobActivityPayload[] | undefined,
  sessionKey: string | undefined,
  text: StatusText,
): string | null {
  if (!running || running.length === 0 || !sessionKey?.trim()) return null;
  const projectId = projectIdOfSessionKey(sessionKey);
  return running.some((entry) => entry.projectId === undefined || entry.projectId === projectId)
    ? text.systemJobRunning
    : null;
}

/**
 * Background cron job segment (CLI Ambient Status WS-2) — the user's schedules only.
 *
 * Only two cases show it: while running, or when imminent (within 10 minutes).
 * Always showing the next scheduled time was rejected during design review,
 * because it conflicts with the ambient principle that nothing appears in normal use.
 * Otherwise it returns null, so the segment disappears entirely.
 *
 * Only this session's project's schedules count (T-185), like the system job segment; an entry with no
 * project (unknown, or this project's snapshot) counts too. Any running one wins; otherwise the
 * earliest imminent one gives the countdown.
 */
export function computeCronActivitySegment(
  jobs: readonly CronJobView[] | undefined,
  sessionKey: string | undefined,
  nowMs: number,
  text: StatusText,
): string | null {
  if (!jobs || jobs.length === 0) return null;
  const projectId = sessionKey?.trim() ? projectIdOfSessionKey(sessionKey) : undefined;
  const visible = jobs.filter((job) => job.projectId === undefined || job.projectId === projectId);
  if (visible.some((job) => job.running)) return text.cronRunning;
  const remaining = visible
    .map((job) => (job.nextRunAtMs === undefined ? undefined : job.nextRunAtMs - nowMs))
    .filter((ms): ms is number => ms !== undefined && ms > 0 && ms <= CRON_IMMINENT_WINDOW_MS);
  if (remaining.length === 0) return null;
  const minutes = Math.max(1, Math.ceil(Math.min(...remaining) / 60_000));
  return text.cronIn(minutes);
}

export type ModelSegment = { label: string; isFallback: boolean };

/**
 * Model segment to display in the status bar.
 *
 * Prefers the model that was actually used. If the model the user picked is shown as-is,
 * the screen disagrees with the facts whenever a fallback occurs.
 *
 * Fallback is what the runtime reports, by the same intended model its conversation notice uses (T-2408).
 * Not the attempt number: a cooled-down default is skipped, so another model answers at attempt 1.
 * Not a comparison with the selected model here: the runtime alone knows which model a run was meant for
 * (a run sent without a model, one started from another seat, a selection missing from the catalog).
 */
export function computeModelSegment(
  selectedModel: string | undefined,
  lastRunModel: string | undefined,
  lastRunSubstituted: boolean | undefined,
): ModelSegment | null {
  const label = lastRunModel ?? selectedModel;
  if (!label) return null;
  return {
    label,
    isFallback: lastRunModel !== undefined && lastRunSubstituted === true,
  };
}

export const StatusBar = React.memo(function StatusBar({ tokenInput, tokenOutput, isRunning, runStartTime, activity, model, sessionKey, lastRunModel, lastRunSubstituted, sessionTrust, telegramBound, cronJobs, systemJobs, bypassOn, text }: Props): React.ReactElement {
  const [elapsed, setElapsed] = useState(0);
  const [cronNow, setCronNow] = useState(() => Date.now());

  useEffect(() => {
    if (!isRunning || runStartTime === null) { setElapsed(0); return; }
    const id = setInterval(() => setElapsed(Math.floor((Date.now() - runStartTime) / 1000)), 1000);
    return () => clearInterval(id);
  }, [isRunning, runStartTime]);

  // Cron activity is independent of run state, so it refreshes the countdown with a separate timer.
  // With no schedules known, the timer is not started at all, so nothing grows in normal use.
  useEffect(() => {
    if (!cronJobs || cronJobs.length === 0) return;
    setCronNow(Date.now());
    const id = setInterval(() => setCronNow(Date.now()), 30_000);
    return () => clearInterval(id);
  }, [cronJobs]);

  const tokenText = computeTokenText(tokenInput, tokenOutput);
  const projectLabel = computeProjectLabel(sessionKey);
  const bypassSeg = computeBypassSegment(bypassOn);
  const modelSeg = computeModelSegment(model, lastRunModel, lastRunSubstituted);
  const trustSeg = computeTrustSegment(sessionTrust, text);
  const channelSeg = computeChannelPresenceSegment(telegramBound);
  const cronSeg = computeCronActivitySegment(cronJobs, sessionKey, cronNow, text);
  const systemJobSeg = computeSystemJobSegment(systemJobs, sessionKey, text);
  const elapsedLabel = isRunning && elapsed > 0 ? `${elapsed}s` : null;

  const sep = <Text dimColor> · </Text>;

  /*
    The info line attached outside the input box border. It is one line of text, not a Box layout.
    The outer Text's truncate-end cuts the whole line from the right. Splitting it into flex children
    would squash every piece separately and blur them all.

    Order is by priority. When width runs short, the right side (activity and elapsed time) is cut first.
  */
  return (
    <Box paddingX={2}>
      <Text wrap="truncate-end">
        {isRunning && <Text color={COLOR.brand}>● </Text>}
        {projectLabel && <><Text color={COLOR.brand}>{projectLabel}</Text>{sep}</>}
        {/* bypass expands permissions: most visible slot (ahead of warnings), and never truncated. */}
        {bypassSeg && <><Text color={COLOR.danger} bold>{bypassSeg}</Text>{sep}</>}
        {/*
          Warnings sit left of the model and token segments. When width runs short, the right side is cut
          first, so whatever must not be cut comes first.
          Color is warning (same value as danger) + dimColor, to tell it apart from the bright-danger
          fallback badge. Isolation is a state, not a failure.
        */}
        {trustSeg && <><Text color={COLOR.warning} dimColor>{trustSeg}</Text>{sep}</>}
        {channelSeg && <><Text dimColor>{channelSeg}</Text>{sep}</>}
        {cronSeg && <><Text dimColor>{cronSeg}</Text>{sep}</>}
        {systemJobSeg && <><Text dimColor>{systemJobSeg}</Text>{sep}</>}
        {modelSeg && (
          <>
            {modelSeg.isFallback
              ? <Text color={COLOR.danger}>{`⚠ ${modelSeg.label}`}</Text>
              : <Text dimColor>{modelSeg.label}</Text>}
            {sep}
          </>
        )}
        <Text dimColor>{tokenText}</Text>
        {isRunning && activity && <>{sep}<Text dimColor>{activity}</Text></>}
        {elapsedLabel && <>{sep}<Text dimColor>{elapsedLabel}</Text></>}
      </Text>
    </Box>
  );
});

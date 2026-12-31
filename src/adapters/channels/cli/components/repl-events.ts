/**
 * repl-events.ts
 *
 * The events `InkRenderer` sends into the React tree and `useGatewayEvents` turns into reducer actions: name →
 * argument tuple. Both sides type their `emit`/`on` through this map, so a renamed event or a changed argument is a
 * compile error on both ends instead of a silent no-op subscription.
 */
import type { Outgoing } from "../outgoing.js";
import type { EventEmitter } from "node:events";
import type { ModelProfileEntry, PermissionChallengeParams } from "../../../../contracts/gateway/payloads.js";
import type { SessionTrust } from "../../../../contracts/projects/context.js";
import type { CronActivityPayload, CronJobSnapshot } from "../../../../contracts/cron/activity.js";
import type { RunningSystemJob, SystemJobActivityPayload } from "../../../../contracts/gateway/system-job-activity.js";
import type { RunEndSummary } from "../renderer.js";
import type { UsageScreenModel } from "../usage-screen.js";
import type { SkillCatalogEntry } from "../slash-handler.js";
import type { ConversationIndicators, ProjectPrompt } from "./repl-reducer.js";
import type { ConversationChange } from "../ws-repl-client.js";
import type { BuiltinPickerEntry, SkillPickerEntry } from "./SkillPicker.js";
import type { SessionPickerEntry } from "./SessionPicker.js";
import type { ChatEntry } from "./ChatLog.js";

export type DefaultModelMismatchBlockedPayload = {
  savedProfileId: string;
  fallbackProfileId: string;
  profiles: ModelProfileEntry[];
  originalMessage: Outgoing;
};

export type ReplEvents = {
  runStart: [runId: string];
  foreignRunStart: [runId: string, input: string | undefined, channel?: string];
  foreignRunLeft: [runId: string];
  chunk: [delta: string, fullText: string];
  attemptRestart: [runId: string];
  toolStart: [runId: string, toolUseId: string, toolName: string, args: unknown];
  toolDone: [runId: string, toolUseId: string, result: unknown, isError: boolean];
  runEnd: [runId: string, status: "completed" | "failed" | "aborted", summary: RunEndSummary | undefined, error: string | undefined];
  /** Output of a running `!command` so far; `null` once it has ended (T-1067). */
  shellProgress: [text: string | null];
  systemMessage: [text: string, severity: "info" | "warning" | undefined, toolResultText: string | undefined, afterAnswer?: true | undefined];
  thinkingChunk: [text: string];
  thinkingDone: [];
  permissionChallenge: [requestId: string, challenge: PermissionChallengeParams];
  permissionSettled: [requestId: string, reason: string | undefined];
  /** The screen moves to an empty conversation (T-1228); absent `why` is another window's `/clear`. */
  sessionCleared: [why?: ConversationChange, indicators?: ConversationIndicators];
  modelsReceived: [models: ModelProfileEntry[], openPicker: boolean];
  skillsReceived: [skills: SkillPickerEntry[]];
  /** A built-in skill was switched; an open skill picker redraws that row. */
  skillSwitched: [skill: BuiltinPickerEntry];
  sessionsReceived: [sessions: SessionPickerEntry[]];
  projectPrompt: [prompt: ProjectPrompt];
  /** The screen moves to a conversation with these lines (T-1228); absent `why` is this window's `/resume`. */
  sessionRestored: [entries: ChatEntry[], why?: ConversationChange];
  usageOverlay: [model: UsageScreenModel];
  skillCatalog: [skills: SkillCatalogEntry[]];
  modelSet: [profileId: string, model: string];
  defaultModelMismatchBlocked: [payload: DefaultModelMismatchBlockedPayload];
  compacted: [summary: string];
  compactFailed: [reason: string | undefined];
  compactUnresolved: [reason: string];
  compactSkipped: [reason: string];
  cronActivity: [activity: CronActivityPayload];
  systemJobActivity: [activity: SystemJobActivityPayload];
  systemJobsSnapshot: [jobs: readonly RunningSystemJob[]];
  cronJobsSnapshot: [jobs: readonly CronJobSnapshot[]];
  connectionLost: [];
  sessionChanged: [sessionKey: string];
  trustChanged: [trust: SessionTrust | undefined];
  telegramBindingChanged: [bound: boolean];
  bypassChanged: [on: boolean];
  workspaceChanged: [dir: string];
};

export type ReplEventEmitter = EventEmitter<ReplEvents>;

/**
 * useGatewayEvents.ts
 *
 * Dedicated hook that wires gateway events (emitter) to ReplAction.
 * Extracted from ReplApp.tsx, separating rendering from event subscription.
 */
import { useEffect, type Dispatch, type MutableRefObject } from "react";
import type { RunEndSummary } from "../renderer.js";
import type { ModelProfileEntry, PermissionChallengeParams } from "../../../../contracts/gateway/payloads.js";
import type { UsageScreenModel } from "../usage-screen.js";
import type { SessionTrust } from "../../../../contracts/projects/context.js";
import { asRecord } from "../../../../contracts/parse.js";
import type { CronActivityPayload, CronJobSnapshot } from "../../../../contracts/cron/activity.js";
import type { RunningSystemJob, SystemJobActivityPayload } from "../../../../contracts/gateway/system-job-activity.js";
import type { ConversationIndicators, ProjectPrompt, ReplAction } from "./repl-reducer.js";
import type { ConversationChange } from "../ws-repl-client.js";
import type { SkillCatalogEntry } from "../slash-handler.js";
import type { BuiltinPickerEntry, SkillPickerEntry } from "./SkillPicker.js";
import type { SessionPickerEntry } from "./SessionPicker.js";
import type { ChatEntry } from "./ChatLog.js";
import type { CliText } from "../cli-text.js";
import type { DefaultModelMismatchBlockedPayload, ReplEventEmitter } from "./repl-events.js";

function extractToolOutput(result: unknown): string | undefined {
  if (typeof result === "string") return result || undefined;
  if (Array.isArray(result)) {
    const parts = result.map((item: unknown) => {
      if (typeof item === "string") return item;
      const text = asRecord(item)?.["text"];
      return typeof text === "string" ? text : "";
    }).filter(Boolean);
    return parts.length > 0 ? parts.join("\n") : undefined;
  }
  const text = asRecord(result)?.["text"];
  return typeof text === "string" ? text || undefined : undefined;
}

export function useGatewayEvents(params: {
  emitter: ReplEventEmitter;
  onCompact: (() => void) | undefined;
  dispatch: Dispatch<ReplAction>;
  runStartRef: MutableRefObject<number | null>;
  setRunStartTime: (value: number | null) => void;
  compactPendingRef: MutableRefObject<boolean>;
  /** Clears the terminal and remounts `<Static>`; not called for the first join. */
  resetScreen: () => void;
  text: CliText["repl"];
  /** Live output of a running `!command`; `null` when it ended (T-1067). */
  setShellLive?: (text: string | null) => void;
}): void {
  const { setShellLive, emitter, onCompact, dispatch, runStartRef, setRunStartTime, compactPendingRef, resetScreen, text } = params;

  useEffect(() => {
    const onRunStart = (_runId: string) => {
      const now = Date.now();
      runStartRef.current = now;
      setRunStartTime(now);
      dispatch({ type: "RUN_START" });
    };
    // Same start, but the run came from another window of the session: its line is drawn from the event.
    const onForeignRunStart = (_runId: string, input: string | undefined, channel?: string) => {
      const now = Date.now();
      runStartRef.current = now;
      setRunStartTime(now);
      dispatch({
        type: "RUN_START",
        foreign: { ...(input !== undefined ? { input } : {}), ...(channel !== undefined ? { channel } : {}) },
      });
    };
    // No more events of that run will come (this window's conversation changed), so the clock stops too.
    const onForeignRunLeft = (_runId: string) => {
      setRunStartTime(null);
      dispatch({ type: "FOREIGN_RUN_LEFT" });
    };
    const onChunk = (_delta: string, fullText: string) => dispatch({ type: "CHUNK", fullText });
    const onAttemptRestart = (_runId: string) => dispatch({ type: "ATTEMPT_RESTART" });
    const onToolStart = (_runId: string, toolUseId: string, toolName: string, args: unknown) =>
      dispatch({ type: "TOOL_START", toolUseId, toolName, input: args });
    const onToolDone = (_runId: string, toolUseId: string, result: unknown, isError: boolean) => {
      const output = extractToolOutput(result);
      dispatch({ type: "TOOL_DONE", toolUseId, isError, output });
    };
    const onRunEnd = (_runId: string, status: "completed" | "failed" | "aborted", summary?: RunEndSummary, error?: string) => {
      setRunStartTime(null);
      const elapsedMs = runStartRef.current === null ? 0 : Date.now() - runStartRef.current;
      dispatch({
        type: "RUN_END",
        summary,
        error,
        ...(status === "aborted" ? {} : { end: { face: status === "completed" ? "done" : "error", elapsedMs } }),
      });
      if (compactPendingRef.current) {
        dispatch({ type: "COMPACT_START" });
        onCompact?.();
      }
    };
    // The screen is not cleared: the summary is added below the history as a boundary line.
    const onCompacted = (summary: string) => dispatch({ type: "COMPACT_DONE", summary });
    const onCompactFailed = (reason?: string) => {
      dispatch({ type: "COMPACT_FAILED" });
      dispatch({
        type: "ADD_SYSTEM_ENTRY",
        // The reason is shown too: a bare failure sentence left users unable to tell the causes apart,
        // and a structural failure on this path survived into the smoke test.
        text: text.compactFailed(reason),
      });
    };
    // Same release as a failure, but the line must not claim one — the gateway may have compacted.
    const onCompactUnresolved = (reason: string) => {
      dispatch({ type: "COMPACT_FAILED" });
      dispatch({ type: "ADD_SYSTEM_ENTRY", text: text.compactUnresolved(reason) });
    };
    const onCompactSkipped = (reason: string) => {
      dispatch({ type: "COMPACT_SKIPPED" });
      dispatch({
        type: "ADD_SYSTEM_ENTRY",
        text: text.compactSkipped(reason),
      });
    };
    const onThinkingChunk = (text: string) => dispatch({ type: "THINKING_CHUNK", text });
    const onThinkingDone = () => dispatch({ type: "THINKING_DONE" });
    const onPermissionChallenge = (requestId: string, challenge: PermissionChallengeParams) =>
      dispatch({ type: "PERMISSION_CHALLENGE", requestId, challenge });
    const onPermissionSettled = (requestId: string, reason: string | undefined) =>
      dispatch({ type: "PERMISSION_SETTLED", requestId, reason });
    // The old conversation leaves the screen as a whole, so the clear and the remount go before the new lines. The
    // first join has no old conversation: the clear would only take the shell history from before `sponge chat`
    // (T-2190), so its lines are printed below what is there (`changeConversation` in the reducer adds them).
    const clearOldConversation = (why: ConversationChange): void => {
      if (why !== "join") resetScreen();
    };
    // The screen moves to an empty conversation: another window's `/clear` (the same clear and remount as this
    // window's own, `slash-actions.ts`), a `/project` switch to a conversation with no lines yet, or a first join
    // that has none to show.
    const onSessionCleared = (why: ConversationChange = "elsewhere", indicators?: ConversationIndicators) => {
      clearOldConversation(why);
      dispatch({ type: "CONVERSATION_CHANGED", why, entries: [], ...(indicators !== undefined ? { indicators } : {}) });
    };
    const onSystemMessage = (text: string, severity?: "info" | "warning", toolResultText?: string, afterAnswer?: true) =>
      dispatch({
        type: "SYSTEM_MESSAGE",
        text,
        ...(severity ? { severity } : {}),
        ...(toolResultText !== undefined ? { toolResultText } : {}),
        ...(afterAnswer ? { afterAnswer } : {}),
      });
    const onModelsReceived = (models: ModelProfileEntry[], openPicker = true) => dispatch({ type: "MODELS_RECEIVED", models, openPicker });
    const onSkillsReceived = (skills: SkillPickerEntry[]) => dispatch({ type: "SKILL_PICKER_OPEN", skills });
    const onSkillSwitched = (skill: BuiltinPickerEntry) => dispatch({ type: "SKILL_PICKER_SWITCHED", skill });
    const onSessionsReceived = (sessions: SessionPickerEntry[]) => dispatch({ type: "SESSION_PICKER_OPEN", sessions });
    const onProjectPrompt = (prompt: ProjectPrompt) => dispatch({ type: "PROJECT_PROMPT_OPEN", prompt });
    // The screen moves to a conversation with lines (`/resume`, a switch, the first join, another window's
    // `/resume`).
    const onSessionRestored = (entries: ChatEntry[], why: ConversationChange = "resume") => {
      clearOldConversation(why);
      dispatch({ type: "CONVERSATION_CHANGED", why, entries });
    };
    const onUsageOverlay = (model: UsageScreenModel) => dispatch({ type: "USAGE_OVERLAY_OPEN", model });
    const onSkillCatalog = (skills: SkillCatalogEntry[]) => dispatch({ type: "SKILL_CATALOG_SET", skills });
    const onModelSet = (profileId: string, modelDisplay: string) =>
      dispatch({ type: "MODEL_SET", profileId, modelDisplay });
    const onDefaultModelMismatchBlocked = (payload: DefaultModelMismatchBlockedPayload) =>
      dispatch({
        type: "DEFAULT_MODEL_MISMATCH_BLOCKED",
        savedProfileId: payload.savedProfileId,
        fallbackProfileId: payload.fallbackProfileId,
        profiles: payload.profiles,
        originalMessage: payload.originalMessage,
      });
    const onSessionChanged = (key: string) => dispatch({ type: "SET_SESSION_KEY", sessionKey: key });
    const onTrustChanged = (trust: SessionTrust | undefined) =>
      dispatch({ type: "SET_SESSION_TRUST", trust });
    const onTelegramBindingChanged = (bound: boolean) =>
      dispatch({ type: "SET_TELEGRAM_BINDING", telegramBound: bound });
    const onWorkspaceChanged = (dir: string) => dispatch({ type: "SET_WORKSPACE_DIR", workspaceDir: dir });
    const onCronActivity = (activity: CronActivityPayload) =>
      dispatch({ type: "SET_CRON_ACTIVITY", activity });
    const onCronJobsSnapshot = (jobs: readonly CronJobSnapshot[]) =>
      dispatch({ type: "CRON_JOBS_SNAPSHOT", jobs });
    const onSystemJobActivity = (activity: SystemJobActivityPayload) =>
      dispatch({ type: "SYSTEM_JOB_ACTIVITY", activity });
    const onSystemJobsSnapshot = (jobs: readonly RunningSystemJob[]) =>
      dispatch({ type: "SYSTEM_JOBS_SNAPSHOT", jobs });
    // No end event will come, so the elapsed time stops here, as on a run's end.
    const onConnectionLost = () => {
      setRunStartTime(null);
      dispatch({ type: "CONNECTION_LOST" });
    };
    const onBypassChanged = (on: boolean) => dispatch({ type: "SET_BYPASS", bypassOn: on });

    emitter.on("runStart", onRunStart);
    emitter.on("foreignRunStart", onForeignRunStart);
    emitter.on("foreignRunLeft", onForeignRunLeft);
    emitter.on("chunk", onChunk);
    emitter.on("attemptRestart", onAttemptRestart);
    emitter.on("toolStart", onToolStart);
    emitter.on("toolDone", onToolDone);
    emitter.on("runEnd", onRunEnd);
    emitter.on("thinkingChunk", onThinkingChunk);
    emitter.on("thinkingDone", onThinkingDone);
    emitter.on("permissionChallenge", onPermissionChallenge);
    emitter.on("permissionSettled", onPermissionSettled);
    emitter.on("sessionCleared", onSessionCleared);
    emitter.on("systemMessage", onSystemMessage);
    const onShellProgress = (text: string | null) => setShellLive?.(text);
    emitter.on("shellProgress", onShellProgress);
    emitter.on("modelsReceived", onModelsReceived);
    emitter.on("skillsReceived", onSkillsReceived);
    emitter.on("skillSwitched", onSkillSwitched);
    emitter.on("sessionsReceived", onSessionsReceived);
    emitter.on("projectPrompt", onProjectPrompt);
    emitter.on("sessionRestored", onSessionRestored);
    emitter.on("usageOverlay", onUsageOverlay);
    emitter.on("skillCatalog", onSkillCatalog);
    emitter.on("modelSet", onModelSet);
    emitter.on("defaultModelMismatchBlocked", onDefaultModelMismatchBlocked);
    emitter.on("compacted", onCompacted);
    emitter.on("compactFailed", onCompactFailed);
    emitter.on("compactSkipped", onCompactSkipped);
    emitter.on("compactUnresolved", onCompactUnresolved);
    emitter.on("sessionChanged", onSessionChanged);
    emitter.on("trustChanged", onTrustChanged);
    emitter.on("telegramBindingChanged", onTelegramBindingChanged);
    emitter.on("workspaceChanged", onWorkspaceChanged);
    emitter.on("cronActivity", onCronActivity);
    emitter.on("cronJobsSnapshot", onCronJobsSnapshot);
    emitter.on("systemJobActivity", onSystemJobActivity);
    emitter.on("systemJobsSnapshot", onSystemJobsSnapshot);
    emitter.on("connectionLost", onConnectionLost);
    emitter.on("bypassChanged", onBypassChanged);

    return () => {
      emitter.off("runStart", onRunStart);
      emitter.off("foreignRunStart", onForeignRunStart);
      emitter.off("foreignRunLeft", onForeignRunLeft);
      emitter.off("chunk", onChunk);
      emitter.off("attemptRestart", onAttemptRestart);
      emitter.off("toolStart", onToolStart);
      emitter.off("toolDone", onToolDone);
      emitter.off("runEnd", onRunEnd);
      emitter.off("thinkingChunk", onThinkingChunk);
      emitter.off("thinkingDone", onThinkingDone);
      emitter.off("permissionChallenge", onPermissionChallenge);
      emitter.off("permissionSettled", onPermissionSettled);
      emitter.off("sessionCleared", onSessionCleared);
      emitter.off("systemMessage", onSystemMessage);
      emitter.off("shellProgress", onShellProgress);
      emitter.off("modelsReceived", onModelsReceived);
      emitter.off("skillsReceived", onSkillsReceived);
      emitter.off("skillSwitched", onSkillSwitched);
      emitter.off("sessionsReceived", onSessionsReceived);
      emitter.off("projectPrompt", onProjectPrompt);
      emitter.off("sessionRestored", onSessionRestored);
      emitter.off("usageOverlay", onUsageOverlay);
      emitter.off("skillCatalog", onSkillCatalog);
      emitter.off("modelSet", onModelSet);
      emitter.off("defaultModelMismatchBlocked", onDefaultModelMismatchBlocked);
      emitter.off("compacted", onCompacted);
      emitter.off("compactFailed", onCompactFailed);
      emitter.off("compactSkipped", onCompactSkipped);
      emitter.off("compactUnresolved", onCompactUnresolved);
      emitter.off("sessionChanged", onSessionChanged);
      emitter.off("trustChanged", onTrustChanged);
      emitter.off("telegramBindingChanged", onTelegramBindingChanged);
      emitter.off("workspaceChanged", onWorkspaceChanged);
      emitter.off("cronActivity", onCronActivity);
      emitter.off("cronJobsSnapshot", onCronJobsSnapshot);
      emitter.off("systemJobActivity", onSystemJobActivity);
      emitter.off("systemJobsSnapshot", onSystemJobsSnapshot);
      emitter.off("connectionLost", onConnectionLost);
      emitter.off("bypassChanged", onBypassChanged);
    };
    // runStartRef and compactPendingRef are refs; dispatch, resetScreen and text are stable references.
  }, [emitter, onCompact, dispatch, runStartRef, setRunStartTime, compactPendingRef, resetScreen, text]);
}

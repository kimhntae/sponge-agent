/**
 * repl-reducer.ts
 *
 * Single source of truth for REPL TUI state and transitions. A reducer kept apart from rendering
 * (ReplApp.tsx) and event wiring (useGatewayEvents.ts). Only entry ids are non-deterministic
 * (`crypto.randomUUID()`); tests do not compare ids.
 */
import type { ModelProfileEntry, PermissionChallengeParams } from "../../../../contracts/gateway/payloads.js";
import type { SessionTrust } from "../../../../contracts/projects/context.js";
import type { RunEndSummary } from "../renderer.js";
import type { ChatEntry } from "./ChatLog.js";
import type { SkillCatalogEntry } from "../slash-handler.js";
import type { BuiltinPickerEntry, SkillPickerEntry } from "./SkillPicker.js";
import type { SessionPickerEntry } from "./SessionPicker.js";
import { isSkipDryRun, type ConfirmQuestion } from "./ConfirmDialog.js";

/**
 * What `/project` is asking: pick a project to switch to or to delete (`entries` in the skill picker's row
 * shape, under `title` and an optional `hint` line), or confirm one deletion. The CLI entry fills it; the answer goes back through
 * `onProjectPick` / `onProjectDeleteAnswer`.
 *
 * The same slot also carries the yes/no on a skill draft this window's run saved (`skill-draft`, T-1173;
 * the answer goes to `onSkillDraftAnswer`). It shares the slot so that the rule "one window at a time"
 * stays in one field.
 */
export type ProjectPrompt =
  | { readonly kind: "pick"; readonly mode: "use" | "delete"; readonly title: string; readonly hint?: string; readonly entries: SkillPickerEntry[] }
  | { readonly kind: "confirm"; readonly name: string; readonly question: ConfirmQuestion }
  | { readonly kind: "skill-draft"; readonly name: string; readonly question: ConfirmQuestion };
import type { CronActivityPayload, CronJobSnapshot } from "../../../../contracts/cron/activity.js";

/**
 * One user schedule as the status bar knows it (T-185): running, or waiting for `nextRunAtMs`. `projectId`
 * is absent for entries with no known project and for session.init snapshots, which already hold only this
 * window's project.
 */
export type CronJobView = CronJobSnapshot & { readonly projectId?: string };

/**
 * The one window that owns the keys (T-1212). One field, so two windows can never be open — and take the same
 * Enter or Esc — at once: a picker's Enter must not become "allow once" on an approval drawn beside it.
 * Opening goes through `openModal` only; its rank rule is the whole "which window wins" policy.
 */
export type Modal =
  | {
      readonly kind: "confirm";
      readonly requestId: string;
      readonly challenge: PermissionChallengeParams;
      /** A window the approval closed that the user cannot open again; it comes back when the approval closes. */
      readonly after?: Modal;
    }
  | {
      readonly kind: "model-picker";
      /** A draft question the picker closed that the user cannot open again; it comes back when the picker closes. */
      readonly after?: Modal;
    }
  | { readonly kind: "skill-picker"; readonly skills: SkillPickerEntry[] }
  | { readonly kind: "session-picker"; readonly sessions: SessionPickerEntry[] }
  | { readonly kind: "project-prompt"; readonly prompt: ProjectPrompt }
  | { readonly kind: "usage-overlay"; readonly model: UsageScreenModel };
import type { RunningSystemJob, SystemJobActivityPayload } from "../../../../contracts/gateway/system-job-activity.js";
import type { CliText } from "../cli-text.js";
import type { ChatSendRejection, ConversationChange } from "../ws-repl-client.js";
import { shownLine, type Outgoing } from "../outgoing.js";

/** Per-conversation status values a conversation change knows (T-1228). An absent field is left as shown. */
export type ConversationIndicators = {
  readonly bypassOn?: boolean;
  readonly sessionTrust?: SessionTrust | undefined;
  readonly telegramBound?: boolean;
};
import type { UsageScreenModel } from "../usage-screen.js";
import { marked } from "../restore-entries.js";
import { matchesFilledToolNames } from "../../../../core/tools/tool-name-placeholder.js";

/** A run's end the screen keeps showing: finished or failed, and how long it took. */
export type LastRunEnd = { readonly face: "done" | "error"; readonly elapsedMs: number };

export type ReplState = {
  entries: ChatEntry[];
  /** The run's text since the last tool start: what the live area shows and the turn end settles. */
  currentAssistantText: string;
  /**
   * Length of the run's streamed text already settled as entries. `CHUNK` carries the text from the
   * run's start, so only what lies past this length is still live. A tool start settles the text
   * before it, which keeps that text above the tool and starts the later text on a new line.
   */
  settledAssistantLength: number;
  /**
   * Where the run on screen begins in `entries`: the index just past its user line, set when it starts (T-1350).
   * A failover takes the earlier attempt's settled text out of `entries` from here on, and nothing before it — the
   * earlier runs and this run's user line stay. Reset to the list's end when the list is replaced.
   */
  runEntriesFrom: number;
  /**
   * Counts the times entries already settled were changed rather than appended to (T-1350). `<Static>` prints only
   * appended entries, so the screen redraws from the top when this changes (`ReplApp`).
   */
  screenRewrites: number;
  isRunning: boolean;
  /**
   * The channel of the seat that started the run on screen, when it is another seat's (T-950). Its user line
   * and answer carry the same `[<channel>]` mark a redraw gives them. Undefined for this window's own run.
   */
  runChannel: string | undefined;
  activeTools: Map<string, "running" | "done" | "error">;
  activeToolNames: Map<string, string>;
  thinkingText: string | null;
  /**
   * The window that owns the keys, or `null` when the input box does. Pickers are drawn above the input box;
   * the approval and yes/no windows replace it; the `/usage` overlay (text composed by the CLI entry) is written
   * straight to the terminal's alternate screen (see `UsageOverlay.tsx`), not drawn by Ink.
   */
  modal: Modal | null;
  tokenInput: number | null;
  tokenOutput: number | null;
  /** Peak context occupancy of the last run (input + cache tokens). */
  contextOccupied: number | null;
  availableModels: ModelProfileEntry[];
  /** The model the screen shows: the picked one, else the default. It is not what a message carries (`pickedModel`). */
  currentModel: string | undefined;
  currentModelDisplay: string | undefined;
  /**
   * The model the user chose with `/model` in this window; undefined until then. Only this goes out with a message:
   * the gateway takes a model it is sent as the user's choice and tries it first even while it is cooling down, so
   * a default sent along would be tried, and fail, on every message (T-2419). A conversation change keeps it.
   */
  pickedModel: string | undefined;
  /** Model the last completed run actually used. undefined if no run has completed. */
  lastRunModel: string | undefined;
  /** Whether that model ran in place of the one the run was meant for. */
  lastRunSubstituted: boolean;
  /**
   * How the last run ended, for the run-state face (T-2085). Null once the next message goes out, and after an end
   * that is neither: a run the user stopped, or one whose outcome never arrived.
   */
  lastRunEnd: LastRunEnd | null;
  /**
   * Text requested for the input box. The input reacts only when `id` changes, so selecting
   * the same skill twice in a row is not ignored: the change is signalled by id, not text.
   */
  inputPrefill: { text: string; id: number } | null;
  /**
   * Active skills reported by the gateway (typeahead and highlight candidates).
   * Replaced wholesale on session init, approval, and deletion. Undefined until the first list arrives, which is not
   * the same as having no skills: until then an unknown name may be one.
   */
  skillCatalog: SkillCatalogEntry[] | undefined;
  queuedMessages: string[];
  /**
   * Messages typed during compaction that are **not yet sent**. Kept apart from `queuedMessages`
   * (already sent to the server, awaiting run start): mixing them would let `RUN_START` pop a
   * message that was never sent and turn it into a user entry.
   * Once compaction ends, `releaseHeldMessages` sends them in order and clears the list.
   */
  heldMessages: Outgoing[];
  compactPending: boolean;
  isCompacting: boolean;
  /**
   * The compaction boundary line waiting for the current run to end. Auto-compaction is announced just
   * before its run completes, while that run's answer is still streaming text; adding the line at once
   * would print the boundary above the answer it summarised. `RUN_END` adds it after the answer.
   */
  compactNoticeAfterRun: string | null;
  /**
   * Notices about the answer on screen (another model answered, the answer was cut off, a picture it did not see),
   * waiting for the run to end for the same reason as `compactNoticeAfterRun` (T-2428). In arrival order; `RUN_END`
   * adds them between the answer and the compaction boundary.
   */
  noticesAfterRun: ChatEntry[];
  sessionKey: string | undefined;
  /** Session trust coordinates judged by the server. The badge is hidden when unknown (fail-soft). */
  sessionTrust: SessionTrust | undefined;
  /** Whether a Telegram channel is bound to the current project. Unknown is treated as false (no badge). */
  telegramBound: boolean;
  /**
   * Session working directory as a display string. The banner waits for this value and
   * prints it once. undefined if unknown.
   */
  workspaceDir: string | undefined;
  /**
   * Original message blocked by a defaultModel mismatch; re-sent automatically after reselecting a model.
   * One at a time: another blocked message replaces it, and the screen says so (`replacedHeldEntries`).
   * `lineDropped` is set when its line was a queued one, taken off the queue on the refusal (T-430): the
   * re-send then draws a new line, since none is left on screen.
   */
  pendingModelMismatch: { savedProfileId: string; fallbackProfileId: string; originalMessage: Outgoing; lineDropped?: true } | null;
  /**
   * Counts explicit model choices (`MODEL_SET`). `pendingModelMismatch` also clears on a conversation change, which
   * must not re-send the old conversation's message; the re-send effect tells the two apart by this counter.
   */
  modelSetCount: number;
  /**
   * User schedules, one entry per job: a later event for the same job replaces it, so one job's event never
   * hides another job's run. Idle with no next run drops the entry; a session.init snapshot replaces all.
   */
  cronJobs: CronJobView[];
  /**
   * System job runs in progress, one entry per job and scope (a repeated start does not add a second one).
   * A finish removes it; a lost Gateway connection clears all, since their finish can no longer arrive.
   */
  systemJobs: SystemJobActivityPayload[];
  /**
   * `/bypass on` state (spec PM-14, decision D), as the server last reported it: a `session.init` answer, a
   * `/bypass` answer, or a confirmed reset (T-1213). Clearing or swapping the screen does not change it — only
   * those answers do. The default is false until the first answer.
   */
  bypassOn: boolean;
};

export type ReplAction =
  /**
   * A run started. Without `foreign` it is this window's run, whose line waits in `queuedMessages`.
   * With it, another window of the session sent it (T-233): its line comes from `foreign.input`, and this
   * window's queue is left for its own runs.
   */
  | { type: "RUN_START"; foreign?: { input?: string; channel?: string } }
  | { type: "CHUNK"; fullText: string }
  | { type: "ATTEMPT_RESTART" }
  | { type: "TOOL_START"; toolUseId: string; toolName: string; input?: unknown }
  | { type: "TOOL_DONE"; toolUseId: string; isError: boolean; output?: string }
  | { type: "RUN_END"; summary?: RunEndSummary; error?: string; end?: LastRunEnd }
  /**
   * The gateway connection dropped: no end event can arrive for what the screen still waits on (the turn,
   * input queued behind it, a permission question), so the screen closes it with an outcome-unknown line.
   * Not `RUN_END` — the run may still have finished on the gateway.
   */
  | { type: "CONNECTION_LOST" }
  /**
   * This window stopped watching another seat's run because its own conversation changed (T-950 D6): no end
   * event will come for it here. Only the in-progress state is dropped; no line is added — the screen was
   * already cleared or redrawn by the switch.
   */
  | { type: "FOREIGN_RUN_LEFT" }
  | { type: "THINKING_CHUNK"; text: string }
  | { type: "THINKING_DONE" }
  | { type: "PERMISSION_CHALLENGE"; requestId: string; challenge: PermissionChallengeParams }
  /** Another window of the session answered approval `requestId` (T-234). */
  | { type: "PERMISSION_SETTLED"; requestId: string; reason?: string | undefined }
  | { type: "CONFIRM_DISMISS" }
  /** `afterAnswer`: the line is about the answer still on screen as live text, so it waits for the run's end. */
  | { type: "SYSTEM_MESSAGE"; text: string; severity?: "info" | "warning"; toolResultText?: string; afterAnswer?: true }
  | { type: "ADD_USER_ENTRY"; text: string }
  /**
   * The message whose line was just added could not be sent and stays in the input box (T-2273): the line is taken
   * back. Dispatched in the same key event as `ADD_USER_ENTRY`, so the two render as one and the line is never printed.
   */
  | { type: "USER_ENTRY_NOT_SENT"; text: string }
  | { type: "ADD_SYSTEM_ENTRY"; text: string; severity?: "info" | "warning" }
  /**
   * This window is now on another conversation (T-1228): its own `/clear` or `/resume`, a `/project` switch or
   * the first join, or another window's `/clear`/`/resume`. One transition for every cause, so none of them can
   * forget a field: the screen becomes `entries`, and what belonged to the old conversation is dropped. On the first
   * join (`why: "join"`) there is no old conversation, so `entries` go below the lines already there.
   * `indicators` carries the per-conversation status values known at the change; one not carried stays, since
   * the server's own answer sets it (T-1213).
   */
  | { type: "CONVERSATION_CHANGED"; why: ConversationChange; entries: ChatEntry[]; indicators?: ConversationIndicators }
  | { type: "MODELS_RECEIVED"; models: ModelProfileEntry[]; openPicker: boolean }
  | { type: "MODEL_SET"; profileId: string; modelDisplay: string }
  | { type: "MODEL_PICKER_CLOSE" }
  | { type: "SKILL_PICKER_OPEN"; skills: SkillPickerEntry[] }
  | { type: "SKILL_PICKER_CLOSE" }
  | { type: "SESSION_PICKER_OPEN"; sessions: SessionPickerEntry[] }
  | { type: "SESSION_PICKER_CLOSE" }
  | { type: "PROJECT_PROMPT_OPEN"; prompt: ProjectPrompt }
  | { type: "PROJECT_PROMPT_CLOSE" }
  | { type: "USAGE_OVERLAY_OPEN"; model: UsageScreenModel }
  | { type: "USAGE_OVERLAY_CLOSE" }
  | { type: "SKILL_CATALOG_SET"; skills: SkillCatalogEntry[] }
  /** Puts `text` in the input box, replacing what is there. */
  | { type: "INPUT_PREFILL"; text: string }
  | { type: "SKILL_PICKER_PICK"; name: string; tier: SkillPickerEntry["tier"] }
  | { type: "SKILL_PICKER_SWITCHED"; skill: BuiltinPickerEntry }
  | {
      type: "DEFAULT_MODEL_MISMATCH_BLOCKED";
      savedProfileId: string;
      fallbackProfileId: string;
      profiles: ModelProfileEntry[];
      originalMessage: Outgoing;
    }
  | { type: "QUEUE_MESSAGE"; text: string }
  /**
   * The gateway answered a queued message without a run, so no `RUN_START` will take its line (T-430).
   * A deleted project keeps it as the user's line (the warning follows under it); a model mismatch drops it.
   */
  | { type: "QUEUED_SEND_REJECTED"; text: string; reason: ChatSendRejection }
  | { type: "HOLD_MESSAGE"; text: Outgoing }
  | { type: "HELD_CLEAR" }
  | { type: "COMPACT_PENDING" }
  | { type: "COMPACT_START" }
  | { type: "COMPACT_DONE"; summary: string }
  | { type: "COMPACT_FAILED" }
  /**
   * Compaction was not needed: the context already fits the window. It makes the same state
   * transition as failure, but it is a different event.
   */
  | { type: "COMPACT_SKIPPED" }
  | { type: "SET_SESSION_KEY"; sessionKey: string }
  | { type: "SET_SESSION_TRUST"; trust: SessionTrust | undefined }
  | { type: "SET_TELEGRAM_BINDING"; telegramBound: boolean }
  | { type: "SET_WORKSPACE_DIR"; workspaceDir: string }
  | { type: "SET_CRON_ACTIVITY"; activity: CronActivityPayload }
  /** What session.init says about this project's schedules now: replaces the list. */
  | { type: "CRON_JOBS_SNAPSHOT"; jobs: readonly CronJobSnapshot[] }
  | { type: "SYSTEM_JOB_ACTIVITY"; activity: SystemJobActivityPayload }
  /** What session.init says is running now: replaces the list; later activity events add and remove. */
  | { type: "SYSTEM_JOBS_SNAPSHOT"; jobs: readonly RunningSystemJob[] }
  | { type: "SET_BYPASS"; bypassOn: boolean };

/**
 * @param savedModel config's defaultModel (loaded synchronously, before the WS connection and
 *   the models.list round trip), so the screen can name the default before the catalog response. It is not a
 *   choice: messages go without a model and the gateway uses its default.
 */
export function initialState(savedModel?: string): ReplState {
  return {
    entries: [],
    currentAssistantText: "",
    settledAssistantLength: 0,
    runEntriesFrom: 0,
    screenRewrites: 0,
    isRunning: false,
    runChannel: undefined,
    activeTools: new Map(),
    activeToolNames: new Map(),
    thinkingText: null,
    modal: null,
    tokenInput: null,
    tokenOutput: null,
    contextOccupied: null,
    availableModels: [],
    currentModel: savedModel,
    currentModelDisplay: undefined,
    pickedModel: undefined,
    lastRunModel: undefined,
    lastRunSubstituted: false,
    lastRunEnd: null,
    inputPrefill: null,
    skillCatalog: undefined,
    queuedMessages: [],
    heldMessages: [],
    compactPending: false,
    isCompacting: false,
    compactNoticeAfterRun: null,
    noticesAfterRun: [],
    sessionKey: undefined,
    sessionTrust: undefined,
    telegramBound: false,
    workspaceDir: undefined,
    pendingModelMismatch: null,
    modelSetCount: 0,
    cronJobs: [],
    systemJobs: [],
    bypassOn: false,
  };
}

/** Whether the input box may take keys. Any open window owns them instead. */
export function isInputActive(state: ReplState): boolean {
  return state.modal === null;
}

/**
 * An approval outranks everything: a tool is waiting on it, and it cannot be answered behind another window.
 * The model picker comes next, since a forced re-selection holds back a message the user already sent.
 */
function modalRank(modal: Modal): number {
  return modal.kind === "confirm" ? 2 : modal.kind === "model-picker" ? 1 : 0;
}

/** The next text for the input box; the new `id` is what the input reacts to, so the same text twice still counts. */
function nextPrefill(state: ReplState, text: string): NonNullable<ReplState["inputPrefill"]> {
  return { text, id: (state.inputPrefill?.id ?? 0) + 1 };
}

/**
 * The only way a window opens. A higher-ranked window closes the open one; an equal or lower one does not
 * open while another window is open, except that a window of the same kind replaces itself (a new approval
 * replaces the previous one, a `/project` picker hands over to its own yes/no, a draft question is asked
 * again). A draft question arrives on its own at a run's end, so it never replaces a `/project` prompt the
 * user opened.
 */
function openModal(state: ReplState, next: Modal): ReplState {
  const open = state.modal;
  if (open === null) return { ...state, modal: next };
  if (open.kind === next.kind) {
    const draftOverProject = open.kind === "project-prompt" && next.kind === "project-prompt" &&
      next.prompt.kind === "skill-draft" && open.prompt.kind !== "skill-draft";
    if (draftOverProject) return state;
    // A forced picker opened again keeps the draft question the open one was holding.
    if (open.kind === "model-picker" && next.kind === "model-picker" && open.after !== undefined && next.after === undefined) {
      return { ...state, modal: { ...next, after: open.after } };
    }
    return { ...state, modal: next };
  }
  if (modalRank(next) <= modalRank(open)) return state;
  // A forced picker closes a draft question the user cannot open again: keep it for when the picker closes.
  const kept = next.kind === "model-picker" ? keptBehind(open) : undefined;
  return { ...state, modal: next.kind === "model-picker" && kept !== undefined ? { ...next, after: kept } : next };
}

/** Closes the model picker and brings back the draft question it was keeping, if any. */
function closeModelPicker(state: ReplState): ReplState {
  return state.modal?.kind === "model-picker" ? { ...state, modal: state.modal.after ?? null } : state;
}

/** Closes the open window only when it is of `kind`; anything else open stays. */
function closeModal(state: ReplState, kind: Modal["kind"]): ReplState {
  return state.modal?.kind === kind ? { ...state, modal: null } : state;
}

/**
 * The window an approval arriving now should bring back when it closes. Only a window the user cannot open
 * again: a skill-draft question is asked once, at a run's end. A picker the user opened is not kept — they
 * open it again. A replaced approval hands on what it was keeping.
 */
function keptBehindConfirm(open: Modal | null): Modal | undefined {
  if (open?.kind === "confirm" || open?.kind === "model-picker") return open.after;
  return keptBehind(open);
}

/** The window a higher-ranked one must keep: a skill-draft question, asked once at a run's end. */
function keptBehind(open: Modal | null): Modal | undefined {
  return open?.kind === "project-prompt" && open.prompt.kind === "skill-draft" ? open : undefined;
}

/**
 * What takes the keys once an approval closes. A forced model re-selection could not open behind the approval
 * (it ranks lower), so it opens now — otherwise the held-back message would wait with nothing on screen. It
 * comes before a kept draft question: it holds back a message the user already sent.
 */
function afterConfirm(state: ReplState): Modal | null {
  const kept = state.modal?.kind === "confirm" ? state.modal.after : undefined;
  if (state.pendingModelMismatch !== null) return kept !== undefined ? { kind: "model-picker", after: kept } : { kind: "model-picker" };
  return kept ?? null;
}

/**
 * Drops from a tool's result display the lines a notice **raised while that tool ran** already told
 * the user.
 *
 * `cron_create` states its pre-check warning and its session-mode guidance twice: in the tool result
 * the model reads and in a notice the user sees. The model needs its copy, but the screen showed the
 * fact twice, as a tool block (gray) and as a notice. The raw tool result is untouched; only the
 * display is filtered.
 *
 * Which lines are the duplicate is said by the notice itself (`toolResultText`), never inferred from
 * the notice's wording: the two copies are in different languages, and one carries a prefix the other
 * does not (2026-10-13 TC-CRON-02). A notice that names no lines drops nothing.
 *
 * Notices carry no tool id, so a notice counts for every tool still running when it arrives. Two tools
 * running at once would both lose a line only if both printed that exact line.
 *
 * A notice carries the tool's line before the provider boundary fills its tool names, while the output here
 * is filled (T-1181) — so a line matches under any naming, not only byte for byte.
 */
function withoutNoticedLines(entries: readonly ChatEntry[], toolUseId: string, output: string | undefined): string | undefined {
  if (!output) return output;
  const toolIndex = entries.findIndex((e) => e.type === "tool" && e.toolUseId === toolUseId);
  if (toolIndex === -1) return output;
  const noticed = new Set(
    entries
      .slice(toolIndex + 1)
      .flatMap((e) => (e.type === "system" && e.toolResultText !== undefined ? e.toolResultText.split("\n") : []))
      .map((line) => line.trim())
      .filter((line) => line !== ""),
  );
  if (noticed.size === 0) return output;
  const isNoticed = (line: string): boolean =>
    noticed.has(line) || [...noticed].some((template) => matchesFilledToolNames(template, line));
  return output
    .split("\n")
    .filter((line) => !isNoticed(line.trim()))
    .join("\n")
    .trimEnd();
}

/**
 * Builds the reducer with its copy closed over. The reducer stays a `(state, action)` function
 * (deterministic apart from entry ids) and the state carries screen state only — the display language is not state.
 */
export function createReplReducer(text: CliText["repl"]): (state: ReplState, action: ReplAction) => ReplState {
  return (state, action) => reduce(text, state, action);
}

function systemEntry(text: string): ChatEntry {
  return { id: crypto.randomUUID(), type: "system", text };
}

/** The lines that waited for the run to end, in the order they are read below its answer. */
function linesAfterRun(state: ReplState): ChatEntry[] {
  return [
    ...state.noticesAfterRun,
    ...(state.compactNoticeAfterRun !== null ? [systemEntry(state.compactNoticeAfterRun)] : []),
  ];
}

/**
 * The lines that say a held-back message will not be sent, when another blocked message takes its place (T-2277):
 * only one is held, so the earlier one would vanish without a word. A queued line the refusal took off the screen
 * comes back above the notice, since no re-send draws it again. Nothing was held → no lines.
 */
function replacedHeldEntries(held: ReplState["pendingModelMismatch"], text: CliText["repl"]): ChatEntry[] {
  if (held === null) return [];
  const notice = systemEntry(`⚠️ ${text.heldMessageReplaced}`);
  return held.lineDropped === true
    ? [{ id: crypto.randomUUID(), type: "user", text: shownLine(held.originalMessage) }, notice]
    : [notice];
}

/**
 * Closes the turn on screen. Shared by a run's end event and by a dropped connection, which must leave the
 * screen in the same state; they differ only in what a tool without a result says and in the summary
 * (a dropped connection has none).
 */
function endTurn(
  state: ReplState,
  end: { toolResultText: string; summary: RunEndSummary | undefined; error: string | undefined; lastRunEnd?: LastRunEnd | undefined },
): ReplState {
  const assistantEntry: ChatEntry | null = state.currentAssistantText
    ? { id: crypto.randomUUID(), type: "assistant", text: marked(state.currentAssistantText, state.runChannel) }
    : null;
  const errorEntry: ChatEntry | null = end.error
    ? { id: crypto.randomUUID(), type: "system", text: `[error] ${end.error}` }
    : null;
  return {
    ...state,
    isRunning: false,
    runChannel: undefined,
    currentAssistantText: "",
    settledAssistantLength: 0,
    thinkingText: null,
    entries: [
      // Tools with no result when the turn closes are closed too; if left running, the
      // settled-entry print (selectSettledEntries) would wait on them forever.
      ...state.entries.map((e): ChatEntry =>
        e.type === "tool" && e.status === "running"
          ? { ...e, status: "error", output: e.output ?? end.toolResultText }
          : e,
      ),
      ...(assistantEntry ? [assistantEntry] : []),
      ...(errorEntry ? [errorEntry] : []),
      ...linesAfterRun(state),
    ],
    compactNoticeAfterRun: null,
    noticesAfterRun: [],
    activeTools: new Map(),
    activeToolNames: new Map(),
    tokenInput: end.summary?.sessionTotalInput != null
      ? end.summary.sessionTotalInput
      : state.tokenInput,
    tokenOutput: end.summary?.sessionTotalOutput != null
      ? end.summary.sessionTotalOutput
      : state.tokenOutput,
    // The run's summary measured the context before the compaction that ran at its end; keeping it
    // would bring back the warning the compaction just cleared.
    contextOccupied: state.compactNoticeAfterRun !== null
      ? 0
      : end.summary?.contextOccupiedTokens != null
        ? end.summary.contextOccupiedTokens
        : state.contextOccupied,
    // Only a completed run settles what it ran with. Aborted or failed runs keep the prior facts:
    // erasing them adds no information, it only shrinks it.
    // model and substituted are always updated together. Updated separately, a new model could
    // pair with an old mark.
    lastRunModel: end.summary?.model ?? state.lastRunModel,
    lastRunSubstituted: end.summary?.model !== undefined
      ? end.summary.substituted === true
      : state.lastRunSubstituted,
    lastRunEnd: end.lastRunEnd ?? null,
  };
}

/**
 * The one list of what a conversation change drops (T-1228). The new conversation inherits no facts from the old
 * one's runs (text in flight, queue, held input, compaction state, token totals, occupancy, last model) and no
 * open window: an approval or picker of the old conversation must not take keys on the new one.
 *
 * `isRunning` is left alone: this window's own run is stopped by the switch and its end event still comes here,
 * which closes it; another seat's run is left through `FOREIGN_RUN_LEFT`. Indicators not carried stay as the
 * server last reported them (T-1213).
 */
function changeConversation(state: ReplState, entries: ChatEntry[], indicators: ConversationIndicators | undefined): ReplState {
  return {
    ...state,
    entries,
    // A run still drawing (its end event has yet to come) must not reach into the new conversation's lines; with no
    // run the next `RUN_START` sets it.
    runEntriesFrom: state.isRunning ? entries.length : 0,
    currentAssistantText: "",
    settledAssistantLength: 0,
    thinkingText: null,
    queuedMessages: [],
    modal: null,
    // The blocked message belongs to the old conversation; a later model choice must not send it into this one.
    pendingModelMismatch: null,
    tokenInput: null,
    tokenOutput: null,
    contextOccupied: null,
    lastRunModel: undefined,
    lastRunSubstituted: false,
    lastRunEnd: null,
    // A compaction answer of the old conversation is dropped by the client, so a flag left set would trap input.
    isCompacting: false,
    compactPending: false,
    heldMessages: [],
    compactNoticeAfterRun: null,
    noticesAfterRun: [],
    ...(indicators?.bypassOn !== undefined ? { bypassOn: indicators.bypassOn } : {}),
    ...(indicators !== undefined && "sessionTrust" in indicators ? { sessionTrust: indicators.sessionTrust } : {}),
    ...(indicators?.telegramBound !== undefined ? { telegramBound: indicators.telegramBound } : {}),
  };
}

/**
 * A later attempt (failover) answers from scratch and the run view restarted its text buffer, so the live answer and
 * thinking go and the settled length counts from zero again (T-1282). What the earlier attempt settled is sorted too
 * (T-1350): its text is not in the record — only the answering attempt's is written — so it leaves the screen, as on
 * a redraw. Its tools ran and may have had side effects, and the record keeps them, so they stay, marked as an
 * earlier attempt's. A tool still running will get no result (the runtime records it as cut off), so it closes as an
 * error here; left running it would hold every later entry back from printing. Notices stay where they are.
 */
function restartAttempt(state: ReplState, attemptEndedText: string): ReplState {
  const before = state.entries.slice(0, state.runEntriesFrom);
  const ofRun = state.entries.slice(state.runEntriesFrom);
  const kept = ofRun.flatMap((e): ChatEntry[] => {
    if (e.type === "assistant") return [];
    if (e.type !== "tool" || e.earlierAttempt) return [e];
    return [e.status === "running"
      ? { ...e, status: "error", output: e.output ?? attemptEndedText, earlierAttempt: true }
      : { ...e, earlierAttempt: true }];
  });
  const changed = kept.length !== ofRun.length || kept.some((e, i) => e !== ofRun[i]);
  return {
    ...state,
    currentAssistantText: "",
    settledAssistantLength: 0,
    thinkingText: null,
    activeTools: new Map(),
    activeToolNames: new Map(),
    ...(changed ? { entries: [...before, ...kept], screenRewrites: state.screenRewrites + 1 } : {}),
  };
}

function reduce(text: CliText["repl"], state: ReplState, action: ReplAction): ReplState {
  switch (action.type) {
    case "RUN_START": {
      const [ownFirst, ...ownRest] = state.queuedMessages;
      const runChannel = action.foreign?.channel;
      const foreignInput = action.foreign?.input;
      const first = action.foreign ? (foreignInput !== undefined ? marked(foreignInput, runChannel) : undefined) : ownFirst;
      const rest = action.foreign ? state.queuedMessages : ownRest;
      // A line still waiting (its run ended without RUN_END, e.g. the connection dropped) belongs
      // to the earlier run, so it goes before the new user entry, not after the next answer.
      const leftover = linesAfterRun(state);
      const newEntries = first
        ? [...state.entries, ...leftover, { id: crypto.randomUUID(), type: "user" as const, text: first }]
        : leftover.length > 0 ? [...state.entries, ...leftover] : state.entries;
      return {
        ...state,
        isRunning: true,
        lastRunEnd: null,
        runChannel,
        currentAssistantText: "",
        settledAssistantLength: 0,
        runEntriesFrom: newEntries.length,
        thinkingText: null,
        entries: newEntries,
        queuedMessages: rest,
        compactNoticeAfterRun: null,
        noticesAfterRun: [],
      };
    }
    case "CHUNK":
      return { ...state, currentAssistantText: action.fullText.slice(state.settledAssistantLength) };
    case "ATTEMPT_RESTART":
      return restartAttempt(state, text.toolResultAttemptEnded);
    case "TOOL_START": {
      // The text before a tool is settled here, in front of the tool entry. Left live, it would join the
      // answer after the tool into one entry drawn below the tool, with no line break between them.
      // A whitespace-only piece settles nothing: it would print an empty assistant line.
      const preToolEntries: ChatEntry[] = state.currentAssistantText.trim() !== ""
        ? [{ id: crypto.randomUUID(), type: "assistant", text: marked(state.currentAssistantText, state.runChannel) }]
        : [];
      const settledAssistantLength = state.settledAssistantLength + state.currentAssistantText.length;
      const activeTools = new Map(state.activeTools);
      const activeToolNames = new Map(state.activeToolNames);
      activeTools.set(action.toolUseId, "running");
      activeToolNames.set(action.toolUseId, action.toolName);
      const toolEntry: ChatEntry = {
        id: action.toolUseId, type: "tool", toolUseId: action.toolUseId, toolName: action.toolName, input: action.input, status: "running",
      };
      return {
        ...state,
        activeTools,
        activeToolNames,
        currentAssistantText: "",
        settledAssistantLength,
        entries: [...state.entries, ...preToolEntries, toolEntry],
      };
    }
    case "TOOL_DONE": {
      const activeTools = new Map(state.activeTools);
      activeTools.set(action.toolUseId, action.isError ? "error" : "done");
      const output = withoutNoticedLines(state.entries, action.toolUseId, action.output);
      const entries = state.entries.map((e): ChatEntry =>
        e.type === "tool" && e.toolUseId === action.toolUseId
          ? { ...e, status: action.isError ? "error" : "done", output }
          : e,
      );
      return { ...state, activeTools, entries };
    }
    case "RUN_END":
      return endTurn(state, { toolResultText: text.toolResultMissing, summary: action.summary, error: action.error, lastRunEnd: action.end });
    case "CONNECTION_LOST": {
      // No finish event can arrive for a system job the status bar shows as running either.
      const settled = state.systemJobs.length === 0 ? state : { ...state, systemJobs: [] };
      // Each failed reconnect closes another socket; once nothing on screen waits, a repeat changes nothing.
      const asking = state.modal?.kind === "confirm";
      if (!state.isRunning && state.queuedMessages.length === 0 && !asking) return settled;
      const closed = state.isRunning
        ? endTurn(settled, { toolResultText: text.toolResultConnectionLost, summary: undefined, error: undefined })
        : settled;
      return {
        ...closed,
        entries: [
          ...closed.entries,
          // Already sent, so neither dropped nor resent: they stay as the user's lines, and the line below covers
          // their outcome too — their runs' events go to the connection that is gone.
          ...state.queuedMessages.map((queued): ChatEntry => ({ id: crypto.randomUUID(), type: "user", text: queued })),
          { id: crypto.randomUUID(), type: "system", text: text.runConnectionLost, severity: "warning" },
        ],
        queuedMessages: [],
        // An approval's answer could only go back over the gone connection.
        modal: asking ? afterConfirm(closed) : closed.modal,
      };
    }
    case "FOREIGN_RUN_LEFT":
      return {
        ...state,
        isRunning: false,
        runChannel: undefined,
        currentAssistantText: "",
        settledAssistantLength: 0,
        thinkingText: null,
        activeTools: new Map(),
        activeToolNames: new Map(),
      };
    case "THINKING_CHUNK":
      return { ...state, thinkingText: (state.thinkingText ?? "") + action.text };
    case "THINKING_DONE":
      return { ...state, thinkingText: null };
    case "PERMISSION_CHALLENGE": {
      // Ranks highest: whatever window is open closes, so its keys cannot answer the approval.
      const after = keptBehindConfirm(state.modal);
      return openModal(state, {
        kind: "confirm",
        requestId: action.requestId,
        challenge: action.challenge,
        ...(after !== undefined ? { after } : {}),
      });
    }
    case "CONFIRM_DISMISS":
      return state.modal?.kind === "confirm" ? { ...state, modal: afterConfirm(state) } : state;
    case "PERMISSION_SETTLED": {
      // Only the dialog of that request closes; a different approval open here stays.
      if (state.modal?.kind !== "confirm" || state.modal.requestId !== action.requestId) return state;
      // An unanswered pre-check question is not a denial: the check runs and the schedule is saved (T-1945).
      const timedOutLine = isSkipDryRun(state.modal.challenge) ? text.skipDryRunTimedOut : text.permissionTimedOut;
      return {
        ...state,
        modal: afterConfirm(state),
        // Only `timeout` has its own line; an absent or unknown reason keeps the answered-elsewhere line.
        entries: [
          ...state.entries,
          {
            id: crypto.randomUUID(),
            type: "system",
            text: action.reason === "timeout" ? timedOutLine : text.permissionAnsweredElsewhere,
          },
        ],
      };
    }
    case "SYSTEM_MESSAGE": {
      const line: ChatEntry = {
        id: crypto.randomUUID(),
        type: "system",
        text: action.text,
        ...(action.severity ? { severity: action.severity } : {}),
        ...(action.toolResultText !== undefined ? { toolResultText: action.toolResultText } : {}),
      };
      // With no run on screen there is no end to wait for, so the line is added at once.
      return action.afterAnswer && state.isRunning
        ? { ...state, noticesAfterRun: [...state.noticesAfterRun, line] }
        : { ...state, entries: [...state.entries, line] };
    }
    case "ADD_USER_ENTRY":
      return { ...state, entries: [...state.entries, { id: crypto.randomUUID(), type: "user", text: action.text }] };
    case "USER_ENTRY_NOT_SENT": {
      const last = state.entries.at(-1);
      if (last?.type !== "user" || last.text !== action.text) return state;
      return { ...state, entries: state.entries.slice(0, -1) };
    }
    case "ADD_SYSTEM_ENTRY":
      return {
        ...state,
        entries: [
          ...state.entries,
          {
            id: crypto.randomUUID(),
            type: "system",
            text: action.text,
            ...(action.severity ? { severity: action.severity } : {}),
          },
        ],
      };
    case "CONVERSATION_CHANGED":
      // The first join does not clear the screen (T-2190). `<Static>` prints only what is added to the end of its
      // list, so a line printed before the join (a notice, when the answer was slow) must keep its place: replaced,
      // it would swallow the first restored line.
      return changeConversation(
        state,
        action.why === "join" ? [...state.entries, ...action.entries] : action.entries,
        action.indicators,
      );
    case "MODELS_RECEIVED": {
      const def = action.models.find((m) => m.isDefault) ?? action.models[0];
      const received = {
        ...state,
        availableModels: action.models,
        currentModel: state.currentModel ?? def?.profileId,
        currentModelDisplay: state.currentModelDisplay ?? def?.model,
      };
      return action.openPicker ? openModal(received, { kind: "model-picker" }) : received;
    }
    case "MODEL_SET":
      // The user explicitly switched models. Fallback info (lastRunModel/Substituted) from runs made with
      // the previous choice no longer applies, so it is reset the same way as a conversation change does.
      // Otherwise, whenever a run on the new model fails, the status bar stays pinned to the old
      // model for good.
      return {
        ...closeModelPicker(state),
        currentModel: action.profileId,
        currentModelDisplay: action.modelDisplay,
        pickedModel: action.profileId,
        pendingModelMismatch: null,
        modelSetCount: state.modelSetCount + 1,
        lastRunModel: undefined,
        lastRunSubstituted: false,
      };
    case "MODEL_PICKER_CLOSE":
      return closeModelPicker(state);
    case "SKILL_PICKER_OPEN":
      return openModal(state, { kind: "skill-picker", skills: action.skills });
    case "SESSION_PICKER_OPEN":
      return openModal(state, { kind: "session-picker", sessions: action.sessions });
    case "SESSION_PICKER_CLOSE":
      return closeModal(state, "session-picker");
    case "PROJECT_PROMPT_OPEN":
      return openModal(state, { kind: "project-prompt", prompt: action.prompt });
    case "PROJECT_PROMPT_CLOSE":
      return closeModal(state, "project-prompt");
    case "USAGE_OVERLAY_OPEN":
      return openModal(state, { kind: "usage-overlay", model: action.model });
    case "USAGE_OVERLAY_CLOSE":
      return closeModal(state, "usage-overlay");
    case "SKILL_CATALOG_SET":
      return { ...state, skillCatalog: action.skills };
    case "INPUT_PREFILL":
      return { ...state, inputPrefill: nextPrefill(state, action.text) };
    case "SKILL_PICKER_CLOSE":
      return closeModal(state, "skill-picker");
    case "SKILL_PICKER_SWITCHED": {
      // Only the built-in row of that name changes (a project skill may share it). A closed picker stays closed.
      const { modal } = state;
      if (modal?.kind !== "skill-picker") return state;
      const isThatRow = (s: SkillPickerEntry) => s.tier === "builtin" && s.name === action.skill.name;
      if (!modal.skills.some(isThatRow)) return state;
      return { ...state, modal: { ...modal, skills: modal.skills.map((s) => (isThatRow(s) ? action.skill : s)) } };
    }
    case "SKILL_PICKER_PICK":
      // Choices arriving late for a closed picker are ignored. A draft cannot run, so the input box
      // is left alone and the caller shows the original text and approval notice with `show`.
      if (state.modal?.kind !== "skill-picker") return state;
      return action.tier !== "pending"
        ? {
            ...state,
            modal: null,
            inputPrefill: nextPrefill(state, `/${action.name} `),
          }
        : { ...state, modal: null };
    case "DEFAULT_MODEL_MISMATCH_BLOCKED":
      // Behind an open approval the picker does not open yet; it opens when the approval closes (`afterConfirm`).
      return openModal({
        ...state,
        availableModels: action.profiles,
        pendingModelMismatch: {
          savedProfileId: action.savedProfileId,
          fallbackProfileId: action.fallbackProfileId,
          originalMessage: action.originalMessage,
        },
        entries: [
          ...state.entries,
          ...replacedHeldEntries(state.pendingModelMismatch, text),
          {
            id: crypto.randomUUID(),
            type: "system" as const,
            text: `⚠️ ${text.savedModelUnavailable(action.savedProfileId)}`,
          },
        ],
      }, { kind: "model-picker" });
    case "QUEUE_MESSAGE":
      return { ...state, lastRunEnd: null, queuedMessages: [...state.queuedMessages, action.text] };
    case "QUEUED_SEND_REJECTED": {
      // Equal texts look the same on screen, so taking the first equal one gives the same picture.
      const at = state.queuedMessages.indexOf(action.text);
      if (at === -1) return state;
      const queuedMessages = state.queuedMessages.filter((_, i) => i !== at);
      // Only a model mismatch drops the line: the re-send after a model is chosen draws it again. Every other
      // refusal keeps what the user sent on screen, above the notice that says why it did not run (T-465).
      if (action.reason !== "default-model-mismatch") {
        return { ...state, queuedMessages, entries: [...state.entries, { id: crypto.randomUUID(), type: "user", text: action.text }] };
      }
      const pending = state.pendingModelMismatch;
      return {
        ...state,
        queuedMessages,
        pendingModelMismatch: pending !== null && shownLine(pending.originalMessage) === action.text ? { ...pending, lineDropped: true } : pending,
      };
    }
    case "HOLD_MESSAGE":
      return { ...state, heldMessages: [...state.heldMessages, action.text] };
    case "HELD_CLEAR":
      return { ...state, heldMessages: [] };
    case "COMPACT_PENDING":
      return { ...state, compactPending: true };
    case "COMPACT_START":
      return { ...state, isCompacting: true, compactPending: false };
    case "COMPACT_DONE": {
      // The history stays: the summary is a boundary line below it, not a replacement for it.
      const boundary = action.summary ? `[compact] ${action.summary}` : text.compactDone;
      const base = {
        ...state,
        isCompacting: false,
        compactPending: false,
        // Compaction shrinks the context — reset occupancy so the warning clears.
        contextOccupied: 0,
      };
      return state.isRunning
        ? { ...base, compactNoticeAfterRun: boundary }
        : { ...base, entries: [...state.entries, systemEntry(boundary)] };
    }
    case "COMPACT_FAILED":
    case "COMPACT_SKIPPED":
      return { ...state, isCompacting: false };
    case "SET_SESSION_KEY":
      return { ...state, sessionKey: action.sessionKey };
    case "SET_SESSION_TRUST":
      return { ...state, sessionTrust: action.trust };
    case "SET_TELEGRAM_BINDING":
      return { ...state, telegramBound: action.telegramBound };
    case "SET_WORKSPACE_DIR":
      return { ...state, workspaceDir: action.workspaceDir };
    case "SET_CRON_ACTIVITY": {
      const { jobId, projectId, status, nextRunAtMs } = action.activity;
      const others = state.cronJobs.filter((entry) => entry.jobId !== jobId);
      const scope = projectId !== undefined ? { projectId } : {};
      if (status === "running") return { ...state, cronJobs: [...others, { jobId, running: true, ...scope }] };
      if (nextRunAtMs === undefined) {
        return others.length === state.cronJobs.length ? state : { ...state, cronJobs: others };
      }
      return { ...state, cronJobs: [...others, { jobId, running: false, nextRunAtMs, ...scope }] };
    }
    case "CRON_JOBS_SNAPSHOT":
      return { ...state, cronJobs: action.jobs.map((job) => ({ ...job })) };
    case "SYSTEM_JOB_ACTIVITY": {
      const { job, projectId, status } = action.activity;
      const others = state.systemJobs.filter((entry) => entry.job !== job || entry.projectId !== projectId);
      return { ...state, systemJobs: status === "started" ? [...others, action.activity] : others };
    }
    case "SYSTEM_JOBS_SNAPSHOT":
      return {
        ...state,
        systemJobs: action.jobs.map((j) => ({
          job: j.job,
          ...(j.projectId !== undefined ? { projectId: j.projectId } : {}),
          status: "started" as const,
        })),
      };
    case "SET_BYPASS":
      return { ...state, bypassOn: action.bypassOn };
  }
}

/**
 * The blocked message to re-send once model re-selection completes (pending: value → null by a model choice,
 * not by a conversation change), else null.
 * Its user line was already printed when it was first submitted, so the caller sends without adding another.
 */
export function mismatchResendMessage(
  prev: ReplState["pendingModelMismatch"],
  next: ReplState["pendingModelMismatch"],
  chosen = true,
): Outgoing | null {
  return chosen && prev && !next ? prev.originalMessage : null;
}

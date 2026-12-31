/**
 * entrypoints/cli/session-commands.ts
 *
 * The CLI side of the session slash commands `/usage`, `/structure`, `/context`, `/skills` and `/resume`:
 * send the RPC and show the answer. Like `owner-commands.ts`, everything the CLI holds (the RPC client, the
 * renderer, the current session key) is injected, so the entry file only wires and a test drives each
 * command with fakes. The session key is read on every request because `/compact` and a project switch
 * change it.
 */
import type { Locale } from "../../contracts/config/locale.js";
import type { BuiltinPickerEntry, SkillPickerEntry } from "../../adapters/channels/cli/components/SkillPicker.js";
import type { SessionPickerEntry } from "../../adapters/channels/cli/components/SessionPicker.js";
// The picker rows' text without Ink: this module and the window's assembly load without it (T-1573).
import { approvalLine } from "../../core/security/approval-display.js";
import { channelMark, formatClosedAt, oneLineDescription } from "../../adapters/channels/cli/components/picker-row-format.js";
import type { ChatEntry } from "../../adapters/channels/cli/components/ChatLog.js";
import type { ResumeSessionResult } from "../../adapters/channels/cli/ws-repl-client.js";
import { restoreEntries } from "../../adapters/channels/cli/restore-entries.js";
import { cliText } from "../../adapters/channels/cli/cli-text.js";
import { summarizeUsage, type UsageRow } from "../../core/observability/usage-report.js";
import {
  parseContextEntries,
  parseContextInspectResponse,
  parseSessionHistoryResponse,
  parseBuiltinSkills,
  parseUnmetSkills,
  parseSkillApproveResponse,
  parseSkillRestoreResponse,
  parseSkillSetEnabledResponse,
  parseSkillShowResponse,
  parseUsageAggregates,
  readRpcErrorMessage,
  readStringList,
} from "../../contracts/gateway/command-responses.js";
import { observabilityText } from "../../core/observability/observability-text.js";
import { projectIdOfSessionKey, projectSessionKeyPrefix } from "../../core/routing/session-key.js";
import { parseProjectSessionKey } from "../../core/routing/session-key-utils.js";
import { parseSystemJobsUsagePayload } from "../../contracts/gateway/system-jobs-usage.js";
import { renderUsageScreen, type UsageChapter, type UsageScreenModel } from "../../adapters/channels/cli/usage-screen.js";
import { commandText } from "./command-text.js";
import {
  chooseSkillListView,
  formatSkillList,
  formatSkillShow,
  formatSkillSwitched,
  parseSkillCatalog,
  builtinPickerEntry,
  parseSkillEntries,
  readApprovalRecordNewer,
} from "./skill-command.js";
import { readOnlySkills } from "../../core/skills/read-only-skills.js";
import { textAfterName } from "../../core/commands/owner-command-parse.js";
import { structureRequest, type StructureRequest } from "./structure-command.js";
import { errorMessage } from "../../contracts/errors.js";

/** Width of the plain `/usage` output where there is no full screen to measure. */
const PLAIN_COLUMNS = 80;

export type SessionCommandRequest = (
  method:
    | "context.inspect"
    | "usage.get"
    | "systemJobs.usage"
    | "context.set"
    | "context.list"
    | "context.clear"
    | "skill.list"
    | "skill.trash"
    | "skill.show"
    | "skill.approve"
    | "skill.delete"
    | "skill.restore"
    | "skill.setEnabled"
    | "sessions.history"
    | NonNullable<StructureRequest["method"]>,
  params: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

export type SessionCommandDeps = {
  locale: Locale;
  request: SessionCommandRequest;
  /** Prints one system message. */
  show: (text: string) => void;
  /** The session this CLI is in now. */
  sessionKey: () => string;
  /**
   * `/skills new <name> [purpose]`: asks the Gateway for the "draft this skill" turn (`skill.new`). The CLI sends
   * the name and the text after it — the sentence names a tool, and only the Gateway knows the name the session's model calls it by.
   * Returns whether it was sent; when it was not, the notice saying so is already on screen.
   */
  requestSkillNew: (name: string, sessionKey: string, purpose?: string) => boolean;
  /** Opens the skill picker. Absent on renderers that cannot show it (non-TTY). */
  showSkillPicker?: (entries: SkillPickerEntry[]) => void;
  /** Redraws a built-in row of the open picker after `/skills on|off`. Absent without a picker. */
  updateSkillPicker?: (skill: BuiltinPickerEntry) => void;
  /** Opens the `/usage` full screen. Absent on renderers that cannot show it (non-TTY). */
  showUsageOverlay?: (model: UsageScreenModel) => void;
  /** Re-reads the active skill list for typeahead after a change. */
  refreshSkillCatalog: () => void;
  /** `sessions.resume` round trip (`/resume`). Rejects when no answer can come. */
  resumeSession: (sessionKey: string, sessionId: string) => Promise<ResumeSessionResult>;
  /** Opens the `/resume` picker. Absent on renderers that cannot show it (non-TTY). */
  showSessionPicker?: (sessions: SessionPickerEntry[]) => void;
  /** Redraws the screen from a restored conversation. Absent on renderers without a chat screen (non-TTY). */
  restoreSession?: (entries: ChatEntry[]) => void;
};

export type SessionCommandHandlers = {
  usage: () => Promise<void>;
  structure: (args: string) => Promise<void>;
  context: (args: string) => Promise<void>;
  /** `onNotSent` runs before this returns its promise when `new` could not be sent, so the input box can keep the typed line. */
  skills: (args: string, onNotSent?: () => void) => Promise<void>;
  /** `/resume` — lists the conversations closed with `/clear` (picker on a TTY, text otherwise). */
  resume: () => Promise<void>;
  /** A conversation picked in the `/resume` picker: switch to it, then redraw or say why not. */
  resumeTo: (sessionId: string) => Promise<void>;
};

export function createSessionCommandHandlers(deps: SessionCommandDeps): SessionCommandHandlers {
  const text = commandText(deps.locale);
  const resumeText = cliText(deps.locale).resume;
  const pickerText = cliText(deps.locale).sessionPicker;
  const show = deps.show;

  /**
   * The estimated chapter of `/usage`: what fills the context window and how much each part takes.
   *
   * The gateway returns **measurements only** (no body); this code only sorts and formats them.
   * A failure is written into the chapter, so the other chapter still shows.
   */
  async function contextChapter(): Promise<UsageChapter> {
    const title = text.contextBreakdown.title;
    const notice = (line: string): UsageChapter => ({ title, body: { kind: "notice", lines: [line] } });
    try {
      const payload = await deps.request("context.inspect", { sessionKey: deps.sessionKey() });
      const errorMessage = readRpcErrorMessage(payload);
      if (errorMessage !== undefined) return notice(text.contextBreakdown.failed(errorMessage));

      const {
        sections, totalTokens: total, windowTokens, percentOfWindow, toolCount, messageCount,
      } = parseContextInspectResponse(payload);

      if (sections.length === 0) return notice(text.contextBreakdown.empty);

      const notes = [
        ...(windowTokens > 0 ? [text.contextBreakdown.window(windowTokens, percentOfWindow)] : []),
        text.contextBreakdown.counts(toolCount, messageCount),
        text.contextBreakdown.estimateNote,
      ];
      return {
        title,
        body: {
          kind: "context",
          rows: sections.map((s) => ({ label: s.label, tokens: String(s.tokens), percent: s.percentOfTotal })),
          total: { label: text.contextBreakdown.total, tokens: String(total) },
          notes,
        },
      };
    } catch (error) {
      return notice(text.contextBreakdown.failed(errorMessage(error)));
    }
  }

  /**
   * The two measured chapters of `/usage`, from one `usage.get`: this session's token usage per model, then
   * the whole project's (every key under `project:<id>:` — other conversations, distill, daily summary,
   * structure review, compaction, profile check, cron). `usage.get` returns process-wide totals, so rows are
   * picked here; another project's rows never show. A key that names no project yet (before the CLI
   * attaches) picks no project rows instead of the default project's. Amounts are not shown. A failure is
   * written into both chapters.
   */
  async function measuredChapters(): Promise<[UsageChapter, UsageChapter]> {
    const observed = observabilityText(deps.locale).usage;
    const currentKey = deps.sessionKey();
    const projectTitle = observed.projectTitle(projectIdOfSessionKey(currentKey));
    const notice = (title: string, ...lines: string[]): UsageChapter => ({ title, body: { kind: "notice", lines } });
    const failed = (message: string): [UsageChapter, UsageChapter] => [
      notice(observed.title, text.usage.failed(message)),
      notice(projectTitle, text.usage.failed(message)),
    ];
    try {
      const payload = await deps.request("usage.get", { sessionKey: currentKey });
      const errorMessage = readRpcErrorMessage(payload);
      if (errorMessage !== undefined) return failed(errorMessage);
      const aggregates = parseUsageAggregates(payload);
      const parsed = parseProjectSessionKey(currentKey);
      const prefix = parsed ? projectSessionKeyPrefix(parsed.projectId) : undefined;
      const projectRows = prefix === undefined ? [] : aggregates.filter((a) => a.sessionKey.startsWith(prefix));
      return [
        modelsChapter(observed.title, aggregates.filter((a) => a.sessionKey === currentKey), [observed.none, text.usage.emptyHint]),
        modelsChapter(projectTitle, projectRows, [observed.none]),
      ];
    } catch (error) {
      return failed(errorMessage(error));
    }
  }

  /** One measured table: a row per model with its breakdown, a sum row when there is more than one model. */
  function modelsChapter(title: string, rows: UsageRow[], emptyLines: string[]): UsageChapter {
    const observed = observabilityText(deps.locale).usage;
    const summary = summarizeUsage(rows);
    if (summary.models.length === 0) return { title, body: { kind: "notice", lines: emptyLines } };
    const fmt = (n: number): string => n.toLocaleString("en-US");
    return {
      title,
      body: {
        kind: "models",
        headers: text.usage.headers,
        rows: summary.models.map((r) => ({
          label: r.model,
          total: fmt(r.total),
          detail: observed.detail(
            fmt(r.totalInputTokens),
            fmt(r.totalOutputTokens),
            fmt(r.totalCacheReadTokens),
            fmt(r.totalCacheWriteTokens),
          ),
        })),
        ...(summary.models.length > 1 ? { sum: { label: observed.total, total: fmt(summary.total) } } : {}),
      },
    };
  }

  /**
   * The system job chapter of `/usage` (T-174 D8): what sponge's own background work cost over the last
   * 7 and 30 days, every project together. Drawn with the per-model table (one row per period) — the
   * table shape is the same, so no new body kind. A failure, or a Gateway without the method, is written
   * into this chapter only.
   */
  async function systemJobsChapter(): Promise<UsageChapter> {
    const copy = text.usage.systemJobs;
    const notice = (...lines: string[]): UsageChapter => ({ title: copy.title, body: { kind: "notice", lines } });
    try {
      const parsed = parseSystemJobsUsagePayload(await deps.request("systemJobs.usage", {}));
      if (!parsed.ok) return notice(copy.failed("invalid response"));
      const fmt = (n: number): string => n.toLocaleString("en-US");
      return {
        title: copy.title,
        body: {
          kind: "models",
          headers: copy.headers,
          rows: parsed.value.periods.map((period) => ({
            label: copy.period(period.days),
            total: fmt(period.tokens),
            detail: copy.detail(fmt(period.runs), fmt(period.llmCalls)),
          })),
        },
      };
    } catch (error) {
      return notice(copy.failed(errorMessage(error)));
    }
  }

  /**
   * `/usage` — a temporary full screen with four chapters: measured usage per model for this session and
   * for its project, the estimated context breakdown, and sponge's background jobs. Without `showUsageOverlay` (non-TTY) the same
   * model is rendered as plain text and printed as one system message.
   */
  async function usage(): Promise<void> {
    const [[measured, project], estimated, systemJobs] = await Promise.all([
      measuredChapters(),
      contextChapter(),
      systemJobsChapter(),
    ]);
    const model: UsageScreenModel = {
      hint: { keys: ["esc", "q"], text: text.usage.closeHint },
      scrollHint: { keys: ["↑↓", "esc", "q"], text: text.usage.scrollHint },
      chapters: [measured, project, estimated, systemJobs],
    };
    if (deps.showUsageOverlay) {
      deps.showUsageOverlay(model);
      return;
    }
    show(renderUsageScreen(model, { columns: PLAIN_COLUMNS, rows: Number.MAX_SAFE_INTEGER, color: false, closeHint: false }));
  }

  /**
   * `/structure [apply [n,n]|reject|undo|rename <n> <path>]` — the weekly structure proposal (spec WM-04). The Gateway
   * words every answer; a command that does not parse sends nothing.
   */
  async function structure(args: string): Promise<void> {
    const request = structureRequest(args, deps.sessionKey());
    if (request.method === undefined) {
      show(text.structure.usage);
      return;
    }
    try {
      const payload = await deps.request(request.method, request.params);
      show(typeof payload["text"] === "string" ? payload["text"] : "");
    } catch (error) {
      show(text.structure.failed(errorMessage(error)));
    }
  }


  /**
   * `/context [<key> <value> | clear]` — a temporary key-value pair scoped to the session.
   *
   * The three existing layers (`PROJECT.md`, `memory.md`, `todo.md`) are all file-backed **persistent layers**,
   * whereas this layer is defined by its **session lifetime**. Permanent storage already belongs in memory.md.
   *
   * Only set in an owner 1:1 (main) session; the gate decision is made by the gateway (app layer).
   */
  async function context(args: string): Promise<void> {
    const trimmed = args.trim();
    const usageText = text.context.usage;

    try {
      if (trimmed === "clear") {
        await deps.request("context.clear", { sessionKey: deps.sessionKey() });
        show(text.context.cleared);
        return;
      }

      if (trimmed.length === 0) {
        const payload = await deps.request("context.list", { sessionKey: deps.sessionKey() });
        const entries = parseContextEntries(payload);
        if (entries.length === 0) {
          show([text.context.none, usageText].join("\n"));
          return;
        }
        const width = Math.max(...entries.map((e) => e.key.length));
        show(
          [
            text.context.listHeader(entries.length),
            ...entries.map((e) => `  ${e.key.padEnd(width)}  ${e.value}`),
          ].join("\n"),
        );
        return;
      }

      const spaceIdx = trimmed.indexOf(" ");
      if (spaceIdx === -1) {
        show([text.context.valueRequired, usageText].join("\n"));
        return;
      }
      const key = trimmed.slice(0, spaceIdx);
      const value = trimmed.slice(spaceIdx + 1).trim();

      const payload = await deps.request("context.set", { sessionKey: deps.sessionKey(), key, value });
      const errorMessage = readRpcErrorMessage(payload);
      if (errorMessage !== undefined) { show(text.context.setFailed(errorMessage)); return; }
      show(text.context.set(key));
    } catch (error) {
      show(text.context.failed(errorMessage(error)));
    }
  }

  /**
   * `/skills [list|show|approve|new|delete|trash|restore|on|off]`.
   *
   * Only `new` is a **prompt command**: its body must be composed in the conversation, so it uses the model.
   * The other subcommands are Gateway RPC round trips.
   *
   * ⚠️ The `new` instruction must name the `skill_create` tool. An instruction to write the file with bash
   * leaves the model using bash even after the tool exists. The draft then skips pending, so the approval gate
   * becomes meaningless, and a direct write to the active path fails under InjectionWritePolicy.
   */
  async function skills(args: string, onNotSent?: () => void): Promise<void> {
    const tokens = args.trim().split(/\s+/).filter(Boolean);
    const sub = tokens[0];
    // The "--user" flag applies only to approve; it is stripped from the arguments wherever it appears (`new` reads its text itself).
    const toUser = tokens.includes("--user");
    const rest = tokens.slice(1).filter((t) => t !== "--user");
    const name = rest[0];
    const usageText = text.skills.usage;

    try {
      if (!sub || sub === "list") {
        const payload = await deps.request("skill.list", { sessionKey: deps.sessionKey() });
        // No argument opens the picker. Non-TTY renderers lack `showSkillPicker`; empty lists print as text.
        const entries = [
          ...parseSkillEntries(payload),
          ...parseBuiltinSkills(payload).map(builtinPickerEntry),
        ];
        if (!sub && chooseSkillListView(entries, deps.showSkillPicker !== undefined) === "picker") {
          deps.showSkillPicker?.(entries);
          return;
        }
        const active = readStringList(payload, "active");
        const pending = readStringList(payload, "pending");
        // Without a readable field every active skill shows unflagged.
        const needsReapproval = readStringList(payload, "needsReapproval");
        const readOnly = readOnlySkills(parseSkillCatalog(payload) ?? []);
        show(formatSkillList(
          active, pending, text.skills, needsReapproval, readOnly, readApprovalRecordNewer(payload), parseBuiltinSkills(payload),
          parseUnmetSkills(payload),
        ));
        return;
      }

      if (sub === "new") {
        // A flag where the name goes is a mistake: dropping it and going on would hide that. After the name it is text.
        if (!name || tokens[1] !== name) { show(text.skills.usageNew); return; }
        const purpose = textAfterName(args);
        const sent = purpose
          ? deps.requestSkillNew(name, deps.sessionKey(), purpose)
          : deps.requestSkillNew(name, deps.sessionKey());
        // No `await` may come before this: the input box decides what to keep as soon as the submit returns.
        if (!sent) { onNotSent?.(); return; }
        show(text.skills.draftRequested(name));
        return;
      }

      if (sub === "trash") {
        const payload = await deps.request("skill.trash", { sessionKey: deps.sessionKey() });
        const entries = readStringList(payload, "entries");
        show(
          entries.length
            ? `${text.skills.trashHeader(entries.length)}\n${entries.map((e) => `  • ${approvalLine(e)}`).join("\n")}`
            : text.skills.trashEmpty,
        );
        return;
      }

      if (!name) { show(usageText); return; }

      if (sub === "show") {
        const shown = parseSkillShowResponse(await deps.request("skill.show", { sessionKey: deps.sessionKey(), name }));
        show(formatSkillShow(name, shown.tier, shown.content, text.skills, shown.unused));
        return;
      }
      if (sub === "approve") {
        const { userPromoted, userPromotionError } = parseSkillApproveResponse(
          await deps.request("skill.approve", { sessionKey: deps.sessionKey(), name, toUser }),
        );
        let msg = text.skills.activated(name);
        if (toUser) {
          msg += userPromoted
            ? text.skills.promotedToUser
            : text.skills.promotionFailed(userPromotionError ?? text.skills.unknownError);
        }
        // The list after the approval is `/skills list`'s text (T-1172); an unreadable list leaves the line alone.
        try {
          const listed = await deps.request("skill.list", { sessionKey: deps.sessionKey() });
          msg += `\n\n${text.skills.approvedNow}\n${formatSkillList(
            readStringList(listed, "active"),
            readStringList(listed, "pending"),
            text.skills,
            readStringList(listed, "needsReapproval"),
            readOnlySkills(parseSkillCatalog(listed) ?? []),
            readApprovalRecordNewer(listed),
            parseBuiltinSkills(listed),
            parseUnmetSkills(listed),
          )}`;
        } catch (listError) {
          // The approval stands; only the list could not be read, and the line says so.
          msg += `\n\n${text.skills.failed(errorMessage(listError))}`;
        }
        show(msg);
        deps.refreshSkillCatalog();
        return;
      }
      if (sub === "delete") {
        await deps.request("skill.delete", { sessionKey: deps.sessionKey(), name });
        deps.refreshSkillCatalog();
        show(text.skills.deleted(name));
        return;
      }
      if (sub === "restore") {
        const restored = parseSkillRestoreResponse(
          await deps.request("skill.restore", { sessionKey: deps.sessionKey(), entry: name }),
        );
        show(text.skills.restored(restored.skillName ?? name));
        deps.refreshSkillCatalog();
        return;
      }
      if (sub === "on" || sub === "off") {
        const enabled = sub === "on";
        const payload = await deps.request("skill.setEnabled", { sessionKey: deps.sessionKey(), name, enabled });
        const switched = parseSkillSetEnabledResponse(payload);
        show(formatSkillSwitched(name, enabled, switched, text.skills));
        if (switched) deps.updateSkillPicker?.(builtinPickerEntry(switched));
        deps.refreshSkillCatalog();
        return;
      }
      show(usageText);
    } catch (err) {
      show(text.skills.failed(errorMessage(err)));
    }
  }

  /** Session ids the last `/resume` list marked as the conversation in view. */
  let currentIds = new Set<string>();

  /**
   * `/resume` — the refusal checks (run in progress, compaction pending) already ran on the chat screen,
   * which holds that state. An empty list opens nothing. Without a picker (non-TTY) the list is printed
   * as text with a note that picking needs a terminal.
   */
  async function resume(): Promise<void> {
    currentIds = new Set();
    let sessions: SessionPickerEntry[];
    try {
      sessions = parseSessionHistoryResponse(await deps.request("sessions.history", { sessionKey: deps.sessionKey() }));
    } catch (error) {
      show(resumeText.historyFailed(errorMessage(error)));
      return;
    }
    currentIds = new Set(sessions.filter((s) => s.current === true).map((s) => s.sessionId));
    if (sessions.length === 0) {
      show(resumeText.empty);
      return;
    }
    if (deps.showSessionPicker) {
      deps.showSessionPicker(sessions);
      return;
    }
    show(
      [
        resumeText.listHeader(sessions.length),
        ...sessions.map(
          (s) =>
            `  ${formatClosedAt(s.closedAt)}${channelMark(s.channel)}  ${oneLineDescription(s.preview)}` +
            (s.current === true ? `  ${pickerText.current}` : ""),
        ),
        resumeText.pickerNeedsTty,
      ].join("\n"),
    );
  }

  /**
   * Switches to the picked conversation. The screen changes only after the gateway confirmed the switch:
   * a refusal or a failure leaves the current screen and conversation as they are and says why.
   */
  async function resumeTo(sessionId: string): Promise<void> {
    // The list marks the conversation in view as current; the gateway cannot "resume" it (it is the seat), so answer here.
    if (currentIds.has(sessionId)) {
      show(resumeText.alreadyHere);
      return;
    }
    let result: ResumeSessionResult;
    try {
      result = await deps.resumeSession(deps.sessionKey(), sessionId);
    } catch (error) {
      show(resumeText.failed(errorMessage(error)));
      return;
    }
    if (result.ok) {
      deps.restoreSession?.(restoreEntries(result.messages, cliText(deps.locale).restoredToolCutOff));
      show(resumeText.restored);
      // Lines a newer build wrote are on neither the redrawn screen nor the model's record (T-1752).
      const newer = cliText(deps.locale).restoredNewerLines(result.newerLines);
      if (newer !== undefined) show(newer);
      return;
    }
    if (result.reason === "busy") show(resumeText.busy);
    else if (result.reason === "not_found") show(resumeText.notFound);
    else show(resumeText.failed(result.reason));
  }

  return { usage, structure, context, skills, resume, resumeTo };
}

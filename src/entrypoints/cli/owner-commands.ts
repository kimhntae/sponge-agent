/**
 * entrypoints/cli/owner-commands.ts
 *
 * The CLI side of the owner commands `/grants`, `/bypass`, `/browser` and `/project`: parse the text with the
 * grammar every surface shares (`core/commands/owner-command-parse.ts`), send the RPC, and show what
 * the gateway answered. The gateway's owner command service decides and words everything, so a
 * reply here is the same sentence Telegram shows for the same result.
 *
 * - Text that does not parse is answered locally with the usage line; nothing is sent.
 * - A success shows the response's `text`. A refusal shows the error message, which is the service's
 *   sentence.
 * - What the CLI must act on is read from structured fields, never from `text`: the status line from
 *   `on`, the session to switch to from `sessionKey`, the new project's first-run message from `kickoff`.
 */
import type { Locale } from "../../contracts/config/locale.js";
import {
  parseBrowserCommand,
  parseBypassCommand,
  parseGrantsCommand,
  parseProjectCommand,
} from "../../core/commands/owner-command-parse.js";
import { ownerCommandText, projectDeleteExclusions } from "../../core/commands/owner-command-text.js";
import { planProjectDelete } from "../../core/commands/project-delete-plan.js";
import { formatProjectTable, PROJECT_TABLE_PHONE_WIDTH } from "../../core/projects/project-table.js";
import { parseProjectListArchiveDir, parseProjectListEntries, type ProjectListEntry } from "../../contracts/gateway/payloads.js";
import type { ProjectPrompt } from "../../adapters/channels/cli/components/repl-reducer.js";
import type { SkillPickerEntry } from "../../adapters/channels/cli/components/SkillPicker.js";
import { errorMessage } from "../../contracts/errors.js";
import { parseBypassStateResponse, parseProjectSwitchResponse } from "../../contracts/gateway/command-responses.js";
import { requestDraft } from "./first-message.js";

export type OwnerCommandRequest = (
  method:
    | "grants.list"
    | "grants.revoke"
    | "bypass.get"
    | "bypass.set"
    | "project.list"
    | "project.use"
    | "project.new"
    | "project.delete"
    | "browser.login"
    | "browser.clear"
    | "browser.history",
  params?: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

export type OwnerCommandDeps = {
  locale: Locale;
  request: OwnerCommandRequest;
  /** Prints one system message. */
  show: (text: string) => void;
  /** The session this CLI is in now (it changes on a project switch). */
  sessionKey: () => string;
  /**
   * Moves the CLI to another session after a project switch or creation. With `notice` (the gateway's
   * message) the screen is redrawn from the new conversation first and the notice goes below it (T-884);
   * without it the screen is kept. Settles once the switch is done and never rejects; returns whether the
   * window moved. When it did not, the notice saying so is already on screen.
   */
  switchSession: (sessionKey: string, notice?: string) => Promise<boolean>;
  /**
   * Sends a message as a run in `sessionKey` without drawing it as the user's input line; the reply is
   * drawn as usual. A new project's first run goes through it. Returns whether it was sent; when it was not,
   * the notice saying so is already on screen.
   */
  sendMessage: (message: string, sessionKey: string) => boolean;
  /** Reflects the bypass state in the status line. */
  setBypass: (on: boolean) => void;
  /** Shown when a `/bypass` answer has no readable state: the status line is then left as it was. */
  bypassUnreadable: string;
  /** Opens a `/project` picker or the yes/no before a deletion; absent where there is no picker (not a terminal). */
  showProjectPrompt?: (prompt: ProjectPrompt) => void;
  /** The terminal's width, for the `/project list` table. */
  columns?: () => number;
  /** The clock of the table's relative ages. Defaults to the system clock. */
  nowMs?: () => number;
};

export type OwnerCommandHandlers = {
  grants: (args: string) => Promise<void>;
  bypass: (args: string) => Promise<void>;
  browser: (args: string) => Promise<void>;
  project: (args: string) => Promise<void>;
  /** A project picked in a `/project` picker. */
  projectPick: (mode: "use" | "delete", name: string) => Promise<void>;
  /** The yes/no answer before deleting `name`; only yes sends the deletion. */
  projectDeleteAnswer: (name: string, yes: boolean) => Promise<void>;
};

const textOf = (payload: Record<string, unknown>): string => (typeof payload["text"] === "string" ? payload["text"] : "");

export function createOwnerCommandHandlers(deps: OwnerCommandDeps): OwnerCommandHandlers {
  const text = ownerCommandText(deps.locale);
  const nowMs = deps.nowMs ?? Date.now;
  /** The archive folder from the listing behind the open delete picker, for the question a pick opens. */
  let pickerArchiveDir: string | undefined;
  /** Sends one request and shows its text, or the refusal. Returns the payload on success. */
  const send = async (
    method: Parameters<OwnerCommandRequest>[0],
    params: Record<string, unknown>,
    options: { showText?: boolean } = {},
  ): Promise<Record<string, unknown> | undefined> => {
    try {
      const payload = await deps.request(method, params);
      if (options.showText !== false) deps.show(textOf(payload));
      return payload;
    } catch (error) {
      deps.show(errorMessage(error));
      return undefined;
    }
  };

  return {
    /** `/grants [revoke <number>]` — approvals for folders outside the project (Phase B D-B10, spec PM-13). */
    grants: async (args) => {
      const command = parseGrantsCommand(args);
      if (!command.ok) {
        deps.show(text.grants.usage);
        return;
      }
      const sessionKey = deps.sessionKey();
      if (command.value.kind === "list") await send("grants.list", { sessionKey });
      else await send("grants.revoke", { sessionKey, n: command.value.n });
    },

    /** `/bypass [on|off]` — with no argument shows the state (decision A); either answer sets the status line. */
    bypass: async (args) => {
      const command = parseBypassCommand(args);
      if (!command.ok) {
        deps.show(text.bypass.usage);
        return;
      }
      const sessionKey = deps.sessionKey();
      const payload = command.value.kind === "get"
        ? await send("bypass.get", { sessionKey })
        : await send("bypass.set", { sessionKey, on: command.value.on });
      if (!payload) return;
      // Both answers carry the server's state; the status line follows it, or stays put when it cannot be read.
      const on = parseBypassStateResponse(payload);
      if (on === undefined) deps.show(deps.bypassUnreadable);
      else deps.setBypass(on);
    },

    /**
     * `/browser login <url> | clear | history` — the user's own login window, erasing the login state (spec PM-27), or
     * the project browser's visit log (T-1501).
     */
    browser: async (args) => {
      const command = parseBrowserCommand(args);
      if (!command.ok) {
        deps.show(text.browser.usage);
        return;
      }
      const sessionKey = deps.sessionKey();
      if (command.value.kind === "login") await send("browser.login", { sessionKey, url: command.value.url });
      else if (command.value.kind === "clear") await send("browser.clear", { sessionKey });
      else await send("browser.history", { sessionKey });
    },

    /**
     * `/project [list | use <name> | new <name> [description] | delete [<name>]]`. No argument opens the switch
     * picker; `list` prints the status table at the terminal's width; `delete` picks a project (or takes the
     * typed one) and asks yes/no before anything is deleted. Without a picker (not a terminal) no argument
     * prints the table, `delete` without a name is the usage line, and `delete <name>` deletes at once as before.
     * After a creation the CLI moves into the new session like a `use` (the screen is redrawn, the creation
     * message below it) and only then sends the gateway's first-run message there, so the redraw cannot wipe
     * its turn (T-890).
     */
    project: async (args) => {
      const command = parseProjectCommand(args);
      if (!command.ok) {
        deps.show(text.project.usage);
        return;
      }
      const { value } = command;
      if (value.kind === "list") {
        await showTable();
        return;
      }
      if (value.kind === "pick") {
        await openPicker();
        return;
      }
      if (value.kind === "delete") {
        await deleteProject(value.name);
        return;
      }
      if (value.kind === "use") {
        await use(value.name);
        return;
      }
      const params = { name: value.name, ...(value.description ? { purpose: value.description } : {}) };
      const payload = await send("project.new", params, { showText: false });
      if (!payload) return;
      const created = parseProjectSwitchResponse(payload);
      if (created.sessionKey === undefined) {
        deps.show(created.text);
        return;
      }
      const { sessionKey, kickoff } = created;
      const moved = await deps.switchSession(sessionKey, created.text);
      if (kickoff !== undefined) {
        requestDraft({ send: () => moved && deps.sendMessage(kickoff, sessionKey), show: deps.show, text: text.project });
      }
    },

    projectPick: async (mode, name) => {
      if (mode === "use") await use(name);
      else confirmDelete(name, pickerArchiveDir);
    },

    projectDeleteAnswer: async (name, yes) => {
      if (!yes) {
        deps.show(text.project.deleteCancelled);
        return;
      }
      await send("project.delete", { name, confirmed: true });
    },
  };

  /** `project.list` and its rows; undefined after showing the refusal. `entries` is undefined when the rows cannot be read. */
  async function listProjects(): Promise<{ payload: Record<string, unknown>; entries: ProjectListEntry[] | undefined } | undefined> {
    try {
      const payload = await deps.request("project.list", {});
      return { payload, entries: parseProjectListEntries(payload["entries"]) };
    } catch (error) {
      deps.show(errorMessage(error));
      return undefined;
    }
  }

  async function showTable(): Promise<void> {
    const listed = await listProjects();
    if (!listed) return;
    const { payload, entries } = listed;
    if (!entries || entries.length === 0) {
      deps.show(textOf(payload));
      return;
    }
    const table = formatProjectTable(entries, text.project.table, { nowMs: nowMs(), width: deps.columns?.() ?? PROJECT_TABLE_PHONE_WIDTH });
    deps.show(`${table}\n\n${text.project.tableFooter}`);
  }

  async function openPicker(): Promise<void> {
    if (!deps.showProjectPrompt) {
      await showTable();
      return;
    }
    const listed = await listProjects();
    if (!listed) return;
    const { payload, entries } = listed;
    if (!entries || entries.length === 0) {
      // No readable rows: show the gateway's own text, as for an empty list.
      deps.show(textOf(payload));
      return;
    }
    deps.showProjectPrompt({
      kind: "pick",
      mode: "use",
      title: text.project.pickTitle,
      hint: text.project.pickHint,
      entries: entries.map((entry) => pickerRow(entry)),
    });
  }

  /**
   * `/project delete [<name>]`, shown as `planProjectDelete` decides: the pick opens the delete picker, the
   * confirmation the yes/no, and anything else goes to the gateway unconfirmed, which refuses it without touching
   * anything. Without a picker (not a terminal) a name is deleted at once and no name is the usage line.
   */
  async function deleteProject(name: string | undefined): Promise<void> {
    const interactive = deps.showProjectPrompt !== undefined;
    let listed: Awaited<ReturnType<typeof listProjects>>;
    if (interactive) {
      listed = await listProjects();
      if (!listed) return;
      if (name === undefined && (!listed.entries || listed.entries.length === 0)) {
        // No readable rows: show the gateway's own text, as for an empty list.
        deps.show(textOf(listed.payload));
        return;
      }
    }
    const plan = planProjectDelete({ name, interactive, rows: listed?.entries });
    if (plan.kind === "done") {
      if (plan.name === undefined) deps.show(text.project.usage);
      // Where it could ask, this request only fetches the refusal: without `confirmed` the gateway deletes nothing.
      else await send("project.delete", { name: plan.name, ...(interactive ? {} : { confirmed: true }) });
      return;
    }
    const archiveDir = listed ? parseProjectListArchiveDir(listed.payload) : undefined;
    if (plan.kind === "confirm") {
      confirmDelete(plan.name, archiveDir);
      return;
    }
    for (const line of projectDeleteExclusions(text, listed?.entries ?? [])) deps.show(line);
    if (plan.candidates.length === 0) {
      deps.show(text.project.deleteNone);
      return;
    }
    pickerArchiveDir = archiveDir;
    deps.showProjectPrompt?.({
      kind: "pick",
      mode: "delete",
      title: text.project.deletePick,
      entries: plan.candidates.map((entry) => pickerRow(entry)),
    });
  }

  /** `archiveDir` comes from the gateway, which does the move — this process may not share its data folder. */
  function confirmDelete(name: string, archiveDir: string | undefined): void {
    const [title = "", ...lines] = text.project.deleteConfirm(name, archiveDir).split("\n");
    deps.showProjectPrompt?.({
      kind: "confirm",
      name,
      question: { title, lines, yes: text.project.deleteYes, no: text.project.deleteNo, defaultAnswer: false },
    });
  }

  async function use(name: string): Promise<void> {
    // The switch message is held back: the switch redraws the screen, and the message goes below it.
    const payload = await send("project.use", { name }, { showText: false });
    if (!payload) return;
    const used = parseProjectSwitchResponse(payload);
    if (used.sessionKey !== undefined) void deps.switchSession(used.sessionKey, used.text);
    else deps.show(used.text);
  }
}

/** A project as a picker row: its description, and a mark on the one this chat is in. */
function pickerRow(entry: ProjectListEntry): SkillPickerEntry {
  const description = [entry.current ? "●" : "", entry.description ?? ""].filter(Boolean).join(" ");
  return { name: entry.name, tier: "active", ...(description ? { description } : {}) };
}

/**
 * app/commands/owner-command-service.ts
 *
 * The one implementation of the owner commands `/grants`, `/bypass`, `/structure`, `/project`, `/browser` and `/skills`
 * (`contracts/commands/owner-commands.ts`). Both the Telegram adapter and the gateway RPC handlers call
 * it, so each command has one place for:
 *
 *  - **who may run it** — the target's server-recorded facts are gathered here and handed to
 *    `core/security/owner-command-access.ts`;
 *  - **what it means** — e.g. creating a project is create → bind → what follows a creation
 *    (its system jobs), and deleting one goes through `ProjectRemoval`;
 *  - **how the answer reads** — `core/commands/owner-command-text.ts`;
 *  - **which method a parsed command runs** — `dispatch`, so a surface holds no command-to-method table;
 *  - **what comes first** — every command answers a refusal before the notice that this gateway does not
 *    serve it, and a text that did not parse gets the refusal, then that notice, then the usage line
 *    (`answerUnparsed`). A caller that may not run a command never learns whether the gateway has it;
 *  - **what an empty seed means** — a project created without a description keeps an empty identity
 *    (nothing is made up) and one without a tone gets the default tone, whichever surface asked;
 *  - **what follows a creation** — the new project's system jobs and the `gateway.project.new` log, the same
 *    for every creation, and the first-run message (`kickoff`) the surface sends so the agent drafts the
 *    project settings at once;
 *  - **the quick start** — the project made when a message arrives and none exists
 *    (`createQuickStartProject`). It is not an owner command: the channel routing policy
 *    (`app/projects/binding.ts`) causes it, so no caller is judged here. It is therefore not part of
 *    `OwnerCommandAdmin` — only the gateway assembly can reach it — and it makes that one project only. No
 *    first-run message: the message that arrived is the project's first run.
 *
 * Every refusal and every change logs the event the command logged before it moved here
 * (`bypass.rejected`, `bypass.enabled`, `bypass.disabled`, `structure.rejected`, `gateway.project.*`),
 * so a log reader sees the same names whichever surface the command came from.
 */
import type {
  OwnerCommandAdmin,
  OwnerCommandCaller,
  OwnerCommandDenial,
  OwnerCommandFailure,
  OwnerCommandName,
  OwnerCommandRequest,
  OwnerCommandResult,
  OwnerCommandScope,
  OwnerCommandTarget,
  OwnerCommandWord,
  ProjectCreated,
  ProjectCreateRefusal,
  ProjectRemoval,
  ProjectSeed,
  ProjectSummary,
} from "../../contracts/commands/owner-commands.js";
import type { ChannelType } from "../../contracts/channels/chat-type.js";
import type { Locale } from "../../contracts/config/locale.js";
import { NARROWEST_TRUST, type SessionTrust } from "../../contracts/projects/context.js";
import type { StructureCommand, StructureReviewAdmin } from "../../contracts/projects/structure-review.js";
import type { GrantAdmin, ListedGrant } from "../../contracts/security/path-grants.js";
import type { BuiltinSkillAdmin, BuiltinSkillSwitched } from "../../contracts/skills/builtin-admin.js";
import type { SkillDraftAdmin, SkillListing, SkillShown } from "../../contracts/skills/draft-admin.js";
import { formatGrantList, grantTarget } from "../../contracts/security/path-grants.js";
import type { SessionBypassAdmin } from "../../contracts/security/session-bypass.js";
import type { BrowserLoginPort } from "../../contracts/browser/login-port.js";
import type { BrowserVisitLogReader } from "../../contracts/browser/visit-log.js";
import { formatVisitLines, VISIT_HISTORY_LIMIT } from "../../core/browser/visit-lines.js";
import {
  CLI_DEFAULT_CHANNEL_KEY,
  PROJECT_IN_USE_REASON_PREFIX,
  PROJECT_OPEN_ELSEWHERE_REASON_PREFIX,
  PROJECT_UNCONFIRMED_REASON_PREFIX,
  isCliWindowKey,
} from "../../contracts/gateway/admin-params.js";
import { projectNameRuleRefusal } from "../../core/projects/project-name-rule.js";
import { ownerCommandText, projectCreateRefusalText, type OwnerCommandText } from "../../core/commands/owner-command-text.js";
import { defaultTone, trimSeed } from "../../core/projects/project-seed-text.js";
import { identitySummary } from "../../core/projects/lint.js";
import { formatProjectTable, PROJECT_TABLE_PHONE_WIDTH } from "../../core/projects/project-table.js";
import { authorizeOwnerCommand } from "../../core/security/owner-command-access.js";
import { formatSkillSwitched, unusedBuiltinLines } from "../../core/skills/builtin-skill-report.js";
import { describeSkillError } from "../../core/skills/skill-error-text.js";
import { approvalDocument, approvalLine } from "../../core/security/approval-display.js";
import { approvedWithList, renderSkillList } from "../skills/skill-list-render.js";
import { normalizeStoreSessionKey, type StoreSessionKey } from "../../core/routing/session-key.js";
import { describeSessionKey } from "../../core/routing/session-key-view.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import { describeConfigWriteRefusal, isConfigWriteRefusal } from "../../platform/config/config-file.js";
import type { ProjectStore } from "../../platform/projects/store.js";
import { QUICK_START_PROJECT_ID } from "../../platform/projects/templates.js";
import { PROJECT_REGISTRY_UNREADABLE_REASON, type QuickStartCreation } from "../projects/binding.js";

/**
 * The part of the project store the commands use. `archiveDir` is optional so a store double without it
 * still lists; the delete confirmation then names no path.
 */
export type OwnerCommandProjects = Pick<
  ProjectStore,
  "listProjectNames" | "resolveBinding" | "setBinding" | "createProject" | "deleteProject" | "readProjectFile"
> &
  Partial<Pick<ProjectStore, "archiveDir" | "suggestName">>;

/** The connected CLI windows, as the gateway sees them. */
export type CliWindows = {
  /** The project the window with this key has open; undefined when no such window is connected. */
  projectOf(windowKey: string): string | undefined;
  /** Every project a connected window has open, leaving out the connection that asked (when named). */
  openProjects(exceptConnectionId?: string): ReadonlySet<string>;
};

export type OwnerCommandServiceOptions = {
  locale: Locale;
  grants?: GrantAdmin;
  bypass?: SessionBypassAdmin;
  structure?: StructureReviewAdmin;
  projects?: OwnerCommandProjects;
  /** The project browser behind `/browser login|clear|history` (spec PM-27, T-1471, T-1501). Absent: no Chrome wiring. */
  browserLogin?: BrowserLoginPort;
  /** The project browser's visit log behind `/browser history` (T-1501). Absent: the command is unavailable. */
  browserVisits?: BrowserVisitLogReader;
  /** Skill drafts behind `/skills` — the same service the `skill.*` RPC calls. */
  skills?: SkillDraftAdmin;
  /** Turning bundled skills on and off behind `/skills on|off` — the same service `skill.setEnabled` calls. */
  builtinSkills?: BuiltinSkillAdmin;
  /**
   * Full project deletion (busy check + folder move + in-process cleanup). Required: the service has no
   * deletion of its own, so an assembly cannot open a path that deletes without the busy check.
   */
  removeProject: ProjectRemoval;
  /** What follows a creation (gives the project its system jobs). Read at call time. */
  onProjectCreated?: (projectId: string) => void;
  /**
   * What follows a deletion, wherever it was made (T-819): the channel keys the project was bound to, minus
   * the one that asked (that chat gets the deletion result). Read at call time; must not throw.
   */
  onProjectDeleted?: (name: string, unboundKeys: readonly string[]) => void;
  /**
   * The first-run message of a new project (`prompts/project-kickoff.md`), returned with a creation so the
   * surface can send it. Without it a creation returns no kickoff and the agent drafts nothing.
   */
  projectKickoff?: (name: string) => string;
  /**
   * The `sponge chat` windows connected now (T-422). A window's project and the projects any window has
   * open come from the live connections, not from the registry. Without it (tests, Telegram-only wiring)
   * every key reads its registry binding and only the requesting binding blocks a deletion.
   */
  cliWindows?: CliWindows;
  /** The channel the server recorded for a session (attach or run). */
  getSessionChannelType?: (sessionKey: StoreSessionKey) => ChannelType | undefined;
  /** The trust the server recorded for a session. */
  getSessionTrust?: (sessionKey: StoreSessionKey) => SessionTrust | undefined;
  /** A project's last conversation (ISO), for the `/project list` table. Without it the column stays empty. */
  lastConversationAt?: (projectId: string) => string | undefined;
  /** How many user schedules a project has, for the `/project list` table. Without it, 0. */
  scheduledJobCount?: (projectId: string) => number;
  /** The clock of the table's relative ages. Defaults to the system clock. */
  nowMs?: () => number;
  logger?: StructuredLogger;
};

type Fail = OwnerCommandFailure;

/** The command an access rule belongs to, which is also its key in `available`. */
const COMMAND_WORD: Readonly<Record<OwnerCommandName, OwnerCommandWord>> = {
  "grants.list": "grants",
  "grants.revoke": "grants",
  "bypass.get": "bypass",
  "bypass.on": "bypass",
  "bypass.off": "bypass",
  structure: "structure",
  "project.list": "project",
  "project.use": "project",
  "project.create": "project",
  "project.delete": "project",
  "skills.list": "skills",
  "skills.show": "skills",
  "skills.approve": "skills",
  "skills.switch": "skills",
  "browser.login": "browser",
  "browser.clear": "browser",
  "browser.history": "browser",
};

/** The command whose access rules decide whether a caller sees the usage line of a text that did not parse. */
const UNPARSED_PROBE: Readonly<Record<OwnerCommandWord, OwnerCommandName>> = {
  grants: "grants.list",
  bypass: "bypass.get",
  structure: "structure",
  project: "project.list",
  skills: "skills.list",
  browser: "browser.clear",
};

export class OwnerCommandService implements OwnerCommandAdmin {
  readonly available: OwnerCommandAdmin["available"];
  private readonly text: OwnerCommandText;

  constructor(private readonly options: OwnerCommandServiceOptions) {
    this.text = ownerCommandText(options.locale);
    this.available = {
      grants: options.grants !== undefined,
      bypass: options.bypass !== undefined,
      structure: options.structure !== undefined,
      project: options.projects !== undefined,
      skills: options.skills !== undefined,
      browser: options.browserLogin !== undefined,
    };
  }

  admit(
    caller: OwnerCommandCaller,
    command: OwnerCommandName,
    target: { readonly sessionKey?: string; readonly bindingKey?: string },
  ): Fail | undefined {
    const facts =
      target.sessionKey !== undefined
        ? { ...target, ...this.sessionTarget(normalizeStoreSessionKey(target.sessionKey)) }
        : target;
    const access = authorizeOwnerCommand(command, caller, facts);
    if (!access.ok) return this.refusal(command, access.denial);
    const word = COMMAND_WORD[command];
    return this.available[word] ? undefined : this.unavailable(word);
  }

  answerUnparsed(caller: OwnerCommandCaller, name: OwnerCommandWord, target: OwnerCommandScope): Fail {
    const probe = UNPARSED_PROBE[name];
    const blocked = this.admit(caller, probe, probe === "project.list" ? { bindingKey: target.bindingKey } : { sessionKey: target.sessionKey });
    if (blocked) return blocked;
    return this.invalid(this.usage(name));
  }

  async dispatch(caller: OwnerCommandCaller, request: OwnerCommandRequest, target: OwnerCommandScope): Promise<OwnerCommandResult> {
    const { sessionKey, bindingKey } = target;
    switch (request.name) {
      case "grants": {
        const command = request.command;
        return command.kind === "list" ? this.listGrants(caller, sessionKey) : this.revokeGrant(caller, sessionKey, command.n);
      }
      case "bypass": {
        const command = request.command;
        return command.kind === "get" ? this.getBypass(caller, sessionKey) : this.setBypass(caller, sessionKey, command.on);
      }
      case "structure":
        return this.structure(caller, sessionKey, request.command);
      case "project": {
        const command = request.command;
        if (command.kind === "list" || command.kind === "pick") return this.listProjects(caller, bindingKey);
        if (command.kind === "use") return this.useProject(caller, bindingKey, command.name);
        if (command.kind === "new") {
          return this.createProject(caller, bindingKey, { name: command.name, purpose: command.description });
        }
        // A delete without a name is a picker; a surface that sends it here cannot show one: the usage line.
        if (command.name === undefined) return this.answerUnparsed(caller, "project", target);
        return this.deleteProject(caller, bindingKey, command.name, { confirmed: command.confirmed === true });
      }
      case "browser": {
        const command = request.command;
        if (command.kind === "login") return this.browserLogin(caller, sessionKey, command.url);
        return command.kind === "clear" ? this.browserClear(caller, sessionKey) : this.browserHistory(caller, sessionKey);
      }
    }
  }

  // ── /grants ──────────────────────────────────────────────────────────────

  listGrants(caller: OwnerCommandCaller, requestKey: string): OwnerCommandResult<{ grants: ListedGrant[] }> {
    const sessionKey = normalizeStoreSessionKey(requestKey);
    const grants = this.options.grants;
    const refused = this.check("grants.list", caller, { sessionKey });
    if (refused) return refused;
    if (!grants) return this.unavailable("grants");
    const rows = grants.list(sessionKey);
    return { ok: true, grants: rows, text: formatGrantList(rows, this.options.locale) };
  }

  revokeGrant(caller: OwnerCommandCaller, requestKey: string, n: number): OwnerCommandResult<{ revoked: ListedGrant }> {
    const sessionKey = normalizeStoreSessionKey(requestKey);
    const grants = this.options.grants;
    const refused = this.check("grants.revoke", caller, { sessionKey });
    if (refused) return refused;
    if (!grants) return this.unavailable("grants");
    const result = grants.revoke(sessionKey, n);
    if (!result.ok) {
      return this.invalid(result.reason === "not_found" ? this.text.grants.notFound(n) : this.text.grants.saveFailed);
    }
    const scope = result.revoked.scope === "persistent" ? "persistent" : "session";
    return { ok: true, revoked: result.revoked, text: this.text.grants.revoked(scope, grantTarget(result.revoked, this.options.locale)) };
  }

  // ── /browser ─────────────────────────────────────────────────────────────

  async browserLogin(caller: OwnerCommandCaller, requestKey: string, url: string): Promise<OwnerCommandResult<{ host: string }>> {
    const sessionKey = normalizeStoreSessionKey(requestKey);
    const refused = this.check("browser.login", caller, this.sessionTarget(sessionKey));
    if (refused) return refused;
    const browser = this.options.browserLogin;
    if (!browser) return this.unavailable("browser");
    const opened = await browser.openLogin(sessionProject(sessionKey), url);
    // The address is not logged: it may name the account.
    this.options.logger?.info("browser.login_command", { ok: opened.ok, ...(opened.ok ? {} : { reason: opened.reason }) });
    if (opened.ok) return { ok: true, host: opened.host, text: this.text.browser.loginOpened(opened.host) };
    switch (opened.reason) {
      case "address":
        return this.invalid(this.text.browser.refusedAddress(url.slice(0, 200)));
      case "unavailable":
        return this.invalid(this.text.browser.unavailableHere(opened.detail));
      case "failed":
        return this.invalid(this.text.browser.loginFailed(opened.detail));
    }
  }

  async browserClear(caller: OwnerCommandCaller, requestKey: string): Promise<OwnerCommandResult> {
    const sessionKey = normalizeStoreSessionKey(requestKey);
    const refused = this.check("browser.clear", caller, this.sessionTarget(sessionKey));
    if (refused) return refused;
    const browser = this.options.browserLogin;
    if (!browser) return this.unavailable("browser");
    const cleared = await browser.clearLogin(sessionProject(sessionKey));
    this.options.logger?.info("browser.clear_command", { ok: cleared.ok });
    return cleared.ok ? { ok: true, text: this.text.browser.cleared } : this.invalid(this.text.browser.clearFailed(cleared.detail));
  }

  async browserHistory(caller: OwnerCommandCaller, requestKey: string): Promise<OwnerCommandResult> {
    const sessionKey = normalizeStoreSessionKey(requestKey);
    const refused = this.check("browser.history", caller, this.sessionTarget(sessionKey));
    if (refused) return refused;
    const visits = this.options.browserVisits;
    if (!visits) return this.unavailable("browser");
    const lines = visits.recent(sessionProject(sessionKey), VISIT_HISTORY_LIMIT);
    // A count only: the addresses are the user's to see, not the log's.
    this.options.logger?.info("browser.history_command", { lines: lines.length });
    if (lines.length === 0) return { ok: true, text: this.text.browser.historyEmpty };
    return { ok: true, text: [this.text.browser.historyHeader(lines.length), ...formatVisitLines(lines, this.text.browser.visit)].join("\n") };
  }


  // ── /bypass ──────────────────────────────────────────────────────────────

  getBypass(caller: OwnerCommandCaller, requestKey: string): OwnerCommandResult<{ on: boolean }> {
    const sessionKey = normalizeStoreSessionKey(requestKey);
    const bypass = this.options.bypass;
    const refused = this.check("bypass.get", caller, { sessionKey });
    if (refused) return refused;
    if (!bypass) return this.unavailable("bypass");
    const on = bypass.isOn(sessionKey);
    return { ok: true, on, text: this.text.bypass.state(on) };
  }

  setBypass(caller: OwnerCommandCaller, requestKey: string, on: boolean): OwnerCommandResult<{ on: boolean }> {
    const sessionKey = normalizeStoreSessionKey(requestKey);
    const bypass = this.options.bypass;
    const command: OwnerCommandName = on ? "bypass.on" : "bypass.off";
    const target = this.sessionTarget(sessionKey);
    const access = authorizeOwnerCommand(command, caller, target);
    if (!access.ok) {
      this.options.logger?.info("bypass.rejected", { trust: rejectedTrust(access.denial, caller, target) });
      return this.refusal(command, access.denial);
    }
    if (!bypass) return this.unavailable("bypass");
    bypass.set(sessionKey, on);
    this.options.logger?.info(on ? "bypass.enabled" : "bypass.disabled", { via: "command" });
    return { ok: true, on, text: on ? this.text.bypass.turnedOn : this.text.bypass.turnedOff };
  }

  // ── /structure ───────────────────────────────────────────────────────────

  structure(caller: OwnerCommandCaller, requestKey: string, command: StructureCommand): OwnerCommandResult {
    const sessionKey = normalizeStoreSessionKey(requestKey);
    const { structure, projects } = this.options;
    const access = authorizeOwnerCommand("structure", caller, this.sessionTarget(sessionKey));
    if (!access.ok) {
      if (access.denial !== "not-project-session") this.options.logger?.info("structure.rejected", { reason: "not-owner-cli-session" });
      return this.refusal("structure", access.denial);
    }
    if (!structure) return this.unavailable("structure");
    // The project comes from the key alone, so a caller cannot name another project's proposal.
    const { projectId } = describeSessionKey(sessionKey);
    // An unknown project has no folder to act on. An unreadable registry is not an unknown project: it gets the
    // `/project list` answer (T-1681, user decision 2026-11-27).
    const listed = projects?.listProjectNames();
    if (listed && !listed.ok) return this.registryUnreadable();
    if (listed && !listed.value.includes(projectId)) return this.invalid(this.text.structure.unknownProject);
    const text =
      command.kind === "show"
        ? structure.show(projectId)
        : command.kind === "apply"
          ? structure.apply(projectId, command.numbers)
          : command.kind === "reject"
            ? structure.reject(projectId)
            : command.kind === "rename"
              ? structure.rename(projectId, command.number, command.to)
              : structure.undo(projectId);
    return { ok: true, text };
  }

  // ── /project ─────────────────────────────────────────────────────────────

  listProjects(
    caller: OwnerCommandCaller,
    bindingKey: string,
  ): OwnerCommandResult<{ projects: string[]; current: string | undefined; summaries: ProjectSummary[]; archiveDir?: string }> {
    const projects = this.options.projects;
    const refused = this.check("project.list", caller, { bindingKey });
    if (refused) return refused;
    if (!projects) return this.unavailable("project");
    return this.listedProjects(caller, projects, this.boundProject(projects, bindingKey));
  }

  listProjectsInSession(
    caller: OwnerCommandCaller,
    requestKey: string,
  ): OwnerCommandResult<{ projects: string[]; current: string | undefined; summaries: ProjectSummary[]; archiveDir?: string }> {
    const projects = this.options.projects;
    const refused = this.check("project.list", caller, {});
    if (refused) return refused;
    if (!projects) return this.unavailable("project");
    return this.listedProjects(caller, projects, sessionProject(requestKey));
  }

  /** The list answer once `current` (the asking conversation's project) is known — one body for both entries. */
  private listedProjects(
    caller: OwnerCommandCaller,
    projects: OwnerCommandProjects,
    current: string | undefined,
  ): OwnerCommandResult<{ projects: string[]; current: string | undefined; summaries: ProjectSummary[]; archiveDir?: string }> {
    const listed = projects.listProjectNames();
    // An unreadable registry is not "no projects": that answer offers creating one over a file it cannot read (T-1617).
    if (!listed.ok) return this.registryUnreadable();
    const names = listed.value;
    const open = this.openProjects(caller);
    // Count only: the Telegram path logs this too, and its policy keeps project names out of the logs.
    this.options.logger?.info("gateway.project.list", { count: names.length });
    const summaries = names.map((name) => this.summarize(projects, names, current, open, name));
    const text =
      names.length === 0
        ? this.text.project.none
        : [
            formatProjectTable(summaries, this.text.project.table, {
              nowMs: (this.options.nowMs ?? Date.now)(),
              width: PROJECT_TABLE_PHONE_WIDTH,
            }),
            "",
            this.text.project.tableFooter,
          ].join("\n");
    const archiveDir = projects.archiveDir;
    return { ok: true, projects: names, current, summaries, text, ...(archiveDir !== undefined ? { archiveDir } : {}) };
  }

  /** One table row. `deletable` is the check `deleteProject` makes first, so the two cannot disagree. */
  private summarize(
    projects: OwnerCommandProjects,
    names: readonly string[],
    current: string | undefined,
    open: ReadonlySet<string>,
    name: string,
  ): ProjectSummary {
    const description = this.readDescription(projects, name);
    const lastActiveAt = this.options.lastConversationAt?.(name);
    // `name` comes from `names`, so the refusal is never `unknown` here.
    const refusal = deletionRefusal(names, current, open, name);
    return {
      name,
      current: name === current,
      ...(description !== undefined ? { description } : {}),
      ...(lastActiveAt !== undefined ? { lastActiveAt } : {}),
      scheduledJobs: this.options.scheduledJobCount?.(name) ?? 0,
      deletable: refusal === undefined,
      ...(refusal === "in-use" || refusal === "open-elsewhere" ? { deleteRefusal: refusal } : {}),
    };
  }

  /**
   * The project the requesting binding is in: for a CLI window its live connection's project, otherwise
   * (or when that window is not connected) the registry binding the key writes to.
   */
  private boundProject(projects: OwnerCommandProjects, bindingKey: string): string | undefined {
    const windowProject = isCliWindowKey(bindingKey) ? this.options.cliWindows?.projectOf(bindingKey) : undefined;
    return windowProject ?? projects.resolveBinding(registryKey(bindingKey));
  }

  /**
   * The projects the other connected CLI windows have open; empty without the window view. The asking
   * connection is left out: its own project is the binding the in-use rule already checks.
   */
  private openProjects(caller: OwnerCommandCaller): ReadonlySet<string> {
    const asking = caller.source === "gateway-connection" ? caller.connectionId : undefined;
    return this.options.cliWindows?.openProjects(asking) ?? new Set();
  }

  /** The one-line description from the project's `PROJECT.md`; an unreadable file only leaves the cell empty. */
  private readDescription(projects: OwnerCommandProjects, name: string): string | undefined {
    try {
      const projectMd = projects.readProjectFile(name, "PROJECT.md");
      return projectMd === undefined ? undefined : identitySummary(projectMd);
    } catch (error) {
      // Logs carry no project names (A-06), and an error message may hold the path, so only the error kind.
      this.options.logger?.warn("gateway.project.describe_failed", {
        error: error instanceof Error ? error.name : typeof error,
      });
      return undefined;
    }
  }

  useProject(caller: OwnerCommandCaller, bindingKey: string, name: string): OwnerCommandResult<{ current: string }> {
    const projects = this.options.projects;
    const refused = this.check("project.use", caller, { bindingKey });
    if (refused) return refused;
    if (!projects) return this.unavailable("project");
    const previous = this.boundProject(projects, bindingKey);
    if (!projects.setBinding(registryKey(bindingKey), name)) {
      return this.projectFailed(this.text.project.reasons.notFound(name), this.text.project.createHint(name), `project not found: ${name}`);
    }
    // Logs carry no project names (A-06).
    this.options.logger?.info("gateway.project.use", { channelKey: bindingKey });
    return { ok: true, current: name, text: this.text.project.switched(name, previous) };
  }

  createProject(caller: OwnerCommandCaller, bindingKey: string, seed: ProjectSeed): OwnerCommandResult<ProjectCreated> {
    const projects = this.options.projects;
    const refused = this.check("project.create", caller, { bindingKey });
    if (refused) return refused;
    if (!projects) return this.unavailable("project");
    const { name } = seed;
    // No description means an empty identity, never a made-up one; the agent asks for it.
    const purpose = trimSeed(seed.purpose);
    const tone = trimSeed(seed.tone) ?? defaultTone(this.options.locale);
    const previous = this.boundProject(projects, bindingKey);
    const failed = this.makeProject(projects, name, tone, purpose);
    if (failed) return failed;
    projects.setBinding(registryKey(bindingKey), name);
    this.afterCreation(name, bindingKey, purpose);
    const kickoff = this.options.projectKickoff?.(name);
    return {
      ok: true,
      current: name,
      ...(previous !== undefined && previous !== name ? { previous } : {}),
      ...(kickoff !== undefined ? { kickoff } : {}),
      text: this.text.project.created(name, previous),
    };
  }

  checkProjectName(name: string): string | undefined {
    const rule = projectNameRuleRefusal(name);
    if (rule === undefined) return undefined;
    // The suggestion needs the registry, so it comes from the store (the same one `createProject` asks).
    const suggestion = rule.kind === "invalid_name" ? this.options.projects?.suggestName?.(name) : undefined;
    const refusal: ProjectCreateRefusal = suggestion !== undefined ? { kind: "invalid_name", suggestion } : rule;
    return projectCreateRefusalText(this.text, name, refusal);
  }

  createProjectDetached(caller: OwnerCommandCaller, seed: ProjectSeed): OwnerCommandResult<{ created: string; kickoff?: string }> {
    const projects = this.options.projects;
    const refused = this.check("project.create", caller, {});
    if (refused) return refused;
    if (!projects) return this.unavailable("project");
    const { name } = seed;
    const purpose = trimSeed(seed.purpose);
    const tone = trimSeed(seed.tone) ?? defaultTone(this.options.locale);
    const failed = this.makeProject(projects, name, tone, purpose);
    if (failed) return failed;
    // No binding: the asking conversation keeps its project and its session key.
    this.afterCreation(name, "detached", purpose);
    const kickoff = this.options.projectKickoff?.(name);
    return { ok: true, created: name, ...(kickoff !== undefined ? { kickoff } : {}), text: this.text.project.createdDetached(name) };
  }

  /**
   * The quick start's creation (file header): no caller is judged, nothing is bound and no kickoff is made. A
   * refusal comes back with the store's own reason; the routing policy reads `exists` as a lost race.
   */
  createQuickStartProject(channelKey: string): QuickStartCreation {
    const projects = this.options.projects;
    if (!projects) return { ok: false, exists: false, reason: "project commands are not available" };
    const created = projects.createProject({ name: QUICK_START_PROJECT_ID, tone: defaultTone(this.options.locale) });
    if (!created.ok) return { ok: false, exists: created.refusal?.kind === "exists", reason: created.reason };
    this.afterCreation(QUICK_START_PROJECT_ID, channelKey, undefined);
    return { ok: true };
  }

  /** What follows every creation, whichever entry made it. */
  private afterCreation(name: string, channelKey: string, purpose: string | undefined): void {
    this.options.onProjectCreated?.(name);
    // Logs carry no project names (A-06).
    this.options.logger?.info("gateway.project.new", { channelKey, described: purpose !== undefined });
  }

  /** The store creation both command entries share; a refusal comes back worded, success as undefined. */
  private makeProject(projects: OwnerCommandProjects, name: string, tone: string, purpose: string | undefined): Fail | undefined {
    const created = projects.createProject({ name, tone, purpose });
    if (created.ok) return undefined;
    const shown = created.refusal ? projectCreateRefusalText(this.text, name, created.refusal) : created.reason;
    return this.projectFailed(shown, "", created.reason);
  }

  async deleteProject(
    caller: OwnerCommandCaller,
    bindingKey: string,
    name: string,
    options: { readonly confirmed?: boolean } = {},
  ): Promise<OwnerCommandResult<{ deleted: string; archivedTo?: string }>> {
    const projects = this.options.projects;
    const refused = this.check("project.delete", caller, { bindingKey });
    if (refused) return refused;
    if (!projects) return this.unavailable("project");
    return this.removeNamed(caller, projects, this.boundProject(projects, bindingKey), name, bindingKey, options.confirmed === true);
  }

  async deleteProjectInSession(
    caller: OwnerCommandCaller,
    requestKey: string,
    name: string,
  ): Promise<OwnerCommandResult<{ deleted: string; archivedTo?: string }>> {
    const projects = this.options.projects;
    const refused = this.check("project.delete", caller, {});
    if (refused) return refused;
    if (!projects) return this.unavailable("project");
    // No asking key to leave out of the deletion notice: the asking conversation is refused as in use when it
    // is in that project, so it is never among the keys the deletion unbinds.
    return this.removeNamed(caller, projects, sessionProject(requestKey), name, undefined, true);
  }

  /**
   * The deletion once `current` (the asking conversation's project, refused as in use) is known. `askingKey`
   * is the asking chat's binding key, left out of `onProjectDeleted` because that chat gets the result.
   * `confirmed` is judged last of the refusals: an unconfirmed request still hears why a project cannot go.
   */
  private async removeNamed(
    caller: OwnerCommandCaller,
    projects: OwnerCommandProjects,
    current: string | undefined,
    name: string,
    askingKey: string | undefined,
    confirmed: boolean,
  ): Promise<OwnerCommandResult<{ deleted: string; archivedTo?: string }>> {
    // An unreadable registry is not an unknown name: it gets the `/project list` answer and nothing is deleted
    // (T-1681, user decision 2026-11-27).
    const listed = projects.listProjectNames();
    if (!listed.ok) return this.registryUnreadable();
    const refusal = deletionRefusal(listed.value, current, this.openProjects(caller), name);
    if (refusal === "unknown") return this.projectFailed(this.text.project.reasons.notFound(name), "", `project not found: ${name}`);
    if (refusal === "in-use") {
      const reason = `${PROJECT_IN_USE_REASON_PREFIX} ${name} — switch to another project first`;
      this.options.logger?.info("gateway.project.delete_refused", { reason });
      return this.projectFailed(this.text.project.reasons.inUse(name), this.text.project.switchFirstHint, reason);
    }
    if (refusal === "open-elsewhere") {
      // The reason carries the name like the in-use reason above (the same refusal event both ways).
      const reason = `${PROJECT_OPEN_ELSEWHERE_REASON_PREFIX} ${name} — close that window or switch it to another project first`;
      this.options.logger?.info("gateway.project.delete_refused", { reason });
      return this.projectFailed(this.text.project.reasons.openElsewhere(name), "", reason);
    }
    if (!confirmed) {
      const reason = `${PROJECT_UNCONFIRMED_REASON_PREFIX} ${name} — send confirmed: true once the user decided`;
      this.options.logger?.info("gateway.project.delete_refused", { reason });
      return this.projectFailed(this.text.project.reasons.unconfirmed(name), "", reason);
    }
    const removed = await this.options.removeProject(name);
    if (!removed.ok) {
      if (removed.kind === "refused") {
        this.options.logger?.info("gateway.project.delete_refused", { reason: removed.reason });
      } else {
        this.options.logger?.warn("gateway.project.delete_failed", { reason: removed.reason });
      }
      return this.projectFailed(this.removalReason(name, removed), "", removed.reason);
    }
    const archived = removed.archivedTo !== undefined ? { archivedTo: removed.archivedTo } : {};
    this.options.logger?.info("gateway.project.delete", { ...archived });
    this.options.onProjectDeleted?.(
      name,
      (removed.unboundKeys ?? []).filter((key) => key !== askingKey),
    );
    return { ok: true, deleted: name, ...archived, text: this.text.project.deleted(name, removed.archivedTo) };
  }

  // ── /skills ──────────────────────────────────────────────────────────────
  // The skills root comes from `sessionKey` alone (the project the chat is bound to), so a caller cannot
  // name another project's drafts. What the draft service refuses is worded by `skill-error-text.ts`, the
  // copy the `skill.*` RPC uses, so a refusal reads the same in the CLI and in a chat.

  async listSkills(
    caller: OwnerCommandCaller,
    requestKey: string,
  ): Promise<OwnerCommandResult<{ listing: SkillListing }>> {
    const sessionKey = normalizeStoreSessionKey(requestKey);
    const skills = this.options.skills;
    const refused = this.check("skills.list", caller, { sessionKey });
    if (refused) return refused;
    if (!skills) return this.unavailable("skills");
    const rendered = await renderSkillList(skills, sessionKey, this.options.locale, this.options.builtinSkills);
    if (!rendered.ok) return this.invalid(describeSkillError(rendered.error, this.options.locale));
    return { ok: true, listing: rendered.value.listing, text: rendered.value.text };
  }

  async showSkill(
    caller: OwnerCommandCaller,
    requestKey: string,
    name: string,
  ): Promise<OwnerCommandResult<SkillShown>> {
    const sessionKey = normalizeStoreSessionKey(requestKey);
    const skills = this.options.skills;
    const refused = this.check("skills.show", caller, { sessionKey });
    if (refused) return refused;
    if (!skills) return this.unavailable("skills");
    const result = await skills.show(sessionKey, name);
    if (!result.ok) return this.invalid(describeSkillError(result.error, this.options.locale));
    const { content, tier, unused } = result.value;
    const isDraft = tier === "pending";
    const shownName = approvalLine(name);
    const header =
      tier === "user" || tier === "bundled"
        ? this.text.skills.showHeaderReadOnly(tier === "user", shownName)
        : this.text.skills.showHeader(isDraft, shownName);
    // The file as a document, so a line of it cannot pass for the approve line below; `content` stays as stored (T-2043).
    const notice = unused === undefined ? [] : unusedBuiltinLines(name, unused, this.text.skills.builtin);
    const shown = [header, ...notice, approvalDocument(content).join("\n")].join("\n");
    return { ok: true, content, tier, text: isDraft ? `${shown}\n\n${this.text.skills.approveHint(shownName)}` : shown };
  }

  async approveSkill(
    caller: OwnerCommandCaller,
    requestKey: string,
    name: string,
  ): Promise<OwnerCommandResult<{ skillName: string }>> {
    const sessionKey = normalizeStoreSessionKey(requestKey);
    const skills = this.options.skills;
    const refused = this.check("skills.approve", caller, { sessionKey });
    if (refused) return refused;
    if (!skills) return this.unavailable("skills");
    const result = skills.approve(sessionKey, name);
    if (!result.ok) return this.invalid(describeSkillError(result.error, this.options.locale));
    // The list after the approval is the same text as `/skills list` (T-1172); a list that cannot be read
    // leaves the approval line alone.
    const approved = this.text.skills.approved(result.value.skillName);
    return { ok: true, skillName: result.value.skillName, text: await approvedWithList(skills, sessionKey, this.options.locale, approved, this.options.builtinSkills) };
  }

  async switchSkill(
    caller: OwnerCommandCaller,
    requestKey: string,
    name: string,
    enabled: boolean,
  ): Promise<OwnerCommandResult<{ switched: BuiltinSkillSwitched }>> {
    const sessionKey = normalizeStoreSessionKey(requestKey);
    const builtinSkills = this.options.builtinSkills;
    const refused = this.check("skills.switch", caller, { sessionKey });
    if (refused) return refused;
    if (!builtinSkills) return this.unavailable("skills");
    try {
      const result = await builtinSkills.setEnabled(sessionKey, name, enabled);
      if (!result.ok) return this.invalid(describeSkillError(result.error, this.options.locale));
      return { ok: true, switched: result.value, text: formatSkillSwitched(name, enabled, result.value, this.text.skills.builtin) };
    } catch (err) {
      // Nothing was saved and the owner can act on the reason; any other failure is the surface's to report.
      if (isConfigWriteRefusal(err)) return this.invalid(describeConfigWriteRefusal(err, this.options.locale));
      throw err;
    }
  }

  // ── helpers ──────────────────────────────────────────────────────────────

  /** The usage line of a command; only asked after the caller was accepted and the command is served. */
  private usage(name: OwnerCommandWord): string {
    if (name === "structure") return this.options.structure?.usage() ?? this.text.unavailable.structure;
    return this.text[name].usage;
  }

  private sessionTarget(sessionKey: StoreSessionKey): OwnerCommandTarget {
    const recordedChannel = this.options.getSessionChannelType?.(sessionKey);
    const recordedTrust = this.options.getSessionTrust?.(sessionKey);
    return {
      sessionKey,
      ...(recordedChannel !== undefined ? { recordedChannel } : {}),
      ...(recordedTrust !== undefined ? { recordedTrust } : {}),
    };
  }

  /** Runs the access rules for a command that has no refusal log of its own. */
  private check(command: OwnerCommandName, caller: OwnerCommandCaller, target: OwnerCommandTarget): Fail | undefined {
    const access = authorizeOwnerCommand(command, caller, target);
    return access.ok ? undefined : this.refusal(command, access.denial);
  }

  /** The sentence for a refusal: what the user can do about it depends on the command and on why. */
  private refusal(command: OwnerCommandName, denial: OwnerCommandDenial): Fail {
    const text = this.text;
    if (command === "grants.list" || command === "grants.revoke") return this.forbidden(text.grants.ownerDmOnly);
    if (command === "bypass.get" || command === "bypass.on" || command === "bypass.off") {
      if (denial === "caller") return this.forbidden(text.bypass.ownerDmOnly);
      return this.forbidden(denial === "target-channel" ? text.bypass.cliOnly : text.bypass.ownerOnly);
    }
    if (command === "structure") {
      if (denial === "not-project-session") return this.invalid(text.structure.notProjectSession);
      return this.forbidden(denial === "caller" ? text.structure.ownerDmOnly : text.structure.ownerSessionOnly);
    }
    if (command === "skills.list" || command === "skills.show" || command === "skills.approve" || command === "skills.switch") {
      return this.forbidden(text.skills.ownerDmOnly);
    }
    if (command === "browser.login" || command === "browser.clear" || command === "browser.history") {
      if (denial === "not-project-session") return this.invalid(text.browser.notProjectSession);
      return this.forbidden(denial === "caller" ? text.browser.ownerDmOnly : text.browser.ownerSessionOnly);
    }
    return this.forbidden(denial === "target-channel" ? text.project.otherChannel : text.project.ownerDmOnly);
  }

  private unavailable(command: keyof OwnerCommandText["unavailable"]): Fail {
    return { ok: false, kind: "unavailable", text: this.text.unavailable[command] };
  }

  private forbidden(text: string): Fail {
    return { ok: false, kind: "forbidden", text };
  }

  private invalid(text: string): Fail {
    return { ok: false, kind: "invalid", text };
  }

  /**
   * The one answer while the registry cannot be read (T-1617, T-1681): `/project list`, `/structure` and
   * `/project delete` all say it, never "no projects" or "unknown project" over a file that was not read.
   */
  private registryUnreadable(): Fail {
    return { ok: false, kind: "invalid", text: this.text.project.unreadable, reason: PROJECT_REGISTRY_UNREADABLE_REASON };
  }

  /** A `/project` failure: `shown` in the user's language, `reason` the fixed English kept for the RPC error. */
  private projectFailed(shown: string, hint: string, reason: string): Fail {
    return { ok: false, kind: "invalid", text: this.text.project.failed(shown, hint), reason };
  }

  /** A removal refused for a known cause reads in the user's language; any other quotes the English reason. */
  private removalReason(name: string, removed: Extract<Awaited<ReturnType<ProjectRemoval>>, { ok: false }>): string {
    if (removed.kind !== "refused" || removed.busy === undefined) return removed.reason;
    return removed.busy === "run" ? this.text.project.reasons.busyRun(name) : this.text.project.reasons.busyJob(name);
  }
}

/** The `trust` field of `bypass.rejected`, as the RPC handler logged it: the channel mismatch, or the trust it saw. */
function rejectedTrust(denial: OwnerCommandDenial, caller: OwnerCommandCaller, target: OwnerCommandTarget): string {
  if (denial === "target-channel") return "channel-mismatch";
  if (caller.source === "channel-message") return caller.trust.trust;
  return (target.recordedTrust ?? NARROWEST_TRUST).trust;
}

/**
 * Why `name` cannot be deleted before anything is touched, or undefined — the one check behind both
 * `deleteProject` and the table's `deletable`. `unknown`: no such project. `in-use`: the requesting chat
 * still holds this project's session key, and its next message would recreate the state folder at the name;
 * `createProject` would then refuse that name, so the deletion would have freed nothing. `open-elsewhere`:
 * another connected CLI window has the project open (deleting it would leave that window talking to a
 * removed project, T-422). A running job is not judged here: `removeProject` refuses it at deletion time.
 */
function deletionRefusal(
  names: readonly string[],
  bound: string | undefined,
  open: ReadonlySet<string>,
  name: string,
): "unknown" | "in-use" | "open-elsewhere" | undefined {
  if (!names.includes(name)) return "unknown";
  if (bound === name) return "in-use";
  if (open.has(name)) return "open-elsewhere";
  return undefined;
}

/** The project of an agent session: its key names it (the key the run is executing under). */
function sessionProject(requestKey: string): string {
  return describeSessionKey(normalizeStoreSessionKey(requestKey)).projectId;
}

/**
 * The registry key a binding reads and writes. A CLI window's choice goes to the default CLI binding, so the
 * next new window opens where the last one switched to; the window itself follows by attaching its new
 * session, and its key never reaches the registry.
 */
function registryKey(bindingKey: string): string {
  return isCliWindowKey(bindingKey) ? CLI_DEFAULT_CHANNEL_KEY : bindingKey;
}

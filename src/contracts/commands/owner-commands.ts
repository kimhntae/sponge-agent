/**
 * contracts/commands/owner-commands.ts
 *
 * Port of the owner commands `/grants`, `/bypass`, `/structure`, `/project`, `/browser` and `/skills`, shared by every
 * surface (`/skills` is served to channels only: the CLI reaches skills through the `skill.*` RPC).
 * The Telegram adapter and the gateway RPC handlers call one `OwnerCommandAdmin`
 * (`app/commands/owner-command-service.ts`), which decides who may run a command, carries out what the
 * command means, and words the answer. A surface only parses the text and shows the result
 * (keyboards, splitting, status line), so a command cannot mean one thing in one channel and
 * another thing in the other.
 *
 * It lives here so adapters reach the service without importing `app`.
 *
 * ## Caller and target
 *
 * The **caller** is who typed the command; the **target** is the session or binding it acts on. A
 * channel message always targets its own chat, so a channel only reports how much the server trusts
 * that message. A gateway connection names its target in the parameters, so the target's facts come
 * from what the server recorded for it, never from the client. The rules that combine the two are in
 * `core/security/owner-command-access.ts`.
 */
import type { ChannelType } from "../channels/chat-type.js";
import type { SessionTrust } from "../projects/context.js";
import type { StructureCommand } from "../projects/structure-review.js";
import type { ListedGrant } from "../security/path-grants.js";
import type { BuiltinSkillSwitched } from "../skills/builtin-admin.js";
import type { SkillListing, SkillShown } from "../skills/draft-admin.js";

/**
 * - `channel-message`: a message a channel received; `trust` is what the server judged for that very
 *   message (`core/routing/session-trust.ts`). Its target is the channel's own session and binding.
 * - `gateway-connection`: a WS connection that passed the gateway's connection gate
 *   (`adapters/gateway/ws-connection.ts`): the owner, since the agent cannot reach the gateway port.
 */
export type OwnerCommandCaller =
  | {
      readonly source: "channel-message";
      readonly trust: SessionTrust;
      /**
       * Whether the server verified the sender as the owner (Telegram: ownerId match), in any chat. Only
       * the conversation commands that the owner may use outside the 1:1 chat read it (`stop`,
       * `model.default`, `approval.answer`); missing means not the owner.
       */
      readonly ownerVerified?: boolean;
    }
  /**
   * `connectionId`: the connection that asked, when known. A deletion counts the projects *other* connected
   * windows have open; the asking window's own project is judged by its binding (T-422).
   */
  | { readonly source: "gateway-connection"; readonly connectionId?: string };

/** What the access rules ask about. `bypass.on` is the only widening direction of `/bypass`. */
export type OwnerCommandName =
  | "grants.list"
  | "grants.revoke"
  | "bypass.get"
  | "bypass.on"
  | "bypass.off"
  | "structure"
  | "project.list"
  | "project.use"
  | "project.create"
  | "project.delete"
  | "skills.list"
  | "skills.show"
  | "skills.approve"
  | "skills.switch"
  | "browser.login"
  | "browser.clear"
  | "browser.history";

/**
 * Commands on the conversation itself rather than on a project or a store: stopping the run answering now
 * (`/stop`), moving another conversation into this seat (`/resume`), changing the global default model
 * (the model question's pick), and answering an open approval request (its button or a yes/no reply). The owner command service does not serve them; the channel runs them itself,
 * but who may run them is still the access rules' answer.
 */
export type ConversationCommandName = "stop" | "resume" | "model.default" | "model.choose" | "approval.answer";

/**
 * What a channel shows only to the owner without being asked by a command (T-1619): `inbox.show` is the project's
 * inbox shown before a run. It is not a command, but who may see it is an access answer — the inbox can hold
 * security alerts — so the same rules answer it.
 */
export type OwnerReadName = "inbox.show";

/** Every name the access rules answer for. */
export type OwnerCommandAccessName = OwnerCommandName | ConversationCommandName | OwnerReadName;

/** Server-side facts about the target, gathered by the service before it asks the access rules. */
export interface OwnerCommandTarget {
  readonly sessionKey?: string;
  /** The channel the server recorded for the session (attach or run), not one the client claimed. */
  readonly recordedChannel?: ChannelType;
  /** The trust the server recorded for the session. */
  readonly recordedTrust?: SessionTrust;
  /** The channel binding a project command reads or changes (`cli:default`, `telegram:dm:<chatId>`). */
  readonly bindingKey?: string;
  /** Whether the target conversation is a forum topic (a channel message's own chat). */
  readonly forumTopic?: boolean;
}

/**
 * Why a command was refused. `caller`: not the owner in a 1:1 conversation. `target-channel`: the target
 * belongs to another channel (or the server never saw it). `target-trust`: the target session is not an
 * owner session. `target-kind`: a scheduled run or a subagent. `not-project-session`: the key names no
 * project. `target-topic`: the target is a forum topic, where the command does not apply. `unknown`: outside
 * the rules, refused by default.
 */
export type OwnerCommandDenial =
  | "caller"
  | "target-channel"
  | "target-trust"
  | "target-kind"
  | "not-project-session"
  | "target-topic"
  | "unknown";

export type OwnerCommandAccess = { readonly ok: true } | { readonly ok: false; readonly denial: OwnerCommandDenial };

/**
 * A refusal or failure, worded for the user. `forbidden`: the access rules refused it. `invalid`: the
 * command reached its store and the store said no (unknown project, missing grant, name taken).
 * `unavailable`: the gateway was assembled without the store behind the command.
 */
export type OwnerCommandFailure = {
  readonly ok: false;
  readonly kind: "forbidden" | "invalid" | "unavailable";
  readonly text: string;
  /**
   * The fixed English reason behind `text`, for the RPC error's `details` and the logs — never shown.
   * Set by `/project` failures, whose `text` is worded in the user's language.
   */
  readonly reason?: string;
};

/** Every success carries `text`, the answer in the display language, beside its structured fields. */
export type OwnerCommandResult<T extends object = object> = ({ readonly ok: true; readonly text: string } & T) | OwnerCommandFailure;

/**
 * Deletes a project end to end: the folder move plus the in-process cleanup
 * (`app/projects/project-removal.ts`). `refused` means nothing was touched (something is running —
 * `busy` names what, so the refusal can be worded in the user's language; without it the English
 * `reason` is quoted); `failed` means the move itself went wrong.
 */
export type ProjectRemoval = (
  name: string,
) => Promise<
  | { ok: true; archivedTo?: string; unboundKeys?: readonly string[] }
  | { ok: false; kind: "refused"; busy?: ProjectBusy; reason: string }
  | { ok: false; kind: "failed"; reason: string }
>;

/** What keeps a project from being deleted right now: a run in one of its sessions, or one of its jobs. */
export type ProjectBusy = "run" | "job";

/**
 * Why the project store refused to create a project, for a refusal whose cause it knows: the name is taken,
 * reserved, malformed (with a usable name to suggest, when there is one), or folders are still left at the
 * name. The store's English reason is kept beside it for the logs and the RPC error; this value lets the
 * screen word the refusal in the user's language. A refusal without it (the registry could not be read, the
 * manifest failed validation) quotes the English reason.
 */
export type ProjectCreateRefusal =
  | { readonly kind: "exists" }
  | { readonly kind: "reserved" }
  | { readonly kind: "invalid_name"; readonly suggestion?: string }
  | { readonly kind: "leftover"; readonly dirs: readonly string[] };

/** `/grants`: list, or revoke the n-th row of the list. */
export type GrantsCommand = { readonly kind: "list" } | { readonly kind: "revoke"; readonly n: number };

/**
 * `/browser`: open a login window in the project browser at an address, for the user to log in by hand, or erase the
 * project browser's login state (spec PM-27, T-1471), or show where the project browser went (T-1501 — the visit log).
 */
export type BrowserCommand =
  | { readonly kind: "login"; readonly url: string }
  | { readonly kind: "clear" }
  | { readonly kind: "history" };

/** `/bypass`: show the state, or turn it on or off. */
export type BypassCommand = { readonly kind: "get" } | { readonly kind: "set"; readonly on: boolean };

/**
 * `/project`: pick (no argument — the switch picker), list (the status table), switch, create or delete.
 * A creation from text carries the name and, when the user typed one, what the project is for
 * (`description`, the rest of the line after the name). A delete without a name asks the surface to let the
 * user pick one; a surface that cannot show a picker answers it with the usage line. `confirmed` on a delete is
 * never read from the text: the surface sets it (see `OwnerCommandAdmin.deleteProject`).
 */
export type ProjectCommand =
  | { readonly kind: "pick" }
  | { readonly kind: "list" }
  | { readonly kind: "use"; readonly name: string }
  | { readonly kind: "new"; readonly name: string; readonly description?: string }
  | { readonly kind: "delete"; readonly name?: string; readonly confirmed?: boolean };

/**
 * One row of `/project list`, gathered by the service so every surface shows the same values.
 * `deletable` is the same check `deleteProject` makes before it moves anything (an unknown name, the project
 * the asking chat is bound to); a running job is only checked at deletion time, so a deletable row can still
 * be refused then. `deleteRefusal` says why a row is not deletable, so a delete picker can say why it left
 * the row out. `lastActiveAt` is the last conversation (scheduled runs and subagents do not count), ISO.
 */
export type ProjectSummary = {
  readonly name: string;
  readonly current: boolean;
  readonly description?: string;
  readonly lastActiveAt?: string;
  readonly scheduledJobs: number;
  readonly deletable: boolean;
  /** Set exactly when `deletable` is false. */
  readonly deleteRefusal?: ProjectDeleteRefusal;
};

/**
 * Why a listed project cannot be deleted: the asking chat or window is using it (`in-use`), or another
 * connected CLI window has it open (`open-elsewhere`).
 */
export type ProjectDeleteRefusal = "in-use" | "open-elsewhere";

/** A parsed owner command, as `core/commands/owner-command-parse.ts` reads it from a surface's text. */
export type OwnerCommandRequest =
  | { readonly name: "grants"; readonly command: GrantsCommand }
  | { readonly name: "bypass"; readonly command: BypassCommand }
  | { readonly name: "structure"; readonly command: StructureCommand }
  | { readonly name: "project"; readonly command: ProjectCommand }
  | { readonly name: "browser"; readonly command: BrowserCommand };

/** The owner commands a surface may receive as text. `/skills` has no `OwnerCommandRequest` yet (its own parser). */
export type OwnerCommandWord = OwnerCommandRequest["name"] | "skills";

/** What a command acts on: the session (grants, bypass, structure, browser, skills) and the binding (project). */
export type OwnerCommandScope = { readonly sessionKey: string; readonly bindingKey: string };

/**
 * What a creation is seeded with. `purpose` is the user's own description of the project; left empty, the
 * project's identity stays empty (nothing is made up) and the agent asks for it. An empty `tone` takes
 * the default tone in the gateway's language, so `/project new x` means the same from every surface.
 */
export type ProjectSeed = {
  readonly name: string;
  readonly tone?: string | undefined;
  readonly purpose?: string | undefined;
};

/**
 * A successful creation. `previous` is the project the binding pointed at before (absent for a first
 * project). `kickoff` is the message the surface sends as the new project's first run, so the agent
 * drafts the project settings right away; absent when this gateway has no kickoff text.
 */
export type ProjectCreated = { current: string; previous?: string; kickoff?: string };

export interface OwnerCommandAdmin {
  /** Which commands this gateway can serve. A surface shows a notice for the rest; the RPC table leaves them out. */
  readonly available: {
    readonly grants: boolean;
    readonly bypass: boolean;
    readonly structure: boolean;
    readonly project: boolean;
    readonly skills: boolean;
    readonly browser: boolean;
  };

  /**
   * Whether `command` may run now: the refusal first, then the notice that this gateway does not serve
   * it, else undefined. A caller that may not run a command is never told whether the gateway has it.
   * For a surface that must answer before it runs the command.
   */
  admit(
    caller: OwnerCommandCaller,
    command: OwnerCommandName,
    target: { readonly sessionKey?: string; readonly bindingKey?: string },
  ): OwnerCommandFailure | undefined;

  /**
   * The answer to a command whose text did not parse, in the same order as `admit`: the refusal, the
   * notice that the command is not served, then the usage line. What was typed after the command never
   * changes whether the caller is refused.
   */
  answerUnparsed(caller: OwnerCommandCaller, name: OwnerCommandWord, target: OwnerCommandScope): OwnerCommandFailure;

  /** Runs a parsed command: each request goes to the one method below that carries it out. */
  dispatch(caller: OwnerCommandCaller, request: OwnerCommandRequest, target: OwnerCommandScope): Promise<OwnerCommandResult>;

  listGrants(caller: OwnerCommandCaller, sessionKey: string): OwnerCommandResult<{ grants: ListedGrant[] }>;
  revokeGrant(caller: OwnerCommandCaller, sessionKey: string, n: number): OwnerCommandResult<{ revoked: ListedGrant }>;

  getBypass(caller: OwnerCommandCaller, sessionKey: string): OwnerCommandResult<{ on: boolean }>;
  setBypass(caller: OwnerCommandCaller, sessionKey: string, on: boolean): OwnerCommandResult<{ on: boolean }>;

  /** `/structure` on the project of `sessionKey`; the project comes from the key alone. */
  structure(caller: OwnerCommandCaller, sessionKey: string, command: StructureCommand): OwnerCommandResult;

  /**
   * The project names, the one `bindingKey` is bound to, and one summary per project (`text` is the status table).
   * `archiveDir` is where a deletion moves files to (the delete confirmation names it); absent when unknown.
   */
  listProjects(
    caller: OwnerCommandCaller,
    bindingKey: string,
  ): OwnerCommandResult<{ projects: string[]; current: string | undefined; summaries: ProjectSummary[]; archiveDir?: string }>;
  useProject(caller: OwnerCommandCaller, bindingKey: string, name: string): OwnerCommandResult<{ current: string }>;
  /**
   * The worded reason `createProject` would refuse `name` on the naming rule alone (reserved or not a valid
   * name), or undefined when the rule passes. A name that is taken is not judged here — that needs the store.
   * For a surface that must not ask "create it?" about a name the creation would refuse.
   */
  checkProjectName(name: string): string | undefined;
  /** Creates the project, binds `bindingKey` to it, then runs what follows a creation (its system jobs). */
  createProject(caller: OwnerCommandCaller, bindingKey: string, seed: ProjectSeed): OwnerCommandResult<ProjectCreated>;
  /**
   * Refuses the project `bindingKey` is bound to (that chat would recreate it with its next message) and any
   * project a connected CLI window has open. For a CLI window key, "bound to" is the project the window shows.
   *
   * Deletes only with `confirmed`: the user answered yes, or the surface cannot ask and the typed command is the
   * decision. Without it a project that could be deleted is refused too, after the reasons above — a surface sends
   * such a request to hear why a project cannot go, and that reason may be gone by the time it arrives (T-2058).
   */
  deleteProject(
    caller: OwnerCommandCaller,
    bindingKey: string,
    name: string,
    options?: { readonly confirmed?: boolean },
  ): Promise<OwnerCommandResult<{ deleted: string; archivedTo?: string }>>;

  // The agent's project tools (T-818) hold a session key, not a binding key, and a session key cannot be turned
  // back into its channel's binding key. These three judge "the project this conversation is in" by the key's own
  // project and otherwise run the same body as the binding methods above, so the rules stay in one place.

  /** `listProjects` for the conversation of `sessionKey`: `current` is the key's project. */
  listProjectsInSession(
    caller: OwnerCommandCaller,
    sessionKey: string,
  ): OwnerCommandResult<{ projects: string[]; current: string | undefined; summaries: ProjectSummary[]; archiveDir?: string }>;
  /**
   * Creates the project and runs what follows a creation, but binds nothing: the asking conversation stays in its
   * project (its session key must not change mid-run). `kickoff` is returned for a surface that opens the project.
   */
  createProjectDetached(caller: OwnerCommandCaller, seed: ProjectSeed): OwnerCommandResult<{ created: string; kickoff?: string }>;
  /**
   * `deleteProject` for the conversation of `sessionKey`: the key's own project is the one refused as in use.
   * It takes no `confirmed`: call it only after the owner's yes.
   */
  deleteProjectInSession(
    caller: OwnerCommandCaller,
    sessionKey: string,
    name: string,
  ): Promise<OwnerCommandResult<{ deleted: string; archivedTo?: string }>>;

  /**
   * `/browser login <url>` on the project of `sessionKey`: a visible login window in that project's browser, for the
   * user to log in by hand (spec PM-27). `host` is the site it opened.
   */
  browserLogin(caller: OwnerCommandCaller, sessionKey: string, url: string): Promise<OwnerCommandResult<{ host: string }>>;
  /** `/browser clear` on the project of `sessionKey`: closes its browser and removes the profile (spec PM-27). */
  browserClear(caller: OwnerCommandCaller, sessionKey: string): Promise<OwnerCommandResult>;
  /** `/browser history` on the project of `sessionKey`: its latest visit log lines, newest first (T-1501). */
  browserHistory(caller: OwnerCommandCaller, sessionKey: string): Promise<OwnerCommandResult>;

  /**
   * `/skills` on the skills of the project `sessionKey` is bound to: the active skills and the drafts
   * awaiting approval, followed by the shared and bundled skills the model also uses as read-only lines and
   * the bundled ones it does not have (turned off, or lacking a requirement).
   * The project comes from the key alone, so a caller cannot reach another project's drafts. Async because
   * the model's catalog is loaded, not read from the project folder.
   */
  listSkills(caller: OwnerCommandCaller, sessionKey: string): Promise<OwnerCommandResult<{ listing: SkillListing }>>;
  /**
   * `/skills show <name>`: the draft's source, else the active skill's, else a shared or bundled skill the
   * catalog lists (read-only, T-288). Async because the catalog is loaded.
   */
  showSkill(caller: OwnerCommandCaller, sessionKey: string, name: string): Promise<OwnerCommandResult<SkillShown>>;
  /** `/skills approve <name>`: the same approval as the CLI's (content check, promotion, approval record). */
  approveSkill(caller: OwnerCommandCaller, sessionKey: string, name: string): Promise<OwnerCommandResult<{ skillName: string }>>;
  /**
   * `/skills on|off <name>`: turns a bundled skill on or off for every project, from the next turn — the switch the
   * CLI's `skill.setEnabled` saves (`BuiltinSkillAdmin`). Unavailable without it, whatever `available.skills` says:
   * that one is about the drafts. A refused config write is answered, any other failure is thrown.
   */
  switchSkill(
    caller: OwnerCommandCaller,
    sessionKey: string,
    name: string,
    enabled: boolean,
  ): Promise<OwnerCommandResult<{ switched: BuiltinSkillSwitched }>>;
}

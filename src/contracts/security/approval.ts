/**
 * contracts/security/approval.ts
 *
 * Contract for approval of access to paths outside the project — file tools and bash send the
 * **same** approval request (spec PM-05).
 *
 * Approval routing (Telegram buttons / CLI dialog / no surface) lives in one place:
 * `app/security/approval-router.ts`.
 * The tool side receives only the `RequestPathApproval` function — it does not know which channel
 * the request is routed to.
 */
import type { ChannelType } from "../channels/chat-type.js";
import { MODEL_COPY } from "../model-copy/catalog.js";
import type { PathAccessMode } from "./path-access.js";
import type { BrowserWindowKind } from "./browser-grants.js";
import type { WebAddressOrigin } from "./web-grants.js";

/** Approval scope (spec PM-08). `once` is not recorded; the others are kept as grants. */
export type ApprovalScope = "once" | "session" | "persistent";

export const APPROVAL_SCOPES: readonly ApprovalScope[] = ["once", "session", "persistent"];

/**
 * "Whole folder" answers (spec PM-09): the same durations as `session` and `persistent`, but the grant
 * covers the folder just above the requested path instead of that path alone. Only offered when the
 * request carries `folder` — the folder the answer would open.
 */
export type ApprovalFolderScope = "session-folder" | "persistent-folder";

export const APPROVAL_FOLDER_SCOPES: readonly ApprovalFolderScope[] = ["session-folder", "persistent-folder"];

/**
 * "Read only" answers (spec PM-08, T-1233): offered instead of the session and persistent write choices when a
 * shell command is only presumed to write (`ApprovalAccess.basis`). The grant is recorded as a read for every
 * access of the request, so a command that does write is refused by the kernel, not opened.
 */
export type ApprovalReadScope = "session-read" | "persistent-read";

export const APPROVAL_READ_SCOPES: readonly ApprovalReadScope[] = ["session-read", "persistent-read"];

/**
 * "Whole domain" answers of a browser or web address approval (spec PM-26, PM-33): the same durations as `session`
 * and `persistent`, but the grant covers every host under the registrable domain the request carries
 * (`BrowserApprovalDetail.domain`, `WebAddressApprovalDetail.domain`) instead of the one site. Only offered when the request carries that domain.
 */
export type ApprovalDomainScope = "session-domain" | "persistent-domain";

export const APPROVAL_DOMAIN_SCOPES: readonly ApprovalDomainScope[] = ["session-domain", "persistent-domain"];

/** What the approval window offers: a duration for the requested path or site, for its folder or domain, or a read-only duration. */
export type ApprovalChoice = ApprovalScope | ApprovalFolderScope | ApprovalReadScope | ApprovalDomainScope;

/** Every value a client may answer with (besides deny). The single list wire parsers and button handlers derive from. */
export const APPROVAL_CHOICES: readonly ApprovalChoice[] = [
  ...APPROVAL_SCOPES,
  ...APPROVAL_FOLDER_SCOPES,
  ...APPROVAL_READ_SCOPES,
  ...APPROVAL_DOMAIN_SCOPES,
];

export function isDomainChoice(choice: ApprovalChoice | "deny" | "unavailable"): choice is ApprovalDomainScope {
  return APPROVAL_DOMAIN_SCOPES.some((known) => known === choice);
}

/** The duration a "whole domain" answer records the grant for. */
export function scopeOfDomainChoice(choice: ApprovalDomainScope): Exclude<ApprovalScope, "once"> {
  return choice === "session-domain" ? "session" : "persistent";
}

export function isFolderChoice(choice: ApprovalChoice | "deny" | "unavailable"): choice is ApprovalFolderScope {
  return APPROVAL_FOLDER_SCOPES.some((known) => known === choice);
}

export function isReadChoice(choice: ApprovalChoice | "deny" | "unavailable"): choice is ApprovalReadScope {
  return APPROVAL_READ_SCOPES.some((known) => known === choice);
}

/** The duration a read-only answer records the grant for. */
export function scopeOfReadChoice(choice: ApprovalReadScope): Exclude<ApprovalScope, "once"> {
  return choice === "session-read" ? "session" : "persistent";
}

/** The duration a folder answer records the grant for. */
export function scopeOfFolderChoice(choice: ApprovalFolderScope): Exclude<ApprovalScope, "once"> {
  return choice === "session-folder" ? "session" : "persistent";
}

/**
 * The user's answer. `unavailable` = there was no channel to ask through (scheduled run or no
 * connection) — the same outcome as a denial, but with a different reason, so the model gets
 * different wording.
 */
export type ApprovalAnswer = ApprovalChoice | "deny" | "unavailable";

/**
 * What the approval port returns: a surface's answer, or `unanswered` — the request ended without one (the timeout
 * ran out, or the surface failed). It is a separate type from `ApprovalAnswer` so a surface (a Telegram button, a WS
 * dialog) can never produce it: only the router, which keeps the deadline, knows nobody answered (T-1929). Every
 * consumer treats it as a denial — nothing runs, nothing is recorded — and only the wording given to the model
 * differs, so a user's own `deny` is never reported as a possible timeout.
 */
export type ApprovalResult = ApprovalAnswer | "unanswered";

/**
 * Why an access is asked for in this mode (spec PM-08, T-1233). `clear` — the mode was read from the request
 * itself: a file tool's declared access, a shell redirect or `tee` target, a removal or move operand.
 * `presumed` — the bash gate guessed a write only because the command is not on its read-only list
 * (`guessBashMode`); the command may well only read. Absent means `clear`, so producers that always know the
 * mode (file tools) do not state it.
 */
export type ApprovalBasis = "clear" | "presumed";

export type ApprovalAccess = { readonly path: string; readonly mode: PathAccessMode; readonly basis?: ApprovalBasis };

/** Whether any access is a write only presumed from the command's words (spec PM-08). */
export function hasPresumedWrite(accesses: readonly ApprovalAccess[]): boolean {
  return accesses.some((a) => a.mode !== "read" && a.basis === "presumed");
}

/**
 * One line leaving the user profile and one line entering it (spec PM-20). Either may be absent:
 * a new line has nothing to remove, and a removed line has nothing to add.
 */
export type ProfileLineChange = { readonly remove?: string; readonly add?: string };

/**
 * What a schedule window shows: the project the job runs in, when it fires, the shared-zone paths it
 * watches, and the instruction **in full**. Every field is a string, so a client renders it without
 * interpreting it.
 */
export type CronApprovalDetail = {
  readonly project: string;
  readonly schedule: string;
  readonly watch?: readonly string[];
  readonly prompt: string;
  /**
   * What the window asks. Required, so the meaning is in the data: `"skip-dry-run"` asks whether to
   * register without the pre-check — `once` = skip it, any other answer = run it.
   */
  readonly purpose: CronApprovalPurpose;
  /**
   * `"update"` when the schedule is an existing job being changed (`cron_update`); absent for a new one.
   * Only the window's title follows it — the answer means the same either way, and a client that does not
   * know the field shows the registration title for the same question.
   */
  readonly action?: "update";
};

/**
 * Why a `cron` approval window is shown. A client drops a `cron` detail whose purpose it does not know
 * and shows the plain `command` window instead.
 */
export type CronApprovalPurpose = "skip-dry-run";

/**
 * What a rollback window shows: a managed file a contaminated write changed, the tools whose results
 * carried the signature, and the lines that write added (already capped for display). `changedSince`
 * says the file was edited after that write, so rolling back also drops those later edits.
 * Every field is plain data, so a client renders it without interpreting it.
 */
export type RollbackApprovalDetail = {
  readonly project: string;
  readonly file: string;
  readonly sources: readonly string[];
  readonly lines: readonly string[];
  readonly changedSince: boolean;
};

/**
 * What a project window shows (T-818): the agent asks to create or delete a project for the owner. `purpose` is
 * the description a creation was given; `archiveDir` is where a deletion moves the folder. Plain data, so a
 * client renders it without interpreting it.
 */
export type ProjectApprovalDetail = {
  readonly action: "create" | "delete";
  readonly name: string;
  readonly purpose?: string;
  readonly archiveDir?: string;
};

/**
 * What a browser window shows (spec PM-26, T-046): the site (one host) the agent wants to open, the kind of window,
 * and — when the window offers "the whole domain" — that domain, letter for letter. Plain data.
 */
export type BrowserApprovalDetail = {
  readonly site: string;
  readonly window: BrowserWindowKind;
  /** Present exactly when `scopes` holds a domain choice. */
  readonly domain?: string;
  /**
   * The approval is for a schedule already saved, asked at registration: its runs open the site, nothing opens now.
   * Such a request offers lasting scopes only (spec PM-30, T-2162).
   */
  readonly purpose?: "schedule";
};

/**
 * What a site-action window shows (spec PM-29, T-1471): the site of the logged-in window, what the tool is about to
 * do (press, type, or type and submit), the element it targets as the page named it, and — for typing — the text,
 * already capped for display. Plain data. A password field never reaches this window: the tools refuse to type into
 * one before anything is asked.
 */
export type BrowserActionApprovalDetail = {
  /** The site the element belongs to — in a frame, the frame's own (T-1983). */
  readonly site: string;
  /** The site of the page in the window, only when the element is in a frame of another one; the windows then show both. */
  readonly windowSite?: string;
  readonly action: "click" | "type" | "submit";
  readonly element: { readonly kind: string; readonly label: string };
  readonly text?: string;
  /**
   * Why a press is asked although the user picked "this session" for presses on the site (T-1859): the label holds a
   * word of the risky list, the label has nothing to read, it is written in a way that hides what it says (T-2039), or the agent marked the press. Absent on every other window.
   */
  readonly why?: BrowserActionWhy;
  /**
   * For a press on a radio, checkbox, switch or toggle button: what it says right now, from the same states the press is
   * compared against (T-2030). Absent for anything else, and when its parts say different things.
   */
  readonly state?: BrowserActionState;
};

/** The reasons of `BrowserActionApprovalDetail.why`, one list for the wire check and the windows. */
export const BROWSER_ACTION_WHYS = ["danger-word", "no-text", "obscured", "marked"] as const;
export type BrowserActionWhy = (typeof BROWSER_ACTION_WHYS)[number];

/** The states of `BrowserActionApprovalDetail.state`, one list for the wire check and the windows. */
export const BROWSER_ACTION_STATES = ["on", "off", "mixed"] as const;
export type BrowserActionState = (typeof BROWSER_ACTION_STATES)[number];

/**
 * What a web address window shows (spec PM-33, T-2040): after web text was read, a tool is about to open an address
 * the user, a search and the skills never gave. Plain data; the windows make hidden characters in it visible.
 */
export type WebAddressApprovalDetail = {
  /** The host the request goes to — what the approval covers. */
  readonly site: string;
  /** The whole addresses on that site, written out. More than one when a shell command or a schedule holds several. */
  readonly addresses: readonly string[];
  readonly from: WebAddressOrigin;
  /** Present exactly when `scopes` holds a domain choice. */
  readonly domain?: string;
  /** Shell only — the whole command. */
  readonly command?: string;
  /** The address is in a schedule's instruction: every run of it will open the address without asking. */
  readonly purpose?: "schedule";
};

/** What every approval request carries, whatever its kind. */
type ApprovalRequestBase = {
  readonly toolName: string;
  /** Representative kind for display — for a path request, the strongest of the accesses (delete > write > read). */
  readonly mode: PathAccessMode;
  /** Choices offered for this request. An answer not in this list is treated as a denial. */
  readonly scopes: readonly ApprovalChoice[];
};

/**
 * Access to paths outside the project, from a file tool (`path`) or a shell command (`bash`) — target paths,
 * access kind and requesting tool (spec PM-05). The only kind that names paths and may be recorded as a grant.
 */
export type PathApprovalRequest = ApprovalRequestBase & {
  readonly kind: "path" | "bash";
  readonly accesses: readonly ApprovalAccess[];
  /** bash only — the full command text. */
  readonly command?: string;
  /**
   * The folder the `*-folder` choices would open (spec PM-09), shown in the window. Present exactly when
   * `scopes` holds a folder choice.
   */
  readonly folder?: string;
};

/** A change to the user profile (spec PM-20): no path, scope `once` only; `change` holds the lines the window shows. */
export type ProfileApprovalRequest = ApprovalRequestBase & { readonly kind: "profile"; readonly change: ProfileLineChange };

/** A question about a schedule being registered (`cron.purpose`): no path, scope `once` only. */
export type CronApprovalRequest = ApprovalRequestBase & { readonly kind: "cron"; readonly cron: CronApprovalDetail };

/** Whether to put a managed file back to before a contaminated write (WS-3): no path, scope `once` only (= roll back). */
export type RollbackApprovalRequest = ApprovalRequestBase & {
  readonly kind: "rollback";
  readonly rollback: RollbackApprovalDetail;
};

/**
 * Whether the agent may create or delete a project (T-818): no path, scope `once` only (= do it, through the same
 * service as `/project`).
 */
export type ProjectApprovalRequest = ApprovalRequestBase & {
  readonly kind: "project";
  readonly project: ProjectApprovalDetail;
};

/**
 * Whether the agent may open a site in the project browser (spec PM-26): no path; `once`, `session`, `persistent`
 * and, with a domain, the domain choices. Recorded as a browser grant (`app/security/browser-grant-store.ts`),
 * never as a path grant.
 */
export type BrowserApprovalRequest = ApprovalRequestBase & {
  readonly kind: "browser";
  readonly browser: BrowserApprovalDetail;
};

/**
 * Whether the agent may do something that stays on a site in the logged-in window (spec PM-29): no path; `once`, and
 * for a press also `session` — presses on that site in that session go unasked unless risky (T-1859). Never
 * persistent, never skipped by bypass. A session answer is recorded as a press scope in the browser grant store.
 */
export type BrowserActionApprovalRequest = ApprovalRequestBase & {
  readonly kind: "browser-action";
  readonly browserAction: BrowserActionApprovalDetail;
};

/**
 * Whether a tool may open a web address that first appeared after web text was read (spec PM-33): no path; the same
 * choices as a browser approval. Recorded as a web approval (`app/security/web-grant-store.ts`), which opens nothing
 * in the browser, and never skipped by bypass.
 */
export type WebAddressApprovalRequest = ApprovalRequestBase & {
  readonly kind: "web-address";
  readonly webAddress: WebAddressApprovalDetail;
};

/**
 * What the approval window carries. One variant per `kind`, and each variant holds exactly the detail its window
 * shows (T-171): a kind without its detail cannot be built, so a reader narrows by `kind` alone instead of also
 * checking that the detail is there. A new kind is a new variant here.
 */
export type ApprovalRequest =
  | PathApprovalRequest
  | ProfileApprovalRequest
  | CronApprovalRequest
  | RollbackApprovalRequest
  | ProjectApprovalRequest
  | BrowserApprovalRequest
  | BrowserActionApprovalRequest
  | WebAddressApprovalRequest;

export type ApprovalKind = ApprovalRequest["kind"];

/**
 * How far an approval of a kind may reach. `once-only` — every such question is asked again, so its window offers
 * allow once and deny whatever else a request carries (profile PM-20, and the schedule, rollback and project
 * questions, whose single yes is not an access grant). `once-or-session` — at most once and this session, never
 * persistent (site action PM-29, T-1859: the producer offers the session only for a press). `by-trust` — the window
 * offers what the session's trust allows, which the caller decides.
 */
export type ApprovalKindOffer = "once-only" | "once-or-session" | "by-trust";

/**
 * The one table of approval kinds (T-1534). Keyed by every kind of `ApprovalRequest`, so a new kind fails to compile
 * here until it states how far its approval reaches; the kind list wire parsers recognize is read off its keys.
 */
export const APPROVAL_KIND_OFFERS: { readonly [K in ApprovalKind]: ApprovalKindOffer } = {
  path: "by-trust",
  bash: "by-trust",
  browser: "by-trust",
  profile: "once-only",
  cron: "once-only",
  rollback: "once-only",
  project: "once-only",
  "browser-action": "once-or-session",
  "web-address": "by-trust",
};

/** Whether `value` names an approval kind. Own keys only, so `"toString"` or `"__proto__"` is never a kind. */
export function isApprovalKind(value: unknown): value is ApprovalKind {
  return typeof value === "string" && Object.hasOwn(APPROVAL_KIND_OFFERS, value);
}

/** Every approval kind, in the table's order. */
export const APPROVAL_KINDS: readonly ApprovalKind[] = Object.keys(APPROVAL_KIND_OFFERS).filter(isApprovalKind);

/** The choices a `once-only` kind offers. Producers of those kinds send this list. */
export const ONCE_ONLY_CHOICES: readonly ApprovalChoice[] = ["once"];

/**
 * The choices a window of `kind` may offer out of `choices`: only `once` for a `once-only` kind, only `once` and
 * `session` for a `once-or-session` kind, all of them otherwise. The router applies it before any surface sees a
 * request, and the CLI applies it again to what arrives over the wire, so both sides read the same table.
 */
export function offeredChoices(kind: ApprovalKind, choices: readonly ApprovalChoice[]): ApprovalChoice[] {
  switch (APPROVAL_KIND_OFFERS[kind]) {
    case "once-only":
      return choices.filter((choice) => choice === "once");
    case "once-or-session":
      return choices.filter((choice) => choice === "once" || choice === "session");
    case "by-trust":
      return [...choices];
  }
}

/** The number of paths a request names — zero for every kind but a path request. For logs. */
export function approvalPathCount(request: ApprovalRequest): number {
  return request.kind === "path" || request.kind === "bash" ? request.accesses.length : 0;
}

export type ApprovalContext = {
  readonly sessionKey: string;
  readonly channelType: ChannelType;
  readonly runId?: string;
};

/**
 * How long an approval waits for an answer before it counts as a denial — one value for every surface, so the
 * user can predict it (D-B11-3). Only the router keeps the timer; it tells the surfaces to close their windows
 * when it runs out (T-298).
 */
export const APPROVAL_TIMEOUT_MS = 120_000;

/**
 * Channel routing port. The implementation turns a throw or a timeout into `"unanswered"`, and an answer outside the
 * offered scopes into `"deny"`.
 */
export interface ApprovalPort {
  request(request: ApprovalRequest, context: ApprovalContext): Promise<ApprovalResult>;
}

/**
 * Approval result the tool receives. Recording (session or persistent grant) has already
 * finished behind this function.
 */
export type PathApprovalOutcome =
  /**
   * `readOnly`: the user picked a read-only answer (`ApprovalReadScope`) — every access was recorded as a read
   * for `scope`, so a write the command attempts is refused by the kernel (spec PM-08·PM-09).
   */
  | { readonly granted: true; readonly scope: ApprovalScope; readonly readOnly?: true }
  | { readonly granted: false; readonly reason: "denied" | "unanswered" | "unavailable" | "unrealizable" };

/**
 * Approval request function bound to a session. The caller (app) decides the scope list
 * based on session trust.
 */
export type RequestPathApproval = (request: {
  /** A profile change, a schedule question, a rollback or a project change never comes through here: none has a path, and none may be recorded as a grant. */
  readonly kind: PathApprovalRequest["kind"];
  readonly toolName: string;
  readonly accesses: readonly ApprovalAccess[];
  readonly command?: string;
}) => Promise<PathApprovalOutcome>;

/** The strongest kind among the accesses — for display. */
export function strongestMode(accesses: readonly ApprovalAccess[]): PathAccessMode {
  if (accesses.some((a) => a.mode === "delete")) return "delete";
  if (accesses.some((a) => a.mode === "write")) return "write";
  return "read";
}

/**
 * Denial wording given to the model — static strings only (no paths). The text lives in
 * `contracts/model-copy/deny.json`; this binding keeps the export name and records why each reason says what it says.
 */
const APPROVAL_COPY = MODEL_COPY.deny.approval;

export const APPROVAL_DENY_REASON = {
  /** The user's own answer (T-1929): it no longer says the request may have timed out — that is `unanswered`. */
  denied: APPROVAL_COPY.denied,
  /** The request ended without an answer (timeout or a failed surface) — nothing was decided by the user. */
  unanswered: APPROVAL_COPY.unanswered,
  unavailable: APPROVAL_COPY.unavailable,
  hard: APPROVAL_COPY.hard,
  /**
   * `write-covers-sealed` (T-1763): the folder only holds a protected entry, so the text must not call the folder
   * itself internal data or credentials — the model passes that on to the user.
   */
  coversSealedWrite: APPROVAL_COPY.coversSealedWrite,
  /** `write-covers-carved-out` (T-2065): what the folder holds is readable, only never changed — so not "protected data". */
  coversCarvedOutWrite: APPROVAL_COPY.coversCarvedOutWrite,
  /** `read-personal` (spec PM-25): no file names — which files count is decided by the boundary, not this text. */
  personalRead: APPROVAL_COPY.personalRead,
  /** `write-personal` (spec PM-15): no file names, for the same reason as `personalRead`. */
  personalWrite: APPROVAL_COPY.personalWrite,
  /** `write-instruction` (spec PM-25): the list of instruction files comes from the file contracts, not this text. */
  instructionWrite: APPROVAL_COPY.instructionWrite,
  /** `write-shared-other` (spec PM-19): only sent to sessions that have their own shared folder. */
  sharedOtherWrite: APPROVAL_COPY.sharedOtherWrite,
  /** `write-user-skills` (spec PM-06): no tool names — sessions without the draft tools get this text too. */
  userSkillsWrite: APPROVAL_COPY.userSkillsWrite,
  thirdPartyOutside: APPROVAL_COPY.thirdPartyOutside,
  degraded: APPROVAL_COPY.degraded,
  /**
   * No approval could make this access succeed, so none was asked (spec PM-07). Today: a Linux shell command
   * writing a path outside the project that does not exist yet, with no folder to offer instead (PM-05's
   * accepted limit, T-026 D11).
   */
  unrealizable: APPROVAL_COPY.unrealizable,
  /**
   * `shell-proc-write`: a shell command writing under `/proc`. The shell has its own procfs in the sandbox and no
   * host `/proc` path is ever mounted into it, so no approval could make the write succeed (spec PM-07, T-316).
   */
  shellProcWrite: APPROVAL_COPY.shellProcWrite,
  /**
   * `gateway-process-path`: a file tool naming the Gateway's own process (`/proc`, `/dev/fd`, standard streams).
   * Its environment holds API keys, so no approval opens it (T-319). No pointer to another tool: the shell's
   * view of these paths differs per platform.
   */
  gatewayProcessPath: APPROVAL_COPY.gatewayProcessPath,
  /**
   * `unnamed-path`: a path that opens a file without its ordinary name (macOS `/.vol` and the like), so nobody can tell
   * what an approval would open. The file itself may be allowed under its ordinary path (T-2064).
   */
  unnamedPath: APPROVAL_COPY.unnamedPath,
  /** The bash gate received no path boundary (`sandbox` + `pathGrants`), so it has nothing to judge the command by. */
  noBoundary: APPROVAL_COPY.noBoundary,
} as const;

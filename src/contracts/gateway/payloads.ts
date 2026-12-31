/**
 * contracts/gateway/payloads.ts
 *
 * Gateway RPC response payload types and builders, plus the server push event payload contract.
 */

import { Type, type Static, type TSchema } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import type { SessionTrust } from "../projects/context.js";
import type { ChannelHealth } from "../channels/adapter.js";
import { isRecord } from "../parse.js";
import { WEB_ADDRESS_ORIGINS } from "../security/web-grants.js";
import type { NewerFileConsequence, NewerFormat } from "../persisted-format.js";
import { GatewayActivitySchema, type GatewayActivity } from "./protocol-mismatch.js";
import { MissedNotificationsSchema, type MissedNotifications } from "./missed-notifications.js";
import { parseEventData } from "../runtime-events.js";
import { RunningSystemJobSchema, type RunningSystemJob } from "./system-job-activity.js";
import { parseCronJobSnapshots, type CronJobSnapshot } from "../cron/activity.js";
import { readNewerLines, readTranscriptLines, type TranscriptLine } from "./transcript-line.js";
import {
  APPROVAL_CHOICES,
  APPROVAL_DOMAIN_SCOPES,
  APPROVAL_FOLDER_SCOPES,
  BROWSER_ACTION_STATES,
  BROWSER_ACTION_WHYS,
  isApprovalKind,
  offeredChoices,
  type WebAddressApprovalDetail,
  type ApprovalChoice,
  type ApprovalRequest,
  type BrowserActionApprovalDetail,
  type BrowserApprovalDetail,
  type CronApprovalDetail,
  type PathApprovalRequest,
  type ProfileLineChange,
  type ProjectApprovalDetail,
  type RollbackApprovalDetail,
} from "../security/approval.js";

import type { ModelProfileEntry } from "../models/model-cache-file.js";
import type { ChatHistoryStatus, RuntimeAbortResult } from "../runtime.js";
import type { StatusNotice } from "./status-notices.js";
export type { ModelProfileEntry };

export type SendPayload = { runId: string; channel: string };

export type ModelSetResult = {
  profileId: string;
  model: string;
  provider: string;
};

export type DefaultModelMismatch =
  | { matched: true }
  | { matched: false; savedProfileId: string; fallbackProfileId: string };

export type DefaultModelMismatchBlockedPayload = {
  ok: false;
  reason: "default-model-mismatch";
  savedProfileId: string;
  fallbackProfileId: string;
  profiles: ModelProfileEntry[];
};

/**
 * `chat.send`/`agent` answer for a session key whose project is no longer registered (deleted).
 * No run is created; `text` is the sentence to show, in the gateway's display language.
 */
export type ProjectDeletedBlockedPayload = {
  ok: false;
  reason: "project-deleted";
  projectId: string;
  text: string;
};

/**
 * `chat.send` answer for a message that calls (`/name`) a bundled skill the owner turned off. No run is created, so
 * the answer does not depend on the model; `text` is the sentence to show, in the gateway's display language.
 */
export type SkillTurnedOffBlockedPayload = {
  ok: false;
  reason: "skill-turned-off";
  name: string;
  text: string;
};

/**
 * `chat.send` answer when the message was pictures alone and the session is not one the owner types in, so nothing is
 * left to run. With words beside them the run starts without the pictures and `AcceptedAgentPayload.pictures` is 0.
 * `text` is the sentence to show, in the gateway's display language.
 */
export type PicturesOwnerOnlyBlockedPayload = {
  ok: false;
  reason: "pictures-owner-only";
  text: string;
};

// ── Permission Challenge Protocol ─────────────────────────────────────────
// Gateway → CLI: reverse req frame that asks the user for confirmation before a tool runs.
//   req:  { type: "req", method: "confirm", id,
//           params: { command, toolName?, kind?, mode?, paths?, scopes?, change? } }
//   res:  { type: "res", id, payload: { allowed: boolean, scope?: "once"|"session"|"persistent" } }
// `kind` onward and `scope` were added in Phase B (approval for paths outside the workspace). The old CLI
// shows only `command` and replies `{allowed}`; the gateway reads that as "once". Compatible both ways.
// `kind: "profile"` and `change` carry a user profile change (spec PM-20): `command` then holds a
// one-line summary of the change, so an old CLI still shows what is being approved.
// `kind: "cron"` and `cron` carry a question about a schedule being registered the same way. `cron.purpose`
// says which question; `"skip-dry-run"` is the "register without the pre-check?" question, the only one.
// `cron.action: "update"` marks the same question for a job being changed (`cron_update`) — only the title differs.
// A client drops a `cron` detail with any other purpose and shows the plain `command` window.
// `kind: "rollback"` and `rollback` carry a rollback question for a managed file (WS-3) the same way; a
// client drops a malformed `rollback` detail and shows the plain `command` window.
// (`kind: "skill"` carried a changed-skill re-approval question until T-1179; a client that still knows it
// never receives it.)
// `kind: "project"` and `project` carry an agent's create/delete project question (T-818) the same way; a
// malformed `project` detail is dropped and the client shows the plain `command` window (which names the project).
// `kind: "browser"` and `browser` carry a question about opening a site in the project browser (spec PM-26, T-046):
// the site, the window kind and, when the `*-domain` choices are offered, the domain they would open. A client that
// does not know the kind shows the plain `command` window (which names the site) and drops the domain choices it
// does not know; a `*-domain` choice without the domain it opens is dropped like a folder choice without its folder.
// `browser.purpose: "schedule"` (T-2162) marks the approval a saved schedule needs, asked at registration with lasting
// scopes only; a client that does not know the field shows the ordinary browser window with the same choices.
// `kind: "browser-action"` and `browserAction` carry a question about doing something that stays on a site in the
// logged-in window (spec PM-29, T-1471, protocol 37): the site, the action, the element and any typed text. It only
// ever offers `once`; a client that does not know the kind shows the plain `command` window, whose summary names the
// action, the element and the site, and offers `once` only.
// `kind: "web-address"` and `webAddress` carry a question about opening a web address that first appeared after web
// text was read (spec PM-33): the site, the whole addresses, where they came from and, for a shell command, the
// command. A client that does not know the kind shows the plain `command` window, which names them, and drops the
// domain choices the way an unknown `browser` does.
// Since protocol 29 (T-171) a kind always travels with its detail: the parser turns a kind whose detail is
// missing or malformed into the plain variant (no kind) instead of keeping the kind without its detail.

/** Method name constant for the permission challenge req frame */
export const PERMISSION_CHALLENGE_METHOD = "confirm" as const;

const ChallengeModeSchema = Type.Union([Type.Literal("read"), Type.Literal("write"), Type.Literal("delete")]);
/** Why the access is asked in this mode (spec PM-08, `ApprovalAccess.basis`). Absent means `clear`. */
const ChallengeBasisSchema = Type.Union([Type.Literal("clear"), Type.Literal("presumed")]);
export const ChallengePathSchema = Type.Object({
  path: Type.String(),
  mode: ChallengeModeSchema,
  basis: Type.Optional(ChallengeBasisSchema),
});

/** `kind: "profile"` only — the line leaving the user profile and the line entering it. */
export const ProfileChangeDetailSchema = Type.Object({ remove: Type.Optional(Type.String()), add: Type.Optional(Type.String()) });

/**
 * `kind: "cron"` only — the schedule the window shows. A purpose this build does not know (or none, from an old
 * gateway) fails the check, and the client then shows the plain `command` window rather than guessing.
 */
export const CronDetailSchema = Type.Object({
  project: Type.String(),
  schedule: Type.String(),
  watch: Type.Optional(Type.Array(Type.String())),
  prompt: Type.String(),
  purpose: Type.Literal("skip-dry-run"),
  action: Type.Optional(Type.Literal("update")),
});

/** `kind: "rollback"` only — the file, sources and added lines the window shows. */
export const RollbackDetailSchema = Type.Object({
  project: Type.String(),
  file: Type.String(),
  sources: Type.Array(Type.String()),
  lines: Type.Array(Type.String()),
  changedSince: Type.Boolean(),
});

/** `kind: "project"` only — the action and project the window shows. */
export const ProjectDetailSchema = Type.Object({
  action: Type.Union([Type.Literal("create"), Type.Literal("delete")]),
  name: Type.String({ minLength: 1 }),
  purpose: Type.Optional(Type.String()),
  archiveDir: Type.Optional(Type.String()),
});

/** `kind: "browser"` only — the site, the window kind and the domain the domain choices would open. */
export const BrowserDetailSchema = Type.Object({
  site: Type.String({ minLength: 1 }),
  window: Type.Union([Type.Literal("anonymous"), Type.Literal("logged-in")]),
  domain: Type.Optional(Type.String({ minLength: 1 })),
  purpose: Type.Optional(Type.Literal("schedule")),
});

/** `kind: "browser-action"` only — the site, the action, the element and (typing) the text the window shows. */
export const BrowserActionDetailSchema = Type.Object({
  site: Type.String({ minLength: 1 }),
  windowSite: Type.Optional(Type.String({ minLength: 1 })),
  action: Type.Union([Type.Literal("click"), Type.Literal("type"), Type.Literal("submit")]),
  element: Type.Object({ kind: Type.String(), label: Type.String() }),
  text: Type.Optional(Type.String()),
  why: Type.Optional(Type.Union(BROWSER_ACTION_WHYS.map((why) => Type.Literal(why)))),
  state: Type.Optional(Type.Union(BROWSER_ACTION_STATES.map((state) => Type.Literal(state)))),
});

/** `kind: "web-address"` only — the site, its addresses and where they came from, and the command or purpose the window shows. */
export const WebAddressDetailSchema = Type.Object({
  site: Type.String({ minLength: 1 }),
  addresses: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
  from: Type.Union(WEB_ADDRESS_ORIGINS.map((from) => Type.Literal(from))),
  domain: Type.Optional(Type.String({ minLength: 1 })),
  command: Type.Optional(Type.String()),
  purpose: Type.Optional(Type.Literal("schedule")),
});

type ChallengeBase = {
  /** Kept for old clients; always set. Full command for bash, one-line summary for every other kind. */
  command: string;
  toolName?: string;
  mode?: ApprovalRequest["mode"];
  scopes?: ApprovalChoice[];
};

/** `kind: "path" | "bash"` — the paths asked for, and the folder the `*-folder` choices would open (spec PM-09). */
export type PathChallengeParams = ChallengeBase & {
  kind: PathApprovalRequest["kind"];
  paths: Static<typeof ChallengePathSchema>[];
  /** Present exactly when `scopes` holds a folder choice. */
  folder?: string;
};
export type ProfileChallengeParams = ChallengeBase & { kind: "profile"; change: Static<typeof ProfileChangeDetailSchema> };
export type CronChallengeParams = ChallengeBase & { kind: "cron"; cron: Static<typeof CronDetailSchema> };
export type RollbackChallengeParams = ChallengeBase & { kind: "rollback"; rollback: Static<typeof RollbackDetailSchema> };
export type ProjectChallengeParams = ChallengeBase & { kind: "project"; project: Static<typeof ProjectDetailSchema> };
export type BrowserChallengeParams = ChallengeBase & { kind: "browser"; browser: Static<typeof BrowserDetailSchema> };
export type BrowserActionChallengeParams = ChallengeBase & {
  kind: "browser-action";
  browserAction: Static<typeof BrowserActionDetailSchema>;
};
export type WebAddressChallengeParams = ChallengeBase & {
  kind: "web-address";
  webAddress: Static<typeof WebAddressDetailSchema>;
};
/**
 * No kind: the plain `command` window. What the parser turns a request into when its kind is missing or unknown, or
 * its detail does not check — the client then shows `command` (and any paths that came with it).
 */
export type PlainChallengeParams = ChallengeBase & {
  kind?: undefined;
  paths?: Static<typeof ChallengePathSchema>[];
  folder?: string;
  /**
   * The pathless kind the request named before its detail was dropped. The window keeps offering only what the kind
   * table allows for it (`offeredChoices`), whatever `scopes` says — a browser action without its detail offers `once`
   * alone, since its session scope is chosen on a window that shows the element. Never sent; only the parser sets it.
   */
  droppedKind?: PathlessChallengeKind;
};

/** The kinds that name no path and offer `once` only. */
export type PathlessChallengeKind = Exclude<ApprovalRequest["kind"], PathApprovalRequest["kind"]>;

/**
 * The approval request on the wire — one variant per kind, the same table as `ApprovalRequest` (T-171), plus the
 * plain variant. A kind always arrives with its detail, so a client narrows by `kind` alone.
 */
export type PermissionChallengeParams =
  | PathChallengeParams
  | ProfileChallengeParams
  | CronChallengeParams
  | RollbackChallengeParams
  | ProjectChallengeParams
  | BrowserChallengeParams
  | BrowserActionChallengeParams
  | WebAddressChallengeParams
  | PlainChallengeParams;

/** One line that says what the project question asks, for a client that shows only `command`. */
function summarizeProjectDetail(project: ProjectApprovalDetail): string {
  return project.action === "create"
    ? `Create project ${project.name}?${project.purpose !== undefined ? ` (${project.purpose})` : ""}`
    : `Delete project ${project.name}?${project.archiveDir !== undefined ? ` (moved to ${project.archiveDir})` : ""}`;
}

/** One line that says what the browser question asks, for a client that shows only `command`. */
function summarizeBrowserDetail(browser: BrowserApprovalDetail): string {
  return browser.purpose === "schedule"
    ? `Always allow ${browser.site} in the project browser (${browser.window} window), so a saved schedule can open it?`
    : `Open ${browser.site} in the project browser (${browser.window} window)?`;
}

/** What the web address question asks, for a client that shows only `command`. */
function summarizeWebAddressDetail(detail: WebAddressApprovalDetail): string {
  const what = detail.purpose === "schedule" ? "Save a schedule that opens" : "Open";
  return [`${what} ${detail.addresses.join(" ")} (${detail.site})?`, ...(detail.command !== undefined ? [detail.command] : [])].join("\n");
}

/** One line that says what the site-action question asks, for a client that shows only `command`. */
function summarizeBrowserActionDetail(detail: BrowserActionApprovalDetail): string {
  const element = `${detail.element.kind} "${detail.element.label}"`;
  const where = detail.windowSite === undefined ? "logged-in window" : `in a frame on ${detail.windowSite}, logged-in window`;
  switch (detail.action) {
    case "click":
      return `Press ${element} on ${detail.site} (${where})?`;
    case "type":
      return `Type "${detail.text ?? ""}" into ${element} on ${detail.site} (${where})?`;
    case "submit":
      return `Type "${detail.text ?? ""}" into ${element} on ${detail.site} and submit it (${where})?`;
  }
}

/** One line that says what the rollback question asks, for a client that shows only `command`. */
function summarizeRollbackDetail(rollback: RollbackApprovalDetail): string {
  return `Roll back ${rollback.project}/${rollback.file} to before a suspicious write? (from: ${rollback.sources.join(", ")})`;
}

/** One line that says what the schedule question asks, for a client that shows only `command`. */
function summarizeCronDetail(cron: CronApprovalDetail): string {
  const question = cron.action === "update" ? "Change the schedule without the pre-check?" : "Register without the pre-check?";
  return `${question} (${cron.schedule}): ${cron.prompt}`;
}

/** One line that says what a profile change does, for a client that shows only `command`. */
function summarizeProfileChange(change: ProfileLineChange): string {
  const parts = [
    change.remove !== undefined ? `remove "${change.remove}"` : undefined,
    change.add !== undefined ? `add "${change.add}"` : undefined,
  ].filter((part) => part !== undefined);
  return `USER.md: ${parts.length > 0 ? parts.join(", ") : "change"}`;
}

export function buildPermissionChallengeParams(request: ApprovalRequest): PermissionChallengeParams {
  const base = { toolName: request.toolName, mode: request.mode, scopes: [...request.scopes] };
  switch (request.kind) {
    case "path":
    case "bash":
      return {
        command: request.command ?? `${request.toolName} (${request.mode}) ${request.accesses.map((a) => a.path).join(" ")}`,
        ...base,
        kind: request.kind,
        paths: request.accesses.map((a) => ({ path: a.path, mode: a.mode, ...(a.basis !== undefined ? { basis: a.basis } : {}) })),
        ...(request.folder !== undefined ? { folder: request.folder } : {}),
      };
    case "profile":
      return { command: summarizeProfileChange(request.change), ...base, kind: "profile", change: { ...request.change } };
    case "cron": {
      const cron = request.cron;
      return {
        command: summarizeCronDetail(cron),
        ...base,
        kind: "cron",
        cron: {
          project: cron.project,
          schedule: cron.schedule,
          ...(cron.watch !== undefined ? { watch: [...cron.watch] } : {}),
          prompt: cron.prompt,
          purpose: cron.purpose,
          ...(cron.action !== undefined ? { action: cron.action } : {}),
        },
      };
    }
    case "rollback": {
      const rollback = request.rollback;
      return {
        command: summarizeRollbackDetail(rollback),
        ...base,
        kind: "rollback",
        rollback: {
          project: rollback.project,
          file: rollback.file,
          sources: [...rollback.sources],
          lines: [...rollback.lines],
          changedSince: rollback.changedSince,
        },
      };
    }
    case "project": {
      const project = request.project;
      return {
        command: summarizeProjectDetail(project),
        ...base,
        kind: "project",
        project: {
          action: project.action,
          name: project.name,
          ...(project.purpose !== undefined ? { purpose: project.purpose } : {}),
          ...(project.archiveDir !== undefined ? { archiveDir: project.archiveDir } : {}),
        },
      };
    }
    case "browser": {
      const browser = request.browser;
      return {
        command: summarizeBrowserDetail(browser),
        ...base,
        kind: "browser",
        browser: {
          site: browser.site,
          window: browser.window,
          ...(browser.domain !== undefined ? { domain: browser.domain } : {}),
          ...(browser.purpose !== undefined ? { purpose: browser.purpose } : {}),
        },
      };
    }
    case "browser-action": {
      const detail = request.browserAction;
      return {
        command: summarizeBrowserActionDetail(detail),
        ...base,
        kind: "browser-action",
        browserAction: {
          site: detail.site,
          ...(detail.windowSite !== undefined ? { windowSite: detail.windowSite } : {}),
          action: detail.action,
          element: { kind: detail.element.kind, label: detail.element.label },
          ...(detail.text !== undefined ? { text: detail.text } : {}),
          ...(detail.why !== undefined ? { why: detail.why } : {}),
          ...(detail.state !== undefined ? { state: detail.state } : {}),
        },
      };
    }
    case "web-address": {
      const detail = request.webAddress;
      return {
        command: summarizeWebAddressDetail(detail),
        ...base,
        kind: "web-address",
        webAddress: {
          site: detail.site,
          addresses: [...detail.addresses],
          from: detail.from,
          ...(detail.domain !== undefined ? { domain: detail.domain } : {}),
          ...(detail.command !== undefined ? { command: detail.command } : {}),
          ...(detail.purpose !== undefined ? { purpose: detail.purpose } : {}),
        },
      };
    }
  }
}

/**
 * The detail in `raw`, only when its whole shape checks; otherwise absent. Fields the schema does not name are
 * dropped, so only the known shape travels inward.
 */
function checkedDetail<S extends TSchema>(raw: unknown, schema: S): Static<S> | undefined {
  if (!Value.Check(schema, raw)) return undefined;
  const known = Value.Clean(schema, Value.Clone(raw));
  return Value.Check(schema, known) ? known : undefined;
}

/** The choices without the domain ones when the request names no domain they would open. */
function scopesWithDomain(scopes: ApprovalChoice[] | undefined, domain: string | undefined): ApprovalChoice[] | undefined {
  return scopes?.filter((choice) => domain !== undefined || !APPROVAL_DOMAIN_SCOPES.some((d) => d === choice));
}

/** The path list, entry by entry. A `basis` this build does not know is dropped and the path kept: the path still says what is asked. */
function parseChallengePaths(raw: unknown): Static<typeof ChallengePathSchema>[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => {
    if (!isRecord(entry)) return [];
    const basis = Value.Check(ChallengeBasisSchema, entry["basis"]) ? entry["basis"] : undefined;
    const plain = { path: entry["path"], mode: entry["mode"] };
    return Value.Check(ChallengePathSchema, plain)
      ? [{ path: plain.path, mode: plain.mode, ...(basis !== undefined ? { basis } : {}) }]
      : [];
  });
}

/**
 * CLI-side parser. Input is external: a kind arrives with its detail or not at all. A detail that does not check
 * turns the request into the plain variant (`droppedKind` says which kind it was), so the client shows the plain
 * `command` window; path and choice lists drop only the bad entries, and a path request without a path list has an
 * empty one. A dropped detail never touches the other fields — choices, paths and folder read the same either way.
 */
export function parsePermissionChallengeParams(raw: unknown): PermissionChallengeParams {
  const params = isRecord(raw) ? raw : {};
  // A folder choice without the folder it opens is dropped: a window that cannot say which folder it would
  // open must not offer to open one (spec PM-09). A value this build does not know is dropped too.
  const folder = typeof params["folder"] === "string" && params["folder"] !== "" ? params["folder"] : undefined;
  const scopes = Array.isArray(params["scopes"])
    ? params["scopes"]
        .flatMap((s) => APPROVAL_CHOICES.filter((known) => known === s))
        .filter((choice) => folder !== undefined || !APPROVAL_FOLDER_SCOPES.some((f) => f === choice))
    : undefined;
  // The kinds come from the approval kind table (T-1534), so a kind added there is recognized here too.
  const kind = isApprovalKind(params["kind"]) ? params["kind"] : undefined;
  const mode = Value.Check(ChallengeModeSchema, params["mode"]) ? params["mode"] : undefined;
  const base: ChallengeBase = {
    command: typeof params["command"] === "string" ? params["command"] : "",
    ...(typeof params["toolName"] === "string" ? { toolName: params["toolName"] } : {}),
    ...(mode ? { mode } : {}),
    ...(scopes ? { scopes } : {}),
  };
  const folderField =
    folder !== undefined && scopes?.some((c) => APPROVAL_FOLDER_SCOPES.some((f) => f === c)) ? { folder } : {};
  const plain = (droppedKind?: PathlessChallengeKind): PlainChallengeParams => ({
    ...base,
    ...(Array.isArray(params["paths"]) ? { paths: parseChallengePaths(params["paths"]) } : {}),
    ...folderField,
    ...(droppedKind !== undefined ? { droppedKind } : {}),
  });
  switch (kind) {
    case undefined:
      return plain();
    case "path":
    case "bash":
      return { ...base, kind, paths: parseChallengePaths(params["paths"]), ...folderField };
    case "profile": {
      // A change naming neither line says nothing to approve, so it is dropped like a malformed one.
      const change = checkedDetail(params["change"], ProfileChangeDetailSchema);
      return change !== undefined && (change.remove !== undefined || change.add !== undefined)
        ? { ...base, kind, change }
        : plain(kind);
    }
    case "cron": {
      const cron = checkedDetail(params["cron"], CronDetailSchema);
      return cron !== undefined ? { ...base, kind, cron } : plain(kind);
    }
    case "rollback": {
      const rollback = checkedDetail(params["rollback"], RollbackDetailSchema);
      return rollback !== undefined ? { ...base, kind, rollback } : plain(kind);
    }
    case "project": {
      const project = checkedDetail(params["project"], ProjectDetailSchema);
      return project !== undefined ? { ...base, kind, project } : plain(kind);
    }
    case "browser": {
      const browser = checkedDetail(params["browser"], BrowserDetailSchema);
      if (browser === undefined) return plain(kind);
      // A domain choice without the domain it opens is dropped, like a folder choice without its folder (PM-26:
      // a window that cannot say which domain it would open must not offer to open one).
      const browserScopes = scopesWithDomain(scopes, browser.domain);
      return { ...base, ...(browserScopes ? { scopes: browserScopes } : {}), kind, browser };
    }
    case "browser-action": {
      const browserAction = checkedDetail(params["browserAction"], BrowserActionDetailSchema);
      if (browserAction === undefined) return plain(kind);
      // Never persistent (PM-29): whatever else arrived, the window offers what the kind table allows.
      return { ...base, ...(scopes ? { scopes: offeredChoices(kind, scopes) } : {}), kind, browserAction };
    }
    case "web-address": {
      const webAddress = checkedDetail(params["webAddress"], WebAddressDetailSchema);
      if (webAddress === undefined) return plain(kind);
      const webScopes = scopesWithDomain(scopes, webAddress.domain);
      return { ...base, ...(webScopes ? { scopes: webScopes } : {}), kind, webAddress };
    }
  }
}

// ── Permission response (client → gateway) ────────────────────────────────────
// The client answers a `confirm` req with a `res` frame carrying the same id: `{ allowed }` from an old client,
// `{ allowed, scope }` from a new one. The answer widens access, so it is read here and nowhere else (principle 2).

/** A candidate answer: a `res` frame with a string id. Its payload is read by `permissionAnswerOf`. */
const PermissionResponseFrameSchema = Type.Object({
  type: Type.Literal("res"),
  id: Type.String(),
  payload: Type.Optional(Type.Unknown()),
});

/** A permission answer as the gateway uses it: which question, and the choice (or `"deny"`). */
export type PermissionResponse = { readonly requestId: string; readonly answer: ApprovalChoice | "deny" };

/** The answer frame a client sends. Only `"deny"` sends `allowed: false` alone; a choice always carries its scope. */
export type PermissionResponseFrame = {
  readonly type: "res";
  readonly id: string;
  readonly ok: true;
  readonly payload: { readonly allowed: false } | { readonly allowed: true; readonly scope: ApprovalChoice };
};

/**
 * What an answer payload means. Anything other than `allowed: true` is a denial — a payload that is missing or
 * not a record included, so a malformed answer still ends the wait instead of leaving the window hanging.
 * `allowed: true` without a `scope` comes from an old client and is read as `"once"`. A `scope` this build does
 * not know is denied, so access never widens; the router also rejects scopes it did not offer.
 */
export function permissionAnswerOf(payload: unknown): ApprovalChoice | "deny" {
  if (!isRecord(payload) || payload["allowed"] !== true) return "deny";
  const scope = payload["scope"];
  if (scope === undefined) return "once";
  return APPROVAL_CHOICES.find((known) => known === scope) ?? "deny";
}

/**
 * Gateway-side reader. `undefined` means the frame is not a `res` with a string id, so it is not an answer and
 * goes to normal request handling. Whether the id names a pending question is the connection's call.
 */
export function parsePermissionResponse(frame: unknown): PermissionResponse | undefined {
  if (!Value.Check(PermissionResponseFrameSchema, frame)) return undefined;
  return { requestId: frame.id, answer: permissionAnswerOf(frame.payload) };
}

/** Client-side builder, the shape `parsePermissionResponse` reads. */
export function buildPermissionResponse(requestId: string, answer: ApprovalChoice | "deny"): PermissionResponseFrame {
  return {
    type: "res",
    id: requestId,
    ok: true,
    payload: answer === "deny" ? { allowed: false } : { allowed: true, scope: answer },
  };
}

// ── Hello payload ─────────────────────────────────────────────────────────────

export type HelloPayload = {
  type: "hello-ok";
  protocol: number;
  server: { version: string; connId: string };
  features: { methods: string[] };
};

/** `serverVersion` is the Gateway's build identity (`core/gateway/build-identity.ts`), or its package version when unknown. */
export function buildHelloPayload(params: {
  protocolVersion: number;
  serverVersion: string;
  connId: string;
  methods: string[];
}): HelloPayload {
  return {
    type: "hello-ok",
    protocol: params.protocolVersion,
    server: {
      version: params.serverVersion,
      connId: params.connId,
    },
    features: {
      methods: params.methods.slice(),
    },
  };
}

// ── Agent run payloads ─────────────────────────────────────────────────────────

export type AcceptedAgentPayload = {
  runId: string;
  acceptedAt: string;
  sessionId: string;
  sessionKey: string;
  status: "accepted";
  /**
   * How many of the request's pictures the run got (T-2394): all of them, or 0 when the session is not one the owner
   * types in. Only on the answer to a request with pictures — absent there, the Gateway is older and dropped them.
   */
  pictures?: number;
};

export type FinalAgentPayload =
  | { runId: string; status: "timeout" }
  | { runId: string; status: "aborted"; summary?: string }
  | { runId: string; status: "error"; summary?: string }
  | {
      runId: string;
      status: "ok";
      summary: string;
      result: {
        payloads: Array<{ text: string }>;
        meta: { attempt?: number; model?: string };
      };
    };

export type GatewayWaitResult =
  | { runId: string | undefined; status: "timeout" }
  | { runId: string; status: "aborted"; startedAt: string | null; endedAt: string | null; summary?: string }
  | { runId: string; status: "error"; startedAt: string | null; endedAt: string | null; error?: string }
  | { runId: string; status: "ok"; startedAt: string | null; endedAt: string | null };

export type FinalAgentResponse =
  | { ok: true; payload: FinalAgentPayload }
  | { ok: false; payload: { runId: string; status: "error"; summary: string }; error: { code: string; message: string } };

export type AcceptedResult = {
  runId: string;
  acceptedAt: string;
  sessionId: string;
  sessionKey: string;
};

type RunSnapshotFields = {
  runId: string;
  startedAt: string | null;
  completedAt: string | null;
  result?: { text: string; attempt: number; model: string } | null;
  error?: string | null;
  abortReason?: string | null;
};

/**
 * A finished run as the adapter reads it, one branch per terminal status. Declared here rather than
 * aliased from `contracts/runtime.ts` so the wire contract does not lean on internal types; the
 * runtime's snapshot is assignable to it, which keeps the two from drifting.
 */
export type RunSnapshot =
  | (RunSnapshotFields & { status: "complete" })
  | (RunSnapshotFields & { status: "error" })
  | (RunSnapshotFields & { status: "aborted" });

// ---------------------------------------------------------------------------
// run.completed event payload
// ---------------------------------------------------------------------------

/**
 * Data payload of the `run.completed` event.
 *
 * Shape emitted by `complete()` in `app/agent/run-lifecycle.ts`. WS frames are external input crossing a
 * process boundary, so they are validated only here; only typed objects flow inward.
 */
export type RunCompletedData = {
  phase: "complete";
  /** Model this run ultimately used */
  model: string;
  /** Attempt count; 2 or more means earlier attempts failed and the run moved to another candidate */
  attempt: number;
  /** `true` when `model` ran in place of the one the run was meant for (`RunCompletedPayload`) */
  substituted?: boolean;
  sessionTotalInput: number;
  sessionTotalOutput: number;
  sessionTotalCacheRead?: number;
  sessionTotalCacheWrite?: number;
  contextOccupiedTokens?: number;
};

/**
 * Returns `undefined` on validation failure; it does not throw.
 *
 * The run must still end normally if the status bar fails to render (fail-soft). Failing to read one event
 * and halting the runtime is far worse.
 *
 * The schema's single source of truth is the event registry in `contracts/runtime-events.ts`. Previously,
 * a separate declaration here meant two places had to change whenever the emitted shape changed. This
 * function keeps only its name and signature for caller compatibility.
 */
export function parseRunCompletedData(raw: unknown): RunCompletedData | undefined {
  return parseEventData("run.completed", raw);
}

// ---------------------------------------------------------------------------
// session.init response payload
// ---------------------------------------------------------------------------

/**
 * Success response of the `session.init` RPC.
 *
 * `trust` is the session trust coordinate the server decided (output reach × input trust). The client
 * only displays this value and never computes it itself (D16: decision inputs must be filled server-side).
 */
export type SessionInitResult = {
  sessionKey: string;
  /** Server-decided trust coordinates. Optional: older servers do not send it. */
  trust?: SessionTrust;
  /** Whether a Telegram channel is bound to the current project. Optional: older servers omit it. */
  telegramBound?: boolean;
  /**
   * Absolute path of this session's working folder (project directory). The CLI shows it as a one-line
   * working-folder notice, because where the CLI was launched is not the workspace (project-fs-boundary
   * D-A6). Older servers omit it.
   */
  workspaceDir?: string;
  /**
   * Notifications (cron results, security alerts) queued while no window was open for this project.
   * Sent only when `wantsMissed` is set; the server project inbox is then emptied. Not sent to old CLIs.
   */
  missed?: MissedNotifications;
  /**
   * System job runs in progress when the response was built — this connection's project and global jobs
   * only. Lets a CLI that connects after a run started show it; later `systemJobActivity` events add and
   * remove from it. An empty array is a snapshot too ("nothing running"); absent means an older server.
   */
  runningSystemJobs?: RunningSystemJob[];
  /**
   * The user's schedules of this connection's project when the response was built — running ones and
   * countdowns. Later `cronActivity` events replace entries by `jobId`. An empty array is a snapshot too;
   * absent means an older server.
   */
  cronJobs?: CronJobSnapshot[];
  /**
   * The session's recent turns, read the same way `/resume` reads them (T-234). Sent only when `wantsRecent`
   * is set — a CLI's first connect — so a reconnect or `/project` switch does not redraw a screen that
   * already shows them. A line without the transcript shape is dropped (the screen loses one line).
   */
  recent?: TranscriptLine[];
  /**
   * Sent with `recent`: how many lines of that conversation a newer build wrote and its record left out (T-1752),
   * so the window says so under the redrawn turns. Absent when there are none (or from an older server); read apart
   * from the schema, so a malformed value drops only this field.
   */
  recentNewerLines?: number;
  /**
   * The run in progress when the response was built, sent with `recent`: the run on this seat, else the run of
   * the conversation the seat points at, whichever seat started it (T-950 D4). Its events reach this window
   * from now on; earlier pieces are not sent again.
   */
  activeRunId?: string;
  /**
   * The channel of the seat that started `activeRunId` (`cli`, `telegram`) — what that run's `run.started`
   * carried, which a window that joins midway never receives (T-1004). Absent for an unlabeled run, and
   * meaningless without `activeRunId`. A malformed value is dropped on its own: it only labels lines.
   */
  activeRunChannel?: string;
  /**
   * Whether `/bypass` is on for this session, read from the server's bypass store at answer time (T-1213).
   * The CLI's status line takes it from here, so a project switch or a Gateway restart cannot leave the shown
   * state behind. Absent when the value is missing or not a boolean — read apart from the schema, so a bad value
   * drops only this field, and the CLI then keeps what it shows and says it could not read it.
   */
  bypass?: boolean;
};

/**
 * Response of the `chat.history` RPC (T-1305). `messages` are wire lines, copied field by field from the stored
 * lines (`adapters/gateway/transcript-lines.ts`), so a key the jsonl carries but the wire line does not declare
 * never reaches a client. `status` is `not_found` (with no messages) when the session does not exist.
 */
export type ChatHistoryPayload = {
  status: ChatHistoryStatus;
  sessionKey: string;
  messages: TranscriptLine[];
};

/**
 * Response of the `agent.abort` RPC (T-1293): the runtime's abort result as is. Declared here so the response shape
 * is part of the wire fingerprint.
 */
export type AgentAbortPayload = RuntimeAbortResult;

/** Response of the `sessions.preview` RPC (T-1305): the session's latest wire lines, copied as for `chat.history`. */
export type SessionsPreviewPayload = {
  messages: TranscriptLine[];
};

// Does not reject additionalProperties: old CLIs must not break when the server adds fields
// (forward compatibility). `trust` is Optional for the opposite direction (old server +
// new CLI): the `audience` an old server sent is a field this schema does not know, so it
// is ignored as is, and only the badge goes unshown.
const SessionInitOkSchema = Type.Object({
  ok: Type.Literal(true),
  sessionKey: Type.String({ minLength: 1 }),
  trust: Type.Optional(
    Type.Object({
      reach: Type.Union([Type.Literal("owner-only"), Type.Literal("third-party")]),
      trust: Type.Union([
        Type.Literal("live-owner"),
        Type.Literal("deferred-owner"),
        Type.Literal("third-party"),
      ]),
    }),
  ),
  telegramBound: Type.Optional(Type.Boolean()),
  workspaceDir: Type.Optional(Type.String({ minLength: 1 })),
  missed: Type.Optional(MissedNotificationsSchema),
  runningSystemJobs: Type.Optional(Type.Array(RunningSystemJobSchema)),
  recent: Type.Optional(Type.Array(Type.Unknown())),
  activeRunId: Type.Optional(Type.String({ minLength: 1 })),
  // `activeRunChannel` is read apart from the schema, like `cronJobs`: a bad label must not drop the response.
  // `bypass` too: a malformed value must not drop the trust badge and the recent turns with it.
});

/**
 * Returns `undefined` on validation failure; it does not throw.
 *
 * Dropping the session connection over one status bar badge is far worse (fail-soft).
 * Note: this fail-soft applies only to **display**. Policy decisions, by contrast, stay fail-closed:
 * when trust coordinates are unknown they are denied with `NARROWEST_TRUST`. Do not mix the two directions.
 */
export function parseSessionInitOk(raw: unknown): SessionInitResult | undefined {
  if (!Value.Check(SessionInitOkSchema, raw)) return undefined;
  const { sessionKey, trust, telegramBound, workspaceDir, missed, runningSystemJobs, recent, activeRunId } = raw as {
    sessionKey: string;
    trust?: SessionTrust;
    telegramBound?: boolean;
    workspaceDir?: string;
    missed?: MissedNotifications;
    runningSystemJobs?: RunningSystemJob[];
    recent?: unknown[];
    activeRunId?: string;
  };
  // Read apart from the schema: a malformed schedule entry drops only that entry, not the connection.
  const cronJobs = parseCronJobSnapshots((raw as { cronJobs?: unknown }).cronJobs);
  const rawChannel = (raw as { activeRunChannel?: unknown }).activeRunChannel;
  const activeRunChannel = activeRunId !== undefined && typeof rawChannel === "string" && rawChannel !== "" ? rawChannel : undefined;
  const rawBypass = (raw as { bypass?: unknown }).bypass;
  const recentNewerLines = recent !== undefined ? readNewerLines((raw as { recentNewerLines?: unknown }).recentNewerLines) : 0;
  return {
    sessionKey,
    ...(trust ? { trust } : {}),
    ...(telegramBound !== undefined ? { telegramBound } : {}),
    ...(workspaceDir ? { workspaceDir } : {}),
    ...(missed ? { missed } : {}),
    // Kept even when empty: an empty snapshot clears what the CLI still shows from before.
    ...(runningSystemJobs !== undefined
      ? { runningSystemJobs: runningSystemJobs.map((j) => ({ job: j.job, ...(j.projectId !== undefined ? { projectId: j.projectId } : {}) })) }
      : {}),
    ...(cronJobs !== undefined ? { cronJobs } : {}),
    ...(recent !== undefined ? { recent: readTranscriptLines(recent).messages } : {}),
    ...(recentNewerLines > 0 ? { recentNewerLines } : {}),
    ...(activeRunId !== undefined ? { activeRunId } : {}),
    ...(activeRunChannel !== undefined ? { activeRunChannel } : {}),
    ...(typeof rawBypass === "boolean" ? { bypass: rawBypass } : {}),
  };
}

/**
 * One reason that keeps the gateway alive after the last CLI connection closes.
 *
 * The decision (`core/gateway/idle-policy.ts`) and the display (`status` RPC → `sponge gateway status`,
 * `sponge chat` exit message) read the same value, so the reason shown never drifts from actual liveness.
 */
export type KeepAliveReason =
  /** Process launched by the OS service (always-on mode) — does not exit on idle. */
  | { kind: "service" }
  | { kind: "telegram" }
  /** Count of user- and config-scheduled (message job) entries. */
  | { kind: "cron"; jobs: number }
  /** Number of unfinished runs (accepted, waiting, awaiting approval, streaming). */
  | { kind: "run"; runs: number }
  /**
   * System job runs (distillation, structure review, …) **in progress right now**. Registered ones are not a
   * reason. The wire kind keeps its old name so older CLIs still read the response.
   */
  | { kind: "maintenance"; jobs: number };

/**
 * The reason a connected remote channel keeps the gateway alive. The wire kind predates channel
 * descriptors and stays `"telegram"` — the `status` RPC and `sponge gateway status` already read it, and
 * Telegram is the only remote channel. `core` uses this constant instead of spelling the channel name.
 */
export const CHANNELS_KEEP_ALIVE_REASON: KeepAliveReason = { kind: "telegram" };

/**
 * One system job in one scope, as the `status` RPC reports it — data only, never put into a prompt.
 * Times are ISO strings. `nextRunAt` already past means the job is due now (it may be held until a run in
 * progress ends); absent means the schedule has no further slot.
 */
export type SystemJobStatus = {
  job: string;
  /** Absent for a global job. */
  projectId?: string;
  running: boolean;
  /** Start of the last successful run. */
  lastRunAt?: string;
  lastResult?: { outcome: "done" | "nothing" | "failed"; at: string; reason?: string };
  consecutiveFailures: number;
  nextRunAt?: string;
};

/**
 * One file this Gateway keeps read-only because of its format (T-1760). `kind` is `NewerFormat["kind"]`
 * (`contracts/persisted-format.ts`); `consequence` is there only when the file means more than unsaved changes.
 */
export type NewerFormatFileStatus = {
  path: string;
  kind: NewerFormat["kind"];
  consequence?: NewerFileConsequence;
};

/** Success response of the `status` RPC. `defaultModel` is omitted when there is no default profile. */
export type GatewayStatusPayload = {
  uptime: number;
  activeSessions: number;
  defaultModel?: string;
  pid: number;
  keepAlive: KeepAliveReason[];
  /** Absent from Gateways older than the system job queue, and when the queue is not wired in. */
  systemJobs?: SystemJobStatus[];
  /** Same value as `GatewayHealthPayload.logWriteErrors`. */
  logWriteErrors?: number;
  /** Same value as `GatewayHealthPayload.channels` (the CLI warns when a channel's polling is stopped). */
  channels?: Record<string, ChannelHealth>;
  /**
   * Present (always `true`) only while the project list cannot be read, so every project's system jobs are stopped
   * (T-1520). Absent when it reads, and from Gateways older than the field. The CLI warns with the file's path.
   */
  projectRegistryUnreadable?: true;
  /**
   * The files kept read-only because of their format now — the config file first, then state files (T-1760).
   * Present only when there is at least one; absent otherwise and from Gateways older than the field. The CLI shows
   * them in the words of the start notice.
   */
  newerFormatFiles?: NewerFormatFileStatus[];
  /**
   * Conversation-record lines that could not be written since this Gateway started (T-1544). Present only when at
   * least one was lost; absent otherwise and from Gateways older than the field. The CLI warns with the log's path.
   */
  transcriptWriteErrors?: number;
  /** Session store file writes that failed since start (T-1544); present only when at least one did, like the above. */
  sessionStoreWriteErrors?: number;
  /**
   * Auth profile state writes (error counts, cooldowns) that failed since start (T-1582); present only when at least
   * one did, like the above. Those cooldowns live only in memory and are gone after a restart.
   */
  profileStoreWriteErrors?: number;
  /**
   * The Gateway's build identity (T-1734). The CLI compares it with its own to decide whether this Gateway runs the
   * same code; absent from a Gateway that could not read its own identity, and then not compared — only the
   * protocol number decides (Gateways older than the field speak an older number).
   */
  build?: string;
  /**
   * What replacing this Gateway would interrupt — the same value a protocol-mismatch rejection carries, so a CLI that
   * found another build by `build` can decide whether a replacement is safe. The probe asking is not counted.
   */
  activity?: GatewayActivity;
  /**
   * The Gateway's health notices, each worded as `sponge gateway status` prints it (`status-notices.ts`). Present only
   * when there is at least one; absent otherwise and from Gateways older than the field. A CLI that finds it shows
   * these lines in place of reading the health fields above one by one — those stay for older CLIs.
   */
  notices?: StatusNotice[];
};

const JobCountSchema = Type.Integer({ minimum: 0 });
const LogWriteErrorsSchema = Type.Integer({ minimum: 0 });
// Sent only when something was lost, so zero is not a value the Gateway sends.
const StoreWriteErrorsSchema = Type.Integer({ minimum: 1 });

// Shared by `status` and `health`: one schema, so the two payloads cannot disagree on what a channel reports.
const ChannelHealthSchema = Type.Object({
  polling: Type.Union([
    Type.Literal("starting"),
    Type.Literal("running"),
    Type.Literal("restarting"),
    Type.Literal("failed"),
    Type.Literal("stopped"),
  ]),
  restarts: JobCountSchema,
  lastError: Type.Optional(Type.String()),
});

const KeepAliveReasonSchema = Type.Union([
  Type.Object({ kind: Type.Literal("service") }),
  Type.Object({ kind: Type.Literal("telegram") }),
  Type.Object({ kind: Type.Literal("cron"), jobs: JobCountSchema }),
  Type.Object({ kind: Type.Literal("run"), runs: JobCountSchema }),
  Type.Object({ kind: Type.Literal("maintenance"), jobs: JobCountSchema }),
]);

const SystemJobStatusSchema = Type.Object({
  job: Type.String({ minLength: 1 }),
  projectId: Type.Optional(Type.String({ minLength: 1 })),
  running: Type.Boolean(),
  lastRunAt: Type.Optional(Type.String({ minLength: 1 })),
  lastResult: Type.Optional(
    Type.Object({
      outcome: Type.Union([Type.Literal("done"), Type.Literal("nothing"), Type.Literal("failed")]),
      at: Type.String({ minLength: 1 }),
      reason: Type.Optional(Type.String()),
    }),
  ),
  consecutiveFailures: JobCountSchema,
  nextRunAt: Type.Optional(Type.String({ minLength: 1 })),
});

const StatusNoticeSchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  text: Type.String({ minLength: 1 }),
});

const NewerFormatFileStatusSchema = Type.Object({
  path: Type.String({ minLength: 1 }),
  kind: Type.Union([Type.Literal("version"), Type.Literal("fields"), Type.Literal("older")]),
  consequence: Type.Optional(Type.Literal("project_skills_off")),
});

// Does not reject additionalProperties (forward compatibility; same reason as `SessionInitOkSchema`).
// `systemJobs` is optional the other way round: a Gateway older than the system job queue omits it.
const GatewayStatusSchema = Type.Object({
  ok: Type.Literal(true),
  uptime: Type.Number({ minimum: 0 }),
  activeSessions: Type.Integer({ minimum: 0 }),
  defaultModel: Type.Optional(Type.String()),
  pid: Type.Integer({ minimum: 1 }),
  keepAlive: Type.Array(KeepAliveReasonSchema),
  systemJobs: Type.Optional(Type.Array(SystemJobStatusSchema)),
  logWriteErrors: Type.Optional(LogWriteErrorsSchema),
  channels: Type.Optional(Type.Record(Type.String(), ChannelHealthSchema)),
  projectRegistryUnreadable: Type.Optional(Type.Literal(true)),
  // Sent only when there is one, so an empty list is not a value the Gateway sends.
  newerFormatFiles: Type.Optional(Type.Array(NewerFormatFileStatusSchema, { minItems: 1 })),
  transcriptWriteErrors: Type.Optional(StoreWriteErrorsSchema),
  sessionStoreWriteErrors: Type.Optional(StoreWriteErrorsSchema),
  profileStoreWriteErrors: Type.Optional(StoreWriteErrorsSchema),
  build: Type.Optional(Type.String({ minLength: 1 })),
  activity: Type.Optional(GatewayActivitySchema),
  // Sent only when there is one, so an empty list is not a value the Gateway sends.
  notices: Type.Optional(Type.Array(StatusNoticeSchema, { minItems: 1 })),
});

/**
 * Returns `undefined` on validation failure; it does not throw.
 *
 * A response without `pid` or `keepAlive`, or one carrying a reason kind that no longer exists
 * (`idle-shutdown-never`), is `undefined` too. Callers must read "response arrived but cannot be
 * parsed" as **a Gateway with a different contract is running**, not as "shut down".
 */
export function parseGatewayStatus(raw: unknown): GatewayStatusPayload | undefined {
  if (!Value.Check(GatewayStatusSchema, raw)) return undefined;
  const {
    uptime,
    activeSessions,
    defaultModel,
    pid,
    keepAlive,
    systemJobs,
    logWriteErrors,
    channels,
    projectRegistryUnreadable,
    newerFormatFiles,
    transcriptWriteErrors,
    sessionStoreWriteErrors,
    profileStoreWriteErrors,
    build,
    activity,
    notices,
  } = raw as GatewayStatusPayload;
  return {
    uptime,
    activeSessions,
    ...(defaultModel !== undefined ? { defaultModel } : {}),
    pid,
    keepAlive: keepAlive.map((reason) => ({ ...reason })),
    ...(systemJobs !== undefined ? { systemJobs: systemJobs.map((line) => ({ ...line })) } : {}),
    ...(logWriteErrors !== undefined ? { logWriteErrors } : {}),
    ...(channels !== undefined ? { channels: Object.fromEntries(Object.entries(channels).map(([name, h]) => [name, { ...h }])) } : {}),
    ...(projectRegistryUnreadable === true ? { projectRegistryUnreadable } : {}),
    ...(newerFormatFiles !== undefined ? { newerFormatFiles: newerFormatFiles.map((file) => ({ ...file })) } : {}),
    ...(transcriptWriteErrors !== undefined ? { transcriptWriteErrors } : {}),
    ...(sessionStoreWriteErrors !== undefined ? { sessionStoreWriteErrors } : {}),
    ...(profileStoreWriteErrors !== undefined ? { profileStoreWriteErrors } : {}),
    ...(build !== undefined ? { build } : {}),
    ...(activity !== undefined ? { activity: { activeRuns: activity.activeRuns, clients: activity.clients } } : {}),
    ...(notices !== undefined ? { notices: notices.map(({ id, text }) => ({ id, text })) } : {}),
  };
}

// ── health ────────────────────────────────────────────────────────────────────

/**
 * Session lane state in the `health` RPC — counts only. Lane names are sessionKeys (they carry channel
 * identifiers), so no lane is named here; which session is stuck is a question for the logs.
 *
 * A lane that stays `running` while `maxQueued` keeps growing is the silent failure this field exists to
 * show: one session's turn never ends and every later message waits behind it.
 */
export type LaneHealth = {
  /** Lanes executing a task right now (one per session whose turn is in progress). */
  running: number;
  /** Tasks waiting across all lanes; the task a lane is running is not counted. */
  queued: number;
  /** Largest number of waiting tasks in a single lane. */
  maxQueued: number;
};

/** Success response of the `health` RPC. `lanes` is absent when lane state is not wired in. */
export type GatewayHealthPayload = {
  uptime: number;
  nodeVersion: string;
  memoryMb: number;
  /** Saved sessions across all projects (not sessions running now). */
  activeSessions: number;
  registeredProviders: string[];
  lanes?: LaneHealth;
  /**
   * Failed writes to the Gateway's own log file since it started. Logging is fail-soft, so this count is
   * the only sign that gateway.log stopped growing (full disk, permissions). Absent when the Gateway's log
   * sink is not a file (tests).
   */
  logWriteErrors?: number;
  /**
   * Inbound connection state per channel name (`ChannelAdapter.health`). Absent when not wired in; only
   * channels that report a state appear.
   */
  channels?: Record<string, ChannelHealth>;
};

const LaneHealthSchema = Type.Object({
  running: JobCountSchema,
  queued: JobCountSchema,
  maxQueued: JobCountSchema,
});

// Does not reject additionalProperties (forward compatibility; same reason as `GatewayStatusSchema`).
export const GatewayHealthSchema = Type.Object({
  uptime: Type.Number({ minimum: 0 }),
  nodeVersion: Type.String(),
  memoryMb: Type.Number({ minimum: 0 }),
  activeSessions: Type.Integer({ minimum: 0 }),
  registeredProviders: Type.Array(Type.String()),
  lanes: Type.Optional(LaneHealthSchema),
  logWriteErrors: Type.Optional(LogWriteErrorsSchema),
  channels: Type.Optional(Type.Record(Type.String(), ChannelHealthSchema)),
});

// ── project.list ──────────────────────────────────────────────────────────────

/**
 * One row of `project.list`'s optional `entries` — the owner command service's `ProjectSummary` on the wire.
 * Optional so a response without `entries` still answers; the CLI then shows the response's `text`.
 * `deleteRefusal` is optional too: it is absent when nothing refuses the deletion.
 */
const ProjectListEntrySchema = Type.Object({
  name: Type.String({ minLength: 1 }),
  current: Type.Boolean(),
  description: Type.Optional(Type.String()),
  lastActiveAt: Type.Optional(Type.String()),
  scheduledJobs: Type.Integer({ minimum: 0 }),
  deletable: Type.Boolean(),
  deleteRefusal: Type.Optional(Type.Union([Type.Literal("in-use"), Type.Literal("open-elsewhere")])),
});

export type ProjectListEntry = {
  readonly name: string;
  readonly current: boolean;
  readonly description?: string;
  readonly lastActiveAt?: string;
  readonly scheduledJobs: number;
  readonly deletable: boolean;
  readonly deleteRefusal?: "in-use" | "open-elsewhere";
};

const ProjectListEntriesSchema = Type.Array(ProjectListEntrySchema);

/**
 * The `entries` of a `project.list` response, or undefined when the field is absent or malformed — the caller
 * then falls back to the response's `text`.
 */
export function parseProjectListEntries(raw: unknown): ProjectListEntry[] | undefined {
  if (!Value.Check(ProjectListEntriesSchema, raw)) return undefined;
  return (raw as ProjectListEntry[]).map((entry) => ({ ...entry }));
}

const ProjectListArchiveDirSchema = Type.Object({ archiveDir: Type.String({ minLength: 1 }) });

/**
 * The gateway's archive folder from a `project.list` response, or undefined when the field is absent or
 * malformed. The delete question then names no path rather than guessing one.
 */
export function parseProjectListArchiveDir(payload: unknown): string | undefined {
  if (!Value.Check(ProjectListArchiveDirSchema, payload)) return undefined;
  return (payload as { archiveDir: string }).archiveDir;
}

/**
 * contracts/gateway/admin-params.ts
 *
 * Parameter parsing for admin RPCs (`skill.*`·`project.*`·`context.*`·`bypass.*`·`grants.*`·`structure.*`·`browser.*`).
 *
 * Like `params.ts`, the functions here **return the values they read together with their types**
 * (`ParsedParams`) — no casts or `typeof` checks remain in handlers.
 *
 * ⚠️ **Strictness differs per method group, intentionally preserved as current behavior.**
 *  - `skill.*` — does not reject. Missing or wrongly shaped values are read as "absent". The one exception is
 *    `skill.setEnabled`: a misread `enabled` would switch a skill the wrong way.
 *  - `project.*` — only the name is strict. Other fields are read as "absent" when wrong; an absent
 *    `confirmed` never deletes (T-2058).
 *  - `context.*` — `sessionKey` must be a string. Only `context.inspect` rejects an empty string.
 *  - `bypass.*`·`grants.*` — rejects an empty `sessionKey` (a permission-handling path — spec PM-13·PM-14).
 *  - `structure.*` — rejects an empty `sessionKey`, and a `numbers` list that is not what it should be:
 *    a list that was misread must never widen to "apply everything" (spec WM-04).
 * Unifying them to one side would be a behavior change.
 *
 * Default values (the default session key and default channel key) are not filled in here;
 * they are handler policy, not validation.
 */
import type { ParsedParams } from "./frames.js";
import { parseStructureRename, parseStructureSelection } from "../projects/structure-review.js";
import { PROJECT_ID_RE } from "../projects/manifest.js";
import { LOCAL_BINDING_PREFIX } from "../channels/local-channel.js";

const ok = <T>(value: T): ParsedParams<T> => ({ ok: true, value });
const fail = (reason: string): ParsedParams<never> => ({ ok: false, reason });

/** Reads an object's fields (arrays included), or an empty object otherwise,
 * so a missing or primitive parameter is still judged by per-field rules. */
function fieldsOf(params: unknown): Record<string, unknown> {
  return params != null && typeof params === "object" ? (params as Record<string, unknown>) : {};
}

/** The string with surrounding whitespace trimmed; `undefined` if it is not a string or is empty. */
function trimmedOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

const stringOrUndefined = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

// ── skill.* ───────────────────────────────────────────────────────────────────

export type SkillParams = {
  /** If absent, the handler uses the default session key. */
  readonly sessionKey: string | undefined;
  /** Empty string if not a string; name validation is done by the service (`invalid_name`). */
  readonly name: string;
  /** True only when the value is `true`. */
  readonly toUser: boolean;
  /** Trash entry for `skill.restore`. Empty string if not a string. */
  readonly entry: string;
};

export function readSkillParams(params: unknown): SkillParams {
  const fields = fieldsOf(params);
  const name = fields["name"];
  const entry = fields["entry"];
  return {
    sessionKey: trimmedOrUndefined(fields["sessionKey"]),
    name: typeof name === "string" ? name.trim() : "",
    toUser: fields["toUser"] === true,
    entry: typeof entry === "string" ? entry.trim() : "",
  };
}

export type SkillSetEnabledParams = {
  /** If absent, the handler uses the default session key. */
  readonly sessionKey: string | undefined;
  readonly name: string;
  readonly enabled: boolean;
};

export function parseSkillSetEnabledParams(params: unknown): ParsedParams<SkillSetEnabledParams> {
  const fields = fieldsOf(params);
  const name = trimmedOrUndefined(fields["name"]);
  const enabled = fields["enabled"];
  if (name === undefined) return fail("skill.setEnabled requires name");
  if (typeof enabled !== "boolean") return fail("skill.setEnabled requires enabled (true or false)");
  return ok({ sessionKey: trimmedOrUndefined(fields["sessionKey"]), name, enabled });
}

// ── project.* ─────────────────────────────────────────────────────────────────

/**
 * The CLI binding every request without a channel key uses, and the project a new `sponge chat` window
 * opens (the last one a window switched to). It is the only CLI binding written to the registry.
 */
export const CLI_DEFAULT_CHANNEL_KEY = `${LOCAL_BINDING_PREFIX}default` as const;

/**
 * Start of the key one `sponge chat` window sends for itself (T-422). The gateway reads a window's project
 * from its live connection, never from the registry, so a closed window leaves nothing behind.
 */
export const CLI_WINDOW_KEY_PREFIX = `${LOCAL_BINDING_PREFIX}w-` as const;

/** Whether the key names one CLI window (the prefix and a non-empty tail). */
export function isCliWindowKey(key: string): boolean {
  return key.startsWith(CLI_WINDOW_KEY_PREFIX) && key.length > CLI_WINDOW_KEY_PREFIX.length;
}

/** Channel key. If absent, the handler uses the default channel key. */
export function readChannelKeyParam(params: unknown): string | undefined {
  return trimmedOrUndefined(fieldsOf(params)["channelKey"]);
}

const PROJECT_NAME_REASONS = {
  "project.use": "project.use requires a valid name",
  "project.new": "project.new requires a valid name (lowercase letters and digits, single _ between them)",
  "project.delete": "project.delete requires a valid name",
} as const;

/**
 * Start of the `project.delete` error when a channel tries to delete the project it is bound to.
 * The owner command service builds the reason from it; tests match the same string.
 */
export const PROJECT_IN_USE_REASON_PREFIX = "cannot delete the project this channel is using:";

/** Start of the `project.delete` error for a project another connected CLI window has open (T-422). */
export const PROJECT_OPEN_ELSEWHERE_REASON_PREFIX = "cannot delete a project another CLI window has open:";

/** Start of the `project.delete` error for a request that does not say the deletion was confirmed (T-2058). */
export const PROJECT_UNCONFIRMED_REASON_PREFIX = "project deletion was not confirmed:";

export function parseProjectNameParams(
  method: keyof typeof PROJECT_NAME_REASONS,
  params: unknown,
): ParsedParams<{ name: string }> {
  const name = fieldsOf(params)["name"];
  if (typeof name !== "string" || !PROJECT_ID_RE.test(name)) return fail(PROJECT_NAME_REASONS[method]);
  return ok({ name });
}

/**
 * `confirmed` says the deletion is the user's decision: they answered yes, or the client has no way to ask and the
 * typed command is the decision. Anything but `true` reads as not confirmed, so a client that leaves the field out
 * gets a refusal instead of a deletion (T-2058).
 */
export type ProjectDeleteParams = {
  readonly name: string;
  readonly confirmed: boolean;
};

export function parseProjectDeleteParams(params: unknown): ParsedParams<ProjectDeleteParams> {
  const named = parseProjectNameParams("project.delete", params);
  if (!named.ok) return named;
  return ok({ name: named.value.name, confirmed: fieldsOf(params)["confirmed"] === true });
}

/**
 * `purpose` is the user's description of the project. An older client may still send `autonomy` (the
 * removed interview's third answer); it is ignored, not refused.
 */
export type ProjectNewParams = {
  readonly name: string;
  readonly tone: string | undefined;
  readonly purpose: string | undefined;
};

export function parseProjectNewParams(params: unknown): ParsedParams<ProjectNewParams> {
  const named = parseProjectNameParams("project.new", params);
  if (!named.ok) return named;
  const fields = fieldsOf(params);
  return ok({
    name: named.value.name,
    tone: stringOrUndefined(fields["tone"]),
    purpose: stringOrUndefined(fields["purpose"]),
  });
}

// ── context.* ─────────────────────────────────────────────────────────────────

export function parseContextInspectParams(params: unknown): ParsedParams<{ sessionKey: string }> {
  const sessionKey = fieldsOf(params)["sessionKey"];
  if (typeof sessionKey !== "string" || sessionKey.length === 0) {
    return fail("context.inspect: sessionKey (string) is required");
  }
  return ok({ sessionKey });
}

export function parseContextSetParams(
  params: unknown,
): ParsedParams<{ sessionKey: string; key: string; value: string }> {
  const { sessionKey, key, value } = fieldsOf(params);
  if (typeof sessionKey !== "string" || typeof key !== "string" || typeof value !== "string") {
    return fail("context.set: sessionKey, key and value (string) are required");
  }
  return ok({ sessionKey, key, value });
}

/** `context.list` and `context.clear`: an empty string also passes (unlike `context.inspect`). */
export function parseContextSessionParams(
  method: "context.list" | "context.clear",
  params: unknown,
): ParsedParams<{ sessionKey: string }> {
  const sessionKey = fieldsOf(params)["sessionKey"];
  if (typeof sessionKey !== "string") return fail(`${method}: sessionKey (string) is required`);
  return ok({ sessionKey });
}

// ── bypass.* · grants.* ───────────────────────────────────────────────────────

/** Requires `sessionKey` to be present; returns the value with surrounding whitespace trimmed. */
export function parseRequiredSessionKeyParams(params: unknown): ParsedParams<{ sessionKey: string }> {
  const sessionKey = trimmedOrUndefined(fieldsOf(params)["sessionKey"]);
  if (sessionKey === undefined) return fail("sessionKey is required");
  return ok({ sessionKey });
}

export function parseBypassSetParams(params: unknown): ParsedParams<{ sessionKey: string; on: boolean }> {
  const keyed = parseRequiredSessionKeyParams(params);
  if (!keyed.ok) return keyed;
  const on = fieldsOf(params)["on"];
  if (typeof on !== "boolean") return fail("on must be a boolean");
  return ok({ sessionKey: keyed.value.sessionKey, on });
}

/** `browser.login` (T-1471): the session key and the address of the login window, as the user typed it. */
export function parseBrowserLoginParams(params: unknown): ParsedParams<{ sessionKey: string; url: string }> {
  const keyed = parseRequiredSessionKeyParams(params);
  if (!keyed.ok) return keyed;
  const url = fieldsOf(params)["url"];
  if (typeof url !== "string" || url.trim() === "") return fail("url must be a non-empty string");
  return ok({ sessionKey: keyed.value.sessionKey, url: url.trim() });
}

export function parseGrantRevokeParams(params: unknown): ParsedParams<{ sessionKey: string; n: number }> {
  const keyed = parseRequiredSessionKeyParams(params);
  if (!keyed.ok) return keyed;
  const n = fieldsOf(params)["n"];
  if (typeof n !== "number" || !Number.isInteger(n) || n < 1) return fail("n must be a positive integer");
  return ok({ sessionKey: keyed.value.sessionKey, n });
}

// ── structure.* ───────────────────────────────────────────────────────────────

/** `structure.rename`: the session key, the plan number and the new destination (`parseStructureRename`). */
export function parseStructureRenameParams(
  params: unknown,
): ParsedParams<{ sessionKey: string; number: number; to: string }> {
  const keyed = parseRequiredSessionKeyParams(params);
  if (!keyed.ok) return keyed;
  const fields = fieldsOf(params);
  const parsed = parseStructureRename(fields["number"], fields["to"]);
  if (!parsed.ok) return fail("number must be a plan number and to a path inside the project");
  return ok({ sessionKey: keyed.value.sessionKey, ...parsed.value });
}

/**
 * `structure.apply`: the session key, and the chosen numbers when the user chose some. An absent
 * `numbers` means every operation; a present one must be a valid selection or the call is rejected.
 */
export function parseStructureApplyParams(
  params: unknown,
): ParsedParams<{ sessionKey: string; numbers: readonly number[] | undefined }> {
  const keyed = parseRequiredSessionKeyParams(params);
  if (!keyed.ok) return keyed;
  const raw = fieldsOf(params)["numbers"];
  if (raw === undefined) return ok({ sessionKey: keyed.value.sessionKey, numbers: undefined });
  const selection = parseStructureSelection(raw);
  if (!selection.ok) return fail("numbers must be a list of distinct plan numbers");
  return ok({ sessionKey: keyed.value.sessionKey, numbers: selection.value });
}

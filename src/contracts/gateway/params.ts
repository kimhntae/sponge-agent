/**
 * contracts/gateway/params.ts
 *
 * Gateway RPC per-method parameter parsing. External input is validated only at this boundary, and each
 * `parse*Params` returns the values it read (`ParsedParams`) so handlers never re-read `params` with a cast.
 *
 * The refusal reasons are part of the wire answer (handlers prefix them), so their wording and the order
 * of the checks are kept stable. Emptiness is judged on the trimmed string, but the value returned is the
 * one the client sent: these parsers check, they do not normalize.
 */
import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import type { ParsedParams } from "./frames.js";
import { isRecord } from "../parse.js";
import { CLI_WINDOW_KEY_PREFIX, isCliWindowKey } from "./admin-params.js";
import { MAX_TURN_PICTURE_BYTES, MAX_TURN_PICTURES, pictureTypeOf } from "../sessions/turn-picture.js";
import type { ToolPicture } from "../tools/tool-picture.js";
import { AgentProfileInputSchema, type AgentProfileInput } from "../agents/profile.js";

/** `sessions.patch` body; the runtime counterpart of `SessionMetaPatch` (contracts/sessions/store.ts). */
const SessionMetaPatchSchema = Type.Object(
  {
    label: Type.Optional(Type.String()),
    tags: Type.Optional(Type.Array(Type.String())),
  },
  { additionalProperties: false },
);

const ok = <T>(value: T): ParsedParams<T> => ({ ok: true, value });
const fail = (reason: string): ParsedParams<never> => ({ ok: false, reason });

/** A string that is not blank once trimmed. */
const isFilled = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

/**
 * The object's fields with a required, non-blank `sessionKey`, so methods that build on the key read the
 * rest of the same object. `notObject` is the method's own refusal for a non-object.
 */
function keyedFields(
  params: unknown,
  notObject: string,
): ParsedParams<{ sessionKey: string; fields: Record<string, unknown> }> {
  if (!isRecord(params)) return fail(notObject);
  const { sessionKey } = params;
  if (!isFilled(sessionKey)) return fail("sessionKey is required");
  return ok({ sessionKey, fields: params });
}

// ── connect ───────────────────────────────────────────────────────────────────

const ConnectClientSchema = Type.Object({
  id: Type.String(),
  version: Type.String(),
  platform: Type.String(),
  mode: Type.String(),
});

/**
 * Handshake `client.mode` value for a one-shot connection that only queries status and disconnects
 * (`sponge gateway status` and the `sponge chat` exit message). The Gateway does not judge idle when
 * this connection closes: a query must not shut down what it queries.
 */
export const CLIENT_MODE_PROBE = "probe";

export type ConnectParams = {
  readonly minProtocol: number;
  readonly maxProtocol: number;
  readonly client: Static<typeof ConnectClientSchema>;
  readonly authToken?: string;
};

export function parseConnectParams(params: unknown): ParsedParams<ConnectParams> {
  if (!isRecord(params)) {
    return fail("connect params must be an object");
  }
  const { minProtocol, maxProtocol, client, authToken } = params;
  if (typeof minProtocol !== "number" || typeof maxProtocol !== "number") {
    return fail("connect params missing protocol range");
  }
  if (!isRecord(client)) {
    return fail("connect params missing client info");
  }
  if (!Value.Check(ConnectClientSchema, client)) {
    return fail("connect params have invalid client fields");
  }
  if (authToken !== undefined && typeof authToken !== "string") {
    return fail("connect authToken must be a string when provided");
  }
  return ok({ minProtocol, maxProtocol, client, ...(authToken !== undefined ? { authToken } : {}) });
}

// ── agent.* ───────────────────────────────────────────────────────────────────

/**
 * The documented `agent` fields only. Any other field a client sends (`runId`, `projectId`, `models`, ...)
 * is dropped without an error, the same way `chat.send` builds its request: unvalidated input must not
 * reach the runtime, and rejecting would break older clients.
 */
export type AgentParams = {
  readonly message: string;
  readonly sessionKey?: string;
  readonly timeoutMs?: number;
  readonly maxAttempts?: number;
};

export function parseAgentParams(params: unknown): ParsedParams<AgentParams> {
  if (!isRecord(params)) {
    return fail("agent params must be an object");
  }
  const { message, sessionKey, timeoutMs, maxAttempts } = params;
  if (!isFilled(message)) {
    return fail("agent requires message");
  }
  if (sessionKey !== undefined && typeof sessionKey !== "string") {
    return fail("agent sessionKey must be a string");
  }
  if (timeoutMs !== undefined && typeof timeoutMs !== "number") {
    return fail("agent timeoutMs must be a number");
  }
  if (maxAttempts !== undefined && typeof maxAttempts !== "number") {
    return fail("agent maxAttempts must be a number");
  }
  return ok({
    message,
    ...(sessionKey !== undefined ? { sessionKey } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(maxAttempts !== undefined ? { maxAttempts } : {}),
  });
}

export function parseAgentWaitParams(params: unknown): ParsedParams<{ runId: string; timeoutMs?: number }> {
  if (!isRecord(params)) {
    return fail("agent.wait params must be an object");
  }
  const { runId, timeoutMs } = params;
  if (!isFilled(runId)) {
    return fail("agent.wait requires runId");
  }
  if (timeoutMs !== undefined && typeof timeoutMs !== "number") {
    return fail("agent.wait timeoutMs must be a number");
  }
  return ok({ runId, ...(timeoutMs !== undefined ? { timeoutMs } : {}) });
}

export function parseAgentAbortParams(params: unknown): ParsedParams<{ runId: string }> {
  if (!isRecord(params)) {
    return fail("agent.abort params must be an object");
  }
  const { runId } = params;
  if (!isFilled(runId)) {
    return fail("agent.abort requires runId");
  }
  return ok({ runId });
}

// ── sessions.* / chat.history ─────────────────────────────────────────────────

const SESSION_QUERY_NOT_OBJECT = "session query params must be an object";

export function parseSessionQueryParams(params: unknown): ParsedParams<{ sessionKey: string }> {
  const keyed = keyedFields(params, SESSION_QUERY_NOT_OBJECT);
  return keyed.ok ? ok({ sessionKey: keyed.value.sessionKey }) : keyed;
}

export function parseChatHistoryParams(
  params: unknown,
): ParsedParams<{ sessionKey: string; limit?: number; includeTools?: boolean }> {
  const session = keyedFields(params, SESSION_QUERY_NOT_OBJECT);
  if (!session.ok) return session;
  const { limit, includeTools } = session.value.fields;
  if (limit !== undefined && typeof limit !== "number") {
    return fail("limit must be a number");
  }
  if (includeTools !== undefined && typeof includeTools !== "boolean") {
    return fail("includeTools must be a boolean");
  }
  return ok({
    sessionKey: session.value.sessionKey,
    ...(limit !== undefined ? { limit } : {}),
    ...(includeTools !== undefined ? { includeTools } : {}),
  });
}

// ── agent.identity.get ────────────────────────────────────────────────────────

export type AgentIdentityGetParams = { readonly agentId?: string; readonly sessionKey?: string };

export function parseAgentIdentityGetParams(params: unknown): ParsedParams<AgentIdentityGetParams> {
  if (params === undefined || params === null) {
    return ok({});
  }
  if (!isRecord(params)) {
    return fail("agent.identity.get params must be an object or omitted");
  }
  const { agentId, sessionKey } = params;
  if (agentId !== undefined && typeof agentId !== "string") {
    return fail("agent.identity.get agentId must be a string");
  }
  if (sessionKey !== undefined && typeof sessionKey !== "string") {
    return fail("agent.identity.get sessionKey must be a string");
  }
  return ok({
    ...(agentId !== undefined ? { agentId } : {}),
    ...(sessionKey !== undefined ? { sessionKey } : {}),
  });
}

// ── send ──────────────────────────────────────────────────────────────────────

export type SendParams = {
  readonly to: string;
  readonly message: string;
  readonly channel?: string;
  readonly sessionKey?: string;
  readonly idempotencyKey: string;
};

export function parseSendParams(params: unknown): ParsedParams<SendParams> {
  if (!isRecord(params)) {
    return fail("send params must be an object");
  }
  const { to, message, idempotencyKey, channel, sessionKey } = params;
  if (!isFilled(to)) {
    return fail("send requires to");
  }
  if (!isFilled(message)) {
    return fail("send requires message");
  }
  if (!isFilled(idempotencyKey)) {
    return fail("send requires idempotencyKey");
  }
  if (channel !== undefined && typeof channel !== "string") {
    return fail("send channel must be a string");
  }
  if (sessionKey !== undefined && typeof sessionKey !== "string") {
    return fail("send sessionKey must be a string");
  }
  return ok({
    to,
    message,
    idempotencyKey,
    ...(channel !== undefined ? { channel } : {}),
    ...(sessionKey !== undefined ? { sessionKey } : {}),
  });
}

// ── chat.* ────────────────────────────────────────────────────────────────────

/**
 * `models` is the model profile ids to try in order; the CLI sends the one the user picked.
 *
 * `pictures` (T-2394) are the pictures the user attached, bytes and all: a path or a reference to a saved picture is
 * never taken from the wire. Present only when there is at least one, and then `message` may be blank.
 */
export type ChatSendParams = {
  readonly sessionKey: string;
  readonly message: string;
  readonly models?: string[];
  readonly timeoutMs?: number;
  readonly pictures?: readonly ToolPicture[];
};

/** Base64 length of the largest picture taken: a longer one is refused without decoding it. */
const MAX_PICTURE_BASE64_CHARS = Math.ceil(MAX_TURN_PICTURE_BYTES / 3) * 4;

/**
 * One picture that breaks a rule refuses the whole request: a client checks with the same rules first, so a bad one is
 * its bug, and a run with fewer pictures than the user attached would hide it. The reasons name the picture and the
 * rule only — they are logged, and what was sent is the user's photo.
 */
function parsePictures(pictures: unknown): ParsedParams<readonly ToolPicture[]> {
  if (pictures === undefined) return ok([]);
  if (!Array.isArray(pictures)) return fail("chat.send pictures must be an array");
  if (pictures.length > MAX_TURN_PICTURES) return fail(`chat.send takes at most ${MAX_TURN_PICTURES} pictures`);
  const taken: ToolPicture[] = [];
  for (const [index, picture] of pictures.entries()) {
    const refuse = (rule: string): ParsedParams<never> => fail(`chat.send picture ${index + 1} ${rule}`);
    if (!isRecord(picture)) return refuse("must be an object");
    const { mimeType, data } = picture;
    if (mimeType !== "image/png" && mimeType !== "image/jpeg") return refuse("mimeType must be image/png or image/jpeg");
    if (typeof data !== "string") return refuse("data must be a base64 string");
    const tooLarge = `must be at most ${MAX_TURN_PICTURE_BYTES} bytes`;
    if (data.length > MAX_PICTURE_BASE64_CHARS) return refuse(tooLarge);
    const bytes = Buffer.from(data, "base64");
    // The decoder skips what it does not know, but a provider gets `data` as it is.
    if (bytes.toString("base64") !== data) return refuse("data must be plain base64");
    if (bytes.byteLength > MAX_TURN_PICTURE_BYTES) return refuse(tooLarge);
    if (pictureTypeOf(bytes) !== mimeType) return refuse("bytes are not of its mimeType");
    taken.push({ mimeType, data });
  }
  return ok(taken);
}

export function parseChatSendParams(params: unknown): ParsedParams<ChatSendParams> {
  if (!isRecord(params)) {
    return fail("chat.send params must be an object");
  }
  const { sessionKey, message, timeoutMs, models, pictures } = params;
  if (!isFilled(sessionKey)) {
    return fail("chat.send requires sessionKey");
  }
  const mayBeBlank = Array.isArray(pictures) && pictures.length > 0;
  if (typeof message !== "string" || (!mayBeBlank && !isFilled(message))) {
    return fail("chat.send requires message");
  }
  if (timeoutMs !== undefined && typeof timeoutMs !== "number") {
    return fail("chat.send timeoutMs must be a number");
  }
  if (models !== undefined && !isStringArray(models)) {
    return fail("chat.send models must be an array of strings");
  }
  const attached = parsePictures(pictures);
  if (!attached.ok) return attached;
  return ok({
    sessionKey,
    message,
    ...(models !== undefined ? { models } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(attached.value.length > 0 ? { pictures: attached.value } : {}),
  });
}

/**
 * `skill.new` asks the Gateway to put the "draft skill <name>" turn into the session. The client sends only the
 * name and `purpose`: the sentence names a tool, and only the Gateway knows the name the session's model calls it by.
 * `purpose` is what the user wrote after the name, trimmed; blank counts as absent. An older client never sends it.
 */
export type SkillNewParams = {
  readonly sessionKey: string;
  readonly name: string;
  readonly purpose?: string;
};

export function parseSkillNewParams(params: unknown): ParsedParams<SkillNewParams> {
  if (!isRecord(params)) {
    return fail("skill.new params must be an object");
  }
  const { sessionKey, name, purpose } = params;
  if (!isFilled(sessionKey)) {
    return fail("skill.new requires sessionKey");
  }
  if (!isFilled(name)) {
    return fail("skill.new requires name");
  }
  if (purpose !== undefined && typeof purpose !== "string") {
    return fail("skill.new purpose must be a string");
  }
  return ok({ sessionKey, name, ...(isFilled(purpose) ? { purpose: purpose.trim() } : {}) });
}

export function parseChatAbortParams(params: unknown): ParsedParams<{ sessionKey: string; reason?: string }> {
  if (!isRecord(params)) {
    return fail("chat.abort params must be an object");
  }
  const { sessionKey, reason } = params;
  if (!isFilled(sessionKey)) {
    return fail("chat.abort requires sessionKey");
  }
  if (reason !== undefined && typeof reason !== "string") {
    return fail("chat.abort reason must be a string");
  }
  return ok({ sessionKey, ...(reason !== undefined ? { reason } : {}) });
}

export type ChatInjectParams = {
  readonly sessionKey: string;
  readonly role: "user" | "assistant";
  readonly content: string;
};

export function parseChatInjectParams(params: unknown): ParsedParams<ChatInjectParams> {
  if (!isRecord(params)) {
    return fail("chat.inject params must be an object");
  }
  const { sessionKey, role, content } = params;
  if (!isFilled(sessionKey)) {
    return fail("chat.inject requires sessionKey");
  }
  if (role !== "user" && role !== "assistant") {
    return fail("chat.inject role must be 'user' or 'assistant'");
  }
  if (!isFilled(content)) {
    return fail("chat.inject requires content");
  }
  return ok({ sessionKey, role, content });
}

// ── models.list ───────────────────────────────────────────────────────────────

/**
 * `models.list` params. `refreshLocal: true` asks the Gateway to list the models again before answering — the CLI
 * sends it only when the user opens the model picker, not on connect. The name is older than the meaning: it covers
 * the remote providers too, and keeps its name so that a CLI already installed gets that. Unknown keys are ignored,
 * so an extra param does not make the Gateway refuse the request.
 */
export function parseModelsListParams(params: unknown): ParsedParams<{ refreshLocal: boolean }> {
  if (params === undefined || params === null) return ok({ refreshLocal: false });
  if (!isRecord(params)) return fail("models.list params must be an object or omitted");
  const refreshLocal = params["refreshLocal"];
  if (refreshLocal !== undefined && typeof refreshLocal !== "boolean") {
    return fail("models.list refreshLocal must be a boolean");
  }
  return ok({ refreshLocal: refreshLocal === true });
}

// ── model.set ─────────────────────────────────────────────────────────────────

/** Any non-object (missing params included) is read as having no `profileId`. */
export function parseModelSetParams(params: unknown): ParsedParams<{ profileId: string }> {
  const profileId = params !== null && typeof params === "object" ? Reflect.get(params, "profileId") : undefined;
  if (typeof profileId !== "string" || !profileId) {
    return fail("profileId must be a non-empty string");
  }
  return ok({ profileId });
}

// ── Gateway RPC C — Session Management ────────────────────────────────────────

/**
 * `sessions.list`. `filter` is present only when the request names `projectId`; without it every
 * session is listed.
 */
export function parseSessionsListParams(
  params: unknown,
): ParsedParams<{ filter: { projectId: string | undefined } | undefined }> {
  if (params === undefined || params === null) return ok({ filter: undefined });
  if (!isRecord(params)) {
    return fail("sessions.list params must be an object or omitted");
  }
  const projectId = params["projectId"];
  if (projectId !== undefined && typeof projectId !== "string") {
    return fail("sessions.list projectId must be a string");
  }
  return ok({ filter: "projectId" in params ? { projectId } : undefined });
}

export function parseSessionsPreviewParams(params: unknown): ParsedParams<{ sessionKey: string; limit?: number }> {
  if (!isRecord(params)) {
    return fail("sessions.preview params must be an object");
  }
  const { sessionKey, limit } = params;
  if (!isFilled(sessionKey)) {
    return fail("sessions.preview requires sessionKey");
  }
  if (limit !== undefined && typeof limit !== "number") {
    return fail("sessions.preview limit must be a number");
  }
  return ok({ sessionKey, ...(limit !== undefined ? { limit } : {}) });
}

export function parseSessionKeyParams(params: unknown): ParsedParams<{ sessionKey: string }> {
  const keyed = keyedFields(params, "params must be an object");
  return keyed.ok ? ok({ sessionKey: keyed.value.sessionKey }) : keyed;
}

/** `sessions.resume`: the session key plus the closed conversation to go back to. */
export function parseSessionsResumeParams(params: unknown): ParsedParams<{ sessionKey: string; sessionId: string }> {
  const key = keyedFields(params, "params must be an object");
  if (!key.ok) return key;
  const { sessionId } = key.value.fields;
  if (!isFilled(sessionId)) {
    return fail("sessions.resume requires sessionId");
  }
  return ok({ sessionKey: key.value.sessionKey, sessionId });
}

// ── Gateway RPC C — Agent Profiles ────────────────────────────────────────────

/**
 * `agents.create`·`agents.update`: the id plus the profile body (`identity`).
 *
 * The TypeBox schema (`contracts/agents/profile.ts`) is the single source of truth for the body's shape,
 * so fields are not re-listed here, since two copies would let only one get fixed.
 */
function parseAgentProfileWrite(params: unknown): ParsedParams<{ agentId: string; input: AgentProfileInput }> {
  const id = agentIdFields(params);
  if (!id.ok) return id;
  const { agentId: _agentId, ...input } = id.value.fields;
  if (!Value.Check(AgentProfileInputSchema, input)) {
    return fail("invalid agent profile fields");
  }
  return ok({ agentId: id.value.agentId, input });
}

function agentIdFields(params: unknown): ParsedParams<{ agentId: string; fields: Record<string, unknown> }> {
  if (!isRecord(params)) return fail("params must be an object");
  const { agentId } = params;
  if (!isFilled(agentId)) return fail("agentId is required");
  return ok({ agentId, fields: params });
}

export function parseAgentsListParams(params: unknown): ParsedParams<undefined> {
  if (params !== undefined && params !== null && !isRecord(params)) {
    return fail("agents.list params must be an object or omitted");
  }
  return ok(undefined);
}

export const parseAgentsCreateParams = parseAgentProfileWrite;
export const parseAgentsUpdateParams = parseAgentProfileWrite;

export function parseAgentsDeleteParams(params: unknown): ParsedParams<{ agentId: string }> {
  const id = agentIdFields(params);
  return id.ok ? ok({ agentId: id.value.agentId }) : id;
}

// ── sessions.patch ────────────────────────────────────────────────────────────

/**
 * Accepts only editable metadata. Sending derived fields (`usage`, `lastRunId`, etc.) in the body
 * is rejected by `additionalProperties: false`. Overwriting system-owned values from the client would
 * silently make the statistics wrong.
 */
export function parseSessionsPatchParams(
  params: unknown,
): ParsedParams<{ sessionKey: string; patch: Static<typeof SessionMetaPatchSchema> }> {
  const key = keyedFields(params, "params must be an object");
  if (!key.ok) return key;
  const { sessionKey: _sessionKey, ...patch } = key.value.fields;
  if (!Value.Check(SessionMetaPatchSchema, patch)) {
    return fail("sessions.patch accepts only label and tags");
  }
  if (Object.keys(patch).length === 0) {
    return fail("sessions.patch requires at least one of label, tags");
  }
  return ok({ sessionKey: key.value.sessionKey, patch });
}

// ── session.init ──────────────────────────────────────────────────────────────

export type SessionInitParams = {
  /** When omitted, the gateway resolves sessionKey from the channel binding (lastProject) (D7). */
  sessionKey?: string;
  cwd: string;
  /**
   * This CLI can show `missed` responses. Only then does the server drain the project inbox and send them;
   * without it (an old CLI), the inbox is left alone so notifications do not vanish unseen.
   */
  wantsMissed?: boolean;
  /**
   * This window is new and can draw the session's recent turns (T-234). Only then does the answer carry
   * `recent` and `activeRunId`; a reconnect or `/project` switch leaves it out and gets neither.
   */
  wantsRecent?: boolean;
  /**
   * The key this `sponge chat` window sends for itself (`cli:w-…`, T-422). The connection keeps it, so a
   * `project.*` request carrying the same key is answered for this window's project. An old CLI omits it.
   */
  channelKey?: string;
};

export function parseSessionInitParams(params: unknown): ParsedParams<SessionInitParams> {
  if (!isRecord(params)) {
    return fail("session.init params must be an object");
  }
  const { sessionKey, cwd, wantsMissed, wantsRecent, channelKey } = params;
  if (sessionKey !== undefined && (typeof sessionKey !== "string" || !sessionKey)) {
    return fail("sessionKey must be a non-empty string when provided");
  }
  if (typeof cwd !== "string" || !cwd) {
    return fail("cwd is required");
  }
  if (wantsMissed !== undefined && typeof wantsMissed !== "boolean") {
    return fail("wantsMissed must be a boolean when provided");
  }
  if (wantsRecent !== undefined && typeof wantsRecent !== "boolean") {
    return fail("wantsRecent must be a boolean when provided");
  }
  if (channelKey !== undefined && (typeof channelKey !== "string" || !isCliWindowKey(channelKey))) {
    return fail(`channelKey must be a CLI window key (${CLI_WINDOW_KEY_PREFIX}…) when provided`);
  }
  return ok({
    cwd,
    ...(sessionKey !== undefined ? { sessionKey } : {}),
    ...(wantsMissed !== undefined ? { wantsMissed } : {}),
    ...(wantsRecent !== undefined ? { wantsRecent } : {}),
    ...(channelKey !== undefined ? { channelKey } : {}),
  });
}

// ── Gateway RPC C — Config ────────────────────────────────────────────────────

/** The whole object is the patch; `patchSpongeConfig` merges it per RFC 7396 (no key allowlist yet). */
export function parseConfigPatchParams(params: unknown): ParsedParams<{ patch: Record<string, unknown> }> {
  if (!isRecord(params)) {
    return fail("config.patch params must be an object");
  }
  return ok({ patch: params });
}

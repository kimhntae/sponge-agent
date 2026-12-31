/**
 * contracts/gateway/command-responses.ts
 *
 * Readers for the RPC responses the CLI reads: the slash command screens (`/usage`, `/context`, `/skills`, `/project`,
 * `/resume`) and the answers the CLI client acts on (model list and switch, session init failure, compaction, reset,
 * `chat.send`, `sessions.resume`, and the `error` record of any answer). A response is
 * external input, but one wrong field must not blank a whole screen: each reader checks per field or per entry,
 * a wrong number reads as 0, a wrong entry is left out and a wrong list reads as empty — the same leniency the
 * screens had when they read the fields unchecked, now without passing a wrong shape inward.
 */
import type { BuiltinSkillItem, MissingNames } from "../skills/builtin-admin.js";
import type { UnmetSkill, UnusedBuiltinState } from "../skills/draft-admin.js";
import { Type, type Static, type TSchema } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { isRecord } from "../parse.js";
import { ModelProfileEntrySchema, type ModelProfileEntry } from "../models/model-cache-file.js";
import { readNewerLines, readTranscriptLines, type TranscriptLine } from "./transcript-line.js";

export { readTranscriptLines };

/** A non-object answer reads like an empty one. */
const recordOf = (payload: unknown): Readonly<Record<string, unknown>> => (isRecord(payload) ? payload : {});

/**
 * The message of an `error` the response carries, or `undefined` when there is none (a falsy `error` is none).
 * An error without a string message reads as `fallback` — each caller keeps the wording it showed before.
 */
export function readRpcErrorMessage(payload: unknown, fallback = "unknown"): string | undefined {
  const error = isRecord(payload) ? payload["error"] : undefined;
  if (!error) return undefined;
  return isRecord(error) && typeof error["message"] === "string" ? error["message"] : fallback;
}

/**
 * The `code` and `message` of an answer's `error`, as text for the log, or `undefined` when the answer has no
 * `error` key. The key's presence decides, not its value: an `error: undefined` answer is still an RPC error.
 * Each field goes through `String()`, so a missing one logs as `"undefined"` — the reading the log always had.
 */
export function readRpcErrorLog(payload: unknown): { readonly code: string; readonly message: string } | undefined {
  if (!isRecord(payload) || !("error" in payload)) return undefined;
  const error = recordOf(payload["error"]);
  return { code: String(error["code"]), message: String(error["message"]) };
}

const numberOrZero = (value: unknown): number => (typeof value === "number" ? value : 0);

/** The string entries of the list under `key`; a missing or non-list value reads as empty. */
export function readStringList(payload: Readonly<Record<string, unknown>>, key: string): string[] {
  const list = payload[key];
  return Array.isArray(list) ? list.filter((entry): entry is string => typeof entry === "string") : [];
}

/** Keeps the entries of the list under `key` that match `schema`; a missing or non-list value reads as empty. */
function entriesOf<S extends TSchema>(
  payload: Readonly<Record<string, unknown>>,
  key: string,
  schema: S,
): Static<S>[] {
  const list = payload[key];
  return Array.isArray(list) ? list.filter((entry): entry is Static<S> => Value.Check(schema, entry)) : [];
}

// ── context.inspect ────────────────────────────────────────────────────────

const ContextSectionSchema = Type.Object({
  label: Type.String(),
  tokens: Type.Number(),
  percentOfTotal: Type.Number(),
  group: Type.String(),
});
export type ContextSection = Static<typeof ContextSectionSchema>;

export type ContextInspectResponse = {
  readonly sections: ContextSection[];
  readonly totalTokens: number;
  readonly windowTokens: number;
  readonly percentOfWindow: number;
  readonly toolCount: number;
  readonly messageCount: number;
};

/** `context.inspect` measurements: a non-number reads as 0 and a malformed section is left out. */
export function parseContextInspectResponse(payload: Readonly<Record<string, unknown>>): ContextInspectResponse {
  return {
    sections: entriesOf(payload, "sections", ContextSectionSchema),
    totalTokens: numberOrZero(payload["totalTokens"]),
    windowTokens: numberOrZero(payload["windowTokens"]),
    percentOfWindow: numberOrZero(payload["percentOfWindow"]),
    toolCount: numberOrZero(payload["toolCount"]),
    messageCount: numberOrZero(payload["messageCount"]),
  };
}

// ── usage.get ──────────────────────────────────────────────────────────────

export const UsageRowSchema = Type.Object({
  model: Type.String(),
  totalInputTokens: Type.Number(),
  totalOutputTokens: Type.Number(),
  totalCacheReadTokens: Type.Number(),
  totalCacheWriteTokens: Type.Number(),
});
/** Token usage of one model. */
export type UsageRow = Static<typeof UsageRowSchema>;

const UsageAggregateSchema = Type.Composite([UsageRowSchema, Type.Object({ sessionKey: Type.String() })]);
export type UsageAggregate = Static<typeof UsageAggregateSchema>;

/** `usage.get` aggregates: a malformed entry is left out. */
export function parseUsageAggregates(payload: Readonly<Record<string, unknown>>): UsageAggregate[] {
  return entriesOf(payload, "aggregates", UsageAggregateSchema);
}

// ── context.list ───────────────────────────────────────────────────────────

const ContextEntrySchema = Type.Object({ key: Type.String(), value: Type.String() });
export type ContextEntry = Static<typeof ContextEntrySchema>;

/** `context.list` entries: a malformed entry is left out. */
export function parseContextEntries(payload: Readonly<Record<string, unknown>>): ContextEntry[] {
  return entriesOf(payload, "entries", ContextEntrySchema);
}

// ── CLI client answers ─────────────────────────────────────────────────────
// These take the answer as the client receives it (`unknown`): a non-object answer reads like an empty one.
// Their result types are written in the signatures, not as exported aliases: a type alias in this folder enters
// the wire fingerprint (test/tooling/gateway-wire-fingerprint.test.ts), and these shapes are what the CLI reads,
// not what travels on the wire.

/** `models.list` profiles: a malformed entry is left out, a missing list reads as empty. */
export function parseModelsListResponse(payload: unknown): ModelProfileEntry[] {
  return entriesOf(recordOf(payload), "models", ModelProfileEntrySchema);
}

/** `model.set` result, or `undefined` unless both the profile id and the model are non-empty strings. */
export function parseModelSetResponse(
  payload: unknown,
): { readonly profileId: string; readonly model: string } | undefined {
  const { profileId, model } = recordOf(payload);
  if (typeof profileId !== "string" || profileId === "" || typeof model !== "string" || model === "") return undefined;
  return { profileId, model };
}

/**
 * The `on` of a `bypass.get` or `bypass.set` answer, or `undefined` unless it is a boolean. The CLI's status line
 * follows only a value read here; an unreadable answer leaves it as it was (T-1213).
 */
export function parseBypassStateResponse(payload: unknown): boolean | undefined {
  const { on } = recordOf(payload);
  return typeof on === "boolean" ? on : undefined;
}

/**
 * The `ok` flag and `reason` of an answer, each kept only when it has the right type. A missing `ok` stays
 * missing rather than reading as `false`: a `session.init` success may carry no `ok`, and only an explicit
 * `false` is a refusal.
 */
export function readOkReason(payload: unknown): { readonly ok?: boolean; readonly reason?: string } {
  const { ok, reason } = recordOf(payload);
  return {
    ...(typeof ok === "boolean" ? { ok } : {}),
    ...(typeof reason === "string" ? { reason } : {}),
  };
}

/**
 * `session.compact` outcome. `ok` means the request was handled, not that anything was compacted, so only
 * `ok` and `compacted` both `true` is a compaction; `ok` alone is a skip, anything else a failure. A summary
 * that is not a string reads as empty — the compaction itself still happened. `notice` (the request waited
 * behind a run of the conversation) is kept on any of the three only when it is a string.
 */
export function parseSessionCompactResponse(
  payload: unknown,
):
  | { readonly kind: "compacted"; readonly summary: string; readonly notice?: string }
  | { readonly kind: "skipped"; readonly reason?: string; readonly notice?: string }
  | { readonly kind: "failed"; readonly reason?: string; readonly notice?: string } {
  const record = recordOf(payload);
  const reasonField = typeof record["reason"] === "string" ? { reason: record["reason"] } : {};
  const noticeField = typeof record["notice"] === "string" ? { notice: record["notice"] } : {};
  if (record["ok"] !== true) return { kind: "failed", ...reasonField, ...noticeField };
  if (record["compacted"] === true) {
    return {
      kind: "compacted",
      summary: typeof record["summary"] === "string" ? record["summary"] : "",
      ...noticeField,
    };
  }
  return { kind: "skipped", ...reasonField, ...noticeField };
}

/**
 * `chat.send` answer, read after the caller has ruled out an RPC error. `runId` is kept only as a string: it
 * marks the run as this window's own. `blocked` is set only for the refusals the client acts on — a deleted
 * project or a turned-off skill with a string `text` to show, and a default-model mismatch, whose ids read as `""` when not strings and
 * whose profile list keeps only well-formed entries. Anything else (a normal acceptance) has no `blocked`.
 */
export function parseChatSendResponse(payload: unknown): {
  readonly runId?: string;
  /** How many of the request's pictures the run got; absent from a Gateway that does not take pictures (T-2395). */
  readonly pictures?: number;
  readonly blocked?:
    | { readonly kind: "project-deleted" | "skill-turned-off"; readonly text: string }
    | { readonly kind: "pictures-owner-only"; readonly text?: string }
    | {
        readonly kind: "default-model-mismatch";
        readonly savedProfileId: string;
        readonly fallbackProfileId: string;
        readonly profiles: ModelProfileEntry[];
      };
} {
  const record = recordOf(payload);
  const runId = typeof record["runId"] === "string" ? { runId: record["runId"] } : {};
  const count = record["pictures"];
  const pictures = typeof count === "number" && Number.isInteger(count) && count >= 0 ? { pictures: count } : {};
  if (record["ok"] !== false) return { ...runId, ...pictures };
  const { text, reason } = record;
  if (reason === "pictures-owner-only") {
    return { ...runId, blocked: { kind: reason, ...(typeof text === "string" && text !== "" ? { text } : {}) } };
  }
  if ((reason === "project-deleted" || reason === "skill-turned-off") && typeof text === "string") {
    return { ...runId, blocked: { kind: reason, text } };
  }
  if (record["reason"] === "default-model-mismatch") {
    const { savedProfileId, fallbackProfileId } = record;
    return {
      ...runId,
      blocked: {
        kind: "default-model-mismatch",
        savedProfileId: typeof savedProfileId === "string" ? savedProfileId : "",
        fallbackProfileId: typeof fallbackProfileId === "string" ? fallbackProfileId : "",
        profiles: entriesOf(record, "profiles", ModelProfileEntrySchema),
      },
    };
  }
  return runId;
}

/**
 * `sessions.resume` answer, read after the caller has ruled out an RPC error. Only `ok: true` is a switch; any
 * other answer is a refusal whose `reason` is the gateway's string, or `invalid_response` when it has none.
 * `newerLines` is the count of the conversation's lines a newer build wrote (T-1752) — 0 when absent or malformed.
 */
export function parseSessionsResumeResponse(
  payload: unknown,
):
  | { readonly ok: true; readonly messages: TranscriptLine[]; readonly dropped: number; readonly newerLines: number }
  | { readonly ok: false; readonly reason: string } {
  const record = recordOf(payload);
  if (record["ok"] === true) {
    return { ok: true, ...readTranscriptLines(record["messages"]), newerLines: readNewerLines(record["newerLines"]) };
  }
  return { ok: false, reason: typeof record["reason"] === "string" ? record["reason"] : "invalid_response" };
}

/** `sessions.history` rows: an item without a non-empty `sessionId` and a string `closedAt` is left out. */
export function parseSessionHistoryResponse(payload: unknown): {
  readonly sessionId: string;
  readonly closedAt: string;
  readonly preview: string;
  readonly channel?: string;
  readonly current?: true;
}[] {
  const raw = recordOf(payload)["sessions"];
  if (!Array.isArray(raw)) return [];
  const entries: {
    sessionId: string;
    closedAt: string;
    preview: string;
    channel?: string;
    current?: true;
  }[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const { sessionId, closedAt, preview, channel, current } = item;
    if (typeof sessionId !== "string" || sessionId === "" || typeof closedAt !== "string") continue;
    entries.push({
      sessionId,
      closedAt,
      preview: typeof preview === "string" ? preview : "",
      ...(typeof channel === "string" ? { channel } : {}),
      ...(current === true ? { current: true as const } : {}),
    });
  }
  return entries;
}

const UnusedBuiltinStateSchema = Type.Object({
  enabled: Type.Boolean(),
  missingBins: Type.Array(Type.String()),
  missingEnvs: Type.Array(Type.String()),
});

/**
 * `skill.show` answer. `tier` is kept only as a string (the screen reads an unknown tier as a draft); `content`
 * reads as text — missing or null is empty, any other value is its string form, as the screens showed it.
 * `unused` (why the skill is not in use) is left out when its shape is wrong.
 */
export function parseSkillShowResponse(payload: unknown): {
  readonly tier?: string;
  readonly content: string;
  readonly unused?: UnusedBuiltinState;
} {
  const { tier, content, unused } = recordOf(payload);
  return {
    ...(typeof tier === "string" ? { tier } : {}),
    content: String(content ?? ""),
    ...(Value.Check(UnusedBuiltinStateSchema, unused) ? { unused } : {}),
  };
}

/**
 * `skill.approve` answer. `userPromoted` is read for truth, as the screen always did. `userPromotionError` is
 * absent when missing or null and otherwise its string form, so the screen's fallback wording applies only then.
 */
export function parseSkillApproveResponse(payload: unknown): {
  readonly userPromoted: boolean;
  readonly userPromotionError?: string;
} {
  const { userPromoted, userPromotionError } = recordOf(payload);
  return {
    userPromoted: Boolean(userPromoted),
    ...(userPromotionError !== undefined && userPromotionError !== null
      ? { userPromotionError: String(userPromotionError) }
      : {}),
  };
}

const stringsOf = (value: unknown): string[] =>
  Array.isArray(value) ? (value as unknown[]).filter((item): item is string => typeof item === "string") : [];

const MissingNamesSchema = Type.Object({
  missingBins: Type.Array(Type.String()),
  missingEnvs: Type.Array(Type.String()),
});

/** What the skill replacing a bundled one lacks; nothing when the field is missing (an older Gateway), misshapen or empty. */
function readShadowUnmet(raw: unknown): { readonly shadowUnmet?: MissingNames } {
  if (!Value.Check(MissingNamesSchema, raw) || raw.missingBins.length + raw.missingEnvs.length === 0) return {};
  return { shadowUnmet: { missingBins: raw.missingBins, missingEnvs: raw.missingEnvs } };
}

/** One bundled skill's state as `skill.list` and `skill.setEnabled` send it; `undefined` without a name and a state. */
function readBuiltinSkill(raw: unknown): BuiltinSkillItem | undefined {
  const { name, description, enabled, missingBins, missingEnvs, shadowedBy, shadowUnmet } = recordOf(raw);
  if (typeof name !== "string" || name === "" || typeof enabled !== "boolean") return undefined;
  return {
    name,
    ...(typeof description === "string" ? { description } : {}),
    enabled,
    missingBins: stringsOf(missingBins),
    missingEnvs: stringsOf(missingEnvs),
    ...(shadowedBy === "project" || shadowedBy === "user" ? { shadowedBy, ...readShadowUnmet(shadowUnmet) } : {}),
  };
}

/** The `builtin` list of a `skill.list` answer. Empty when a Gateway older than the field answers. */
export function parseBuiltinSkills(payload: unknown): BuiltinSkillItem[] {
  const { builtin } = recordOf(payload);
  if (!Array.isArray(builtin)) return [];
  return (builtin as unknown[]).map(readBuiltinSkill).filter((item): item is BuiltinSkillItem => item !== undefined);
}

const UnmetSkillSchema = Type.Object({
  name: Type.String({ minLength: 1 }),
  source: Type.Union([Type.Literal("project"), Type.Literal("user")]),
  missingBins: Type.Array(Type.String()),
  missingEnvs: Type.Array(Type.String()),
});

/**
 * The `unmet` list of a `skill.list` answer. Empty when a Gateway older than the field answers; an item of another
 * shape is left out.
 */
export function parseUnmetSkills(payload: unknown): UnmetSkill[] {
  const { unmet } = recordOf(payload);
  if (!Array.isArray(unmet)) return [];
  return (unmet as unknown[]).filter((item): item is UnmetSkill => Value.Check(UnmetSkillSchema, item));
}

/** `skill.setEnabled` answer: the switched skill, or `undefined` when the answer carries no readable state. */
export function parseSkillSetEnabledResponse(payload: unknown): (BuiltinSkillItem & { readonly changed: boolean }) | undefined {
  const item = readBuiltinSkill(payload);
  return item && { ...item, changed: recordOf(payload)["changed"] !== false };
}

/** `skill.restore` answer: the restored skill's name when it is a string. */
export function parseSkillRestoreResponse(payload: unknown): { readonly skillName?: string } {
  const { skillName } = recordOf(payload);
  return typeof skillName === "string" ? { skillName } : {};
}

/**
 * `project.use` / `project.new` answer. `sessionKey` (the conversation to move into) and `kickoff` (a new
 * project's first-run message) are kept only as non-empty strings; `text` (the gateway's sentence) reads as empty
 * when it is not a string.
 */
export function parseProjectSwitchResponse(payload: unknown): {
  readonly sessionKey?: string;
  readonly kickoff?: string;
  readonly text: string;
} {
  const { sessionKey, kickoff, text } = recordOf(payload);
  return {
    ...(typeof sessionKey === "string" && sessionKey !== "" ? { sessionKey } : {}),
    ...(typeof kickoff === "string" && kickoff !== "" ? { kickoff } : {}),
    text: typeof text === "string" ? text : "",
  };
}

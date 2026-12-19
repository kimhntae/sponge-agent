/**
 * contracts/gateway/transcript-line.ts
 *
 * One conversation line as the gateway sends it to a client: the recent turns of `session.init`, the
 * `sessions.resume` answer and the `sessionSwitched` event (T-240).
 *
 * Declared here, apart from the stored line (`contracts/sessions/transcript-entry.ts`), on purpose. The stored line
 * changes for the jsonl's sake — what older and newer builds wrote — and the wire line changes for the protocol's
 * sake. Keeping them apart keeps the storage contract out of the wire fingerprint
 * (`test/tooling/gateway-wire-fingerprint.test.ts`), and a field added to the stored line reaches clients only when
 * it is added here too: the gateway copies the fields below one by one (`adapters/gateway/transcript-lines.ts`).
 *
 * Each field means what the stored line's field of the same name means — see that file's head comment.
 * `cutOff` is a plain string for the same reason as there: a value a later build adds must not drop the line.
 * Extra properties are allowed: a newer gateway may send fields this client does not know.
 */
import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

const UserLineSchema = Type.Object({
  role: Type.Literal("user"),
  text: Type.String(),
  runId: Type.String(),
  at: Type.Optional(Type.String()),
  channel: Type.Optional(Type.String()),
});

const AssistantLineSchema = Type.Object({
  role: Type.Literal("assistant"),
  text: Type.String(),
  runId: Type.String(),
  model: Type.Optional(Type.String()),
  attempt: Type.Optional(Type.Integer({ minimum: 1 })),
  at: Type.Optional(Type.String()),
  channel: Type.Optional(Type.String()),
  cutOff: Type.Optional(Type.String()),
});

const ToolLineSchema = Type.Object({
  role: Type.Literal("tool"),
  toolName: Type.String(),
  input: Type.Optional(Type.Unknown()),
  result: Type.Optional(Type.Unknown()),
  runId: Type.String(),
  callNo: Type.Optional(Type.Integer({ minimum: 1 })),
  model: Type.Optional(Type.String()),
  attempt: Type.Optional(Type.Integer({ minimum: 1 })),
  at: Type.Optional(Type.String()),
  cutOff: Type.Optional(Type.String()),
});

export const TranscriptLineSchema = Type.Union([UserLineSchema, AssistantLineSchema, ToolLineSchema]);
export type TranscriptLine = Static<typeof TranscriptLineSchema>;

/**
 * Transcript lines carried by an answer or event. A line without the transcript shape is dropped — the screen
 * loses one line, not the whole list — and counted so the caller can log it. A value that is not a list reads as
 * empty.
 */
export function readTranscriptLines(raw: unknown): {
  readonly messages: TranscriptLine[];
  readonly dropped: number;
} {
  const lines = Array.isArray(raw) ? raw : [];
  const messages: TranscriptLine[] = [];
  for (const line of lines) {
    if (Value.Check(TranscriptLineSchema, line)) messages.push(line);
  }
  return { messages, dropped: lines.length - messages.length };
}

/**
 * The count of lines a newer build wrote that the conversation's record left out (T-1752), sent beside the lines
 * above. A missing or malformed value (negative, fractional, not a number) reads as 0: an older gateway does not
 * send it, and a bad value must not drop the lines it travels with.
 */
export function readNewerLines(raw: unknown): number {
  return typeof raw === "number" && Number.isInteger(raw) && raw > 0 ? raw : 0;
}

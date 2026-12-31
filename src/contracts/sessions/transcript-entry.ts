/**
 * One conversation record line — the shape kept in memory and appended to `sessions/<sessionId>.jsonl`.
 *
 * The jsonl is read back into memory when a session is first touched after a Gateway restart, so its
 * lines are external input: they pass through `parseTranscriptEntry` before becoming typed entries.
 * The type `TranscriptEntryShape` (`contracts/runtime.ts`) is derived from this schema, so the shape the
 * runtime writes and the shape the loader accepts cannot drift apart.
 *
 * `channel` names the channel of the run that wrote a user or assistant line (`cli`, `telegram`), so a seat
 * that takes the conversation up elsewhere can say where it came from. Lines written before 2026-11-08
 * have none.
 *
 * `cutOff` on an assistant line says the run's answer was not a whole one — the attempt's `AttemptCutOff` value
 * (`contracts/execution.ts`), written only when there was one. History assembly reads it: a run cut off by a
 * `refusal` keeps its user line out of the next request's history (T-1198). It is a plain string, not the
 * literal union, so a line carrying a value a later build adds still loads here. Lines without it are whole
 * answers, including every line written before 2026-11-11.
 *
 * `cutOff` on a tool line says the tool never reported a result because its attempt ended first — the `ToolCutOff`
 * value (`contracts/execution.ts`: aborted, timed out, failed). Its `result` stays empty: the tool may have run in
 * part, and no output is made up for it. The model's history and the CLI's restored screen show such a line as cut
 * off, not as an empty result (T-1275). Same name and same plain-string shape as the assistant line's, for the same
 * reason. Lines without it carry the result their tool reported, including every line written before 2026-11-13.
 *
 * `attempt` on a tool or assistant line is the number of the run's attempt that wrote it (T-1350). A failover leaves
 * the earlier attempt's tools in the record — they ran and may have had side effects — and a tool line whose number
 * is below the highest number among its run's lines came from an attempt that did not answer; the CLI's restored
 * screen marks it so. The number, not a "failed" flag, is written because a tool line is written the moment its tool
 * ends, before anyone knows whether its attempt will fail, and the jsonl is append-only. The assistant line carries
 * it too so a run whose last attempt ran no tool still shows which attempt answered. Lines written before 2026-11-15
 * have none and are drawn as before.
 *
 * `pictures` on a user line are the references of the pictures the user attached (T-2229, `turn-picture.ts`) — never the
 * bytes. The line's text already says how many there were, so a reader that does not know the field loses nothing.
 * Lines without it carried none, including every line written before 2026-12-24.
 *
 * `files` on a user line are the ids of the files the user sent with it (T-2409, `received-file.ts`) — never a name, which
 * may be someone else's words. Lines without it brought none, or were written before 2026-12-28 and say so only in the
 * text's mark.
 *
 * `typed` on a user line says the channel knew its sender wrote the text themselves rather than forwarding it (T-2289).
 * It decides a permission: `core/security/web-address-origins.ts` takes the addresses in such a line as given by the
 * user. Written only when true, so a line without it means "not known", never "forwarded": a forwarded message, a
 * turn sponge wrote itself, a run that named no channel, and every line written before 2026-12-25 have none. Nor has a
 * line from the CLI, where nothing can be forwarded; its `channel` says so already.
 *
 * Extra properties are allowed on purpose: lines written by older or newer builds may carry fields
 * this build does not know, and rejecting them would drop an otherwise readable conversation.
 */
import { Type } from "@sinclair/typebox";
import { parserFor } from "../parse.js";
import { ReceivedFileMarkSchema } from "./received-file.js";
import { TurnPictureRefSchema } from "./turn-picture.js";

const UserEntrySchema = Type.Object({
  role: Type.Literal("user"),
  text: Type.String(),
  runId: Type.String(),
  at: Type.Optional(Type.String()),
  channel: Type.Optional(Type.String()),
  pictures: Type.Optional(Type.Array(TurnPictureRefSchema)),
  files: Type.Optional(Type.Array(ReceivedFileMarkSchema)),
  typed: Type.Optional(Type.Boolean()),
});

const AssistantEntrySchema = Type.Object({
  role: Type.Literal("assistant"),
  text: Type.String(),
  runId: Type.String(),
  model: Type.Optional(Type.String()),
  attempt: Type.Optional(Type.Integer({ minimum: 1 })),
  at: Type.Optional(Type.String()),
  channel: Type.Optional(Type.String()),
  cutOff: Type.Optional(Type.String()),
});

const ToolEntrySchema = Type.Object({
  role: Type.Literal("tool"),
  toolName: Type.String(),
  input: Type.Optional(Type.Unknown()),
  result: Type.Optional(Type.Unknown()),
  runId: Type.String(),
  /**
   * The line's place among its run's tool calls, written once when the line is recorded (T-1225) — the number a
   * cut line's reference carries (`core/sessions/tool-output-ref.ts`). Lines written before it have none.
   */
  callNo: Type.Optional(Type.Integer({ minimum: 1 })),
  model: Type.Optional(Type.String()),
  attempt: Type.Optional(Type.Integer({ minimum: 1 })),
  at: Type.Optional(Type.String()),
  cutOff: Type.Optional(Type.String()),
});

/**
 * The line version (`v`, `contracts/persisted-format.ts` "Line files", T-1737). Not written: a line without `v` is
 * version 1. A build that changes the line format writes a higher `v`, and this build skips such a line — it drops
 * out of the model's history and the conversation goes on. If this build then compacts the conversation, its seed
 * lands after those lines and the newer build, which reads from the last seed, does not get them back either
 * (T-1765) — the change that raises this version decides whether to bring such lines back.
 */
export const TRANSCRIPT_LINE_VERSION = 1;

export const TranscriptEntrySchema = Type.Union([UserEntrySchema, AssistantEntrySchema, ToolEntrySchema]);

export const parseTranscriptEntry = parserFor(TranscriptEntrySchema);

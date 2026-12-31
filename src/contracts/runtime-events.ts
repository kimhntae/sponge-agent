/**
 * contracts/runtime-events.ts
 *
 * The **single source of truth** for `agent` runtime events: one map pins each stream name to its
 * payload shape, and a parser validates frames that cross the process boundary (WS).
 *
 * Why it is needed: the old `RuntimeEvent` had `stream: string` and `data: unknown`, so it imposed
 * no obligations on emitters or consumers. A typo in a stream name went uncaught by the compiler, and
 * consumers could only extract fields with `as`. There was no way to uphold the principle that external
 * input is validated only in contracts and only typed objects flow inward.
 *
 * Why `RuntimeEvent` can be a closed union: this value is created **by our runtime, inside our
 * process**. An old consumer and a new emitter cannot coexist in one process, so there is no
 * forward-compatibility problem. The only place that needs it is the WS boundary, where
 * frames start as `unknown` anyway, so filtering out unknown streams with `isKnownStream` is
 * sufficient.
 */
import { Type, type TSchema } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

// ---------------------------------------------------------------------------
// payload types
// ---------------------------------------------------------------------------

/**
 * The `lifecycle` stream carries three phases under one name — `phase` is the internal discriminant.
 *
 * Why not split it into three streams: the name goes out on the WS protocol, so splitting it
 * would change the protocol. There is no reason to break compatibility for a stream with no consumers.
 */
export type LifecyclePayload =
  | { phase: "accepted"; sessionId: string }
  | { phase: "attempt.start"; attempt: number; model: string }
  | { phase: "attempt.error"; attempt: number; model: string; message: string };

/**
 * `input` is the user message the run answers, so every window on the session can draw the line the
 * run started from (T-233). Optional: absent when the run has no user message, and the window that sent the
 * message already shows its own copy.
 *
 * `channel` is the channel of the seat that started the run (T-950), so a window watching the same
 * conversation from another seat can label the turn the way a redraw labels it. Absent for runs with no channel.
 */
export type RunStartedPayload = { phase: "started"; input?: string; channel?: string };

/**
 * `substituted` is `true` when the run was meant for one model (the picked one, or the default) and another one ran
 * instead, whether that model failed in this run or was skipped for its cooldown (T-2408). `attempt` cannot say it:
 * a skipped model leaves the other one answering at attempt 1. Absent otherwise, and from a Gateway that predates it.
 */
export type RunCompletedPayload = {
  phase: "complete";
  attempt: number;
  model: string;
  substituted?: boolean;
  sessionTotalInput: number;
  sessionTotalOutput: number;
  /** Session cache totals, kept apart from `sessionTotalInput` (which excludes cache). Absent when the provider reports no cache usage. */
  sessionTotalCacheRead?: number;
  sessionTotalCacheWrite?: number;
  contextOccupiedTokens?: number;
};

/**
 * The `...extra` spread can add arbitrary fields — only `phase` and `message` are guaranteed.
 *
 * `errorKind` is the kind of model failure the run ended on (a `FailoverReason` value of `core/models/failover.ts`,
 * such as `network`), so a reader need not guess it from `message`, which is a sentence in the display language
 * (T-1973). Absent when the run failed for another reason, and from a Gateway that predates it. A plain string
 * on the wire: a kind added later must not make an older reader reject the run's ending.
 *
 * `toolsUsed` says whether any attempt of the run called a tool, a refused call included (T-1974). It is sent with
 * `errorKind`, and is `false` only when the runtime is sure none was: a reader that repeats a run on it must take an
 * absent value as "used", since a tool may already have had its side effect.
 */
export type RunFailedPayload = { phase: "error"; message: string; errorKind?: string; toolsUsed?: boolean };

/** `reason` comes from `record.abortReason` and may be unset. */
export type RunAbortedPayload = { phase: "aborted"; reason?: string };

/**
 * `text` is the whole answer. `lastTextStart` is where in it the last turn's text starts (T-2002, the executor's
 * `AttemptOutput.lastTextStart`); absent when the answer is one piece, and from a Gateway that predates it.
 */
export type AssistantPayload = {
  phase: "message";
  attempt: number;
  model: string;
  text: string;
  lastTextStart?: number;
};

export type DeltaPayload = { delta: string };

/** `args` is left unspecified by the contract since its shape varies per tool; only presence is checked. */
export type ToolStartPayload = { toolUseId: string; toolName: string; args?: unknown };

/** `result` is likewise an arbitrary value. */
export type ToolDonePayload = { toolUseId: string; result?: unknown; isError: boolean };

/** `summary` may be empty if compaction fails to produce a summary. */
export type CompactionPayload = { trigger: string; summary?: string };

/**
 * A runtime notice shown to the user: a judgment the system made without the user asking for it.
 *
 * Like `compaction` (automatic compaction), it shares the trait that if it happens silently, the user sees
 * only the result without knowing why. The current consumers are `project-deleted` and
 * `compact-waited`. The `kind` field distinguishes types so that future user-visible warnings reuse this stream.
 *
 * ⚠️ `message` is **a complete sentence meant for humans to read**. It is not a channel for carrying
 * raw untrusted content — otherwise what was blocked would return to the prompt through the notice.
 *
 * `severity` is chosen by the sender and defaults to a warning when absent: a notice reports a judgment
 * the user did not ask for, so it must not blend into guidance text unless the sender says it is guidance.
 *
 * `toolResultText` is set when a running tool states the same fact in its own result (the copy the model
 * reads, which may be in another language than `message`). It holds those result lines verbatim so a
 * channel that also prints tool results can drop them and show the fact once. Matching the two copies by
 * their wording instead broke as soon as they stopped being the same string (2026-10-13 TC-CRON-02).
 *
 * `skillDraft` names the skill draft a tool just saved (`kind: "skill.draft"`), so a channel can offer to
 * approve it without reading the name back out of `message`.
 */
export type NoticePayload = {
  kind: string;
  message: string;
  severity?: "info" | "warning";
  toolResultText?: string;
  skillDraft?: { name: string };
};

// ---------------------------------------------------------------------------
// stream ↔ payload map (single source)
// ---------------------------------------------------------------------------

/**
 * Every `agent` stream paired with its payload.
 *
 * Adding an entry here also requires filling in `EVENT_SCHEMAS` for the compile to pass
 * (both are `{ [S in RuntimeStream]: ... }` mapped types, so omissions are structurally impossible).
 */
export type RuntimeEventPayloads = {
  lifecycle: LifecyclePayload;
  "run.started": RunStartedPayload;
  "run.completed": RunCompletedPayload;
  "run.failed": RunFailedPayload;
  "run.aborted": RunAbortedPayload;
  assistant: AssistantPayload;
  chunk: DeltaPayload;
  thinking: DeltaPayload;
  "tool.start": ToolStartPayload;
  "tool.done": ToolDonePayload;
  compaction: CompactionPayload;
  notice: NoticePayload;
};

export type RuntimeStream = keyof RuntimeEventPayloads;

export type PayloadFor<S extends RuntimeStream> = RuntimeEventPayloads[S];

/** Identifying information carried in common by every event. */
type RuntimeEventBase = {
  runId: string;
  sessionId: string;
  sessionKey: string;
  at: string;
};

/**
 * In-process runtime event — a discriminated union where narrowing by `stream` also narrows `data`.
 *
 * Consumers can access fields with `switch (event.stream)` alone, without `as`.
 */
export type RuntimeEvent = RuntimeEventBase &
  { [S in RuntimeStream]: { stream: S; data: PayloadFor<S> } }[RuntimeStream];

// ---------------------------------------------------------------------------
// schemas — for validation at the WS boundary
// ---------------------------------------------------------------------------

/**
 * `additionalProperties` is not blocked, so old CLIs keep working when the server adds fields
 * (forward compatibility). The `...extra` spread in `run.failed` and `run.aborted` is naturally
 * absorbed by this openness as well.
 */
export const EVENT_SCHEMAS: { [S in RuntimeStream]: TSchema } = {
  lifecycle: Type.Union([
    Type.Object({ phase: Type.Literal("accepted"), sessionId: Type.String() }),
    Type.Object({
      phase: Type.Literal("attempt.start"),
      attempt: Type.Integer({ minimum: 1 }),
      model: Type.String(),
    }),
    Type.Object({
      phase: Type.Literal("attempt.error"),
      attempt: Type.Integer({ minimum: 1 }),
      model: Type.String(),
      message: Type.String(),
    }),
  ]),
  "run.started": Type.Object({
    phase: Type.Literal("started"),
    input: Type.Optional(Type.String()),
    channel: Type.Optional(Type.String()),
  }),
  "run.completed": Type.Object({
    phase: Type.Literal("complete"),
    attempt: Type.Integer({ minimum: 1 }),
    model: Type.String({ minLength: 1 }),
    substituted: Type.Optional(Type.Boolean()),
    sessionTotalInput: Type.Number({ minimum: 0 }),
    sessionTotalOutput: Type.Number({ minimum: 0 }),
    sessionTotalCacheRead: Type.Optional(Type.Number({ minimum: 0 })),
    sessionTotalCacheWrite: Type.Optional(Type.Number({ minimum: 0 })),
    contextOccupiedTokens: Type.Optional(Type.Number({ minimum: 0 })),
  }),
  "run.failed": Type.Object({
    phase: Type.Literal("error"),
    message: Type.String(),
    errorKind: Type.Optional(Type.String()),
    toolsUsed: Type.Optional(Type.Boolean()),
  }),
  "run.aborted": Type.Object({
    phase: Type.Literal("aborted"),
    reason: Type.Optional(Type.String()),
  }),
  assistant: Type.Object({
    phase: Type.Literal("message"),
    attempt: Type.Integer({ minimum: 1 }),
    model: Type.String(),
    text: Type.String(),
    lastTextStart: Type.Optional(Type.Integer({ minimum: 0 })),
  }),
  chunk: Type.Object({ delta: Type.String() }),
  thinking: Type.Object({ delta: Type.String() }),
  "tool.start": Type.Object({
    toolUseId: Type.String(),
    toolName: Type.String(),
    args: Type.Optional(Type.Unknown()),
  }),
  "tool.done": Type.Object({
    toolUseId: Type.String(),
    result: Type.Optional(Type.Unknown()),
    isError: Type.Boolean(),
  }),
  compaction: Type.Object({ trigger: Type.String(), summary: Type.Optional(Type.String()) }),
  notice: Type.Object({
    kind: Type.String(),
    message: Type.String(),
    severity: Type.Optional(Type.Union([Type.Literal("info"), Type.Literal("warning")])),
    toolResultText: Type.Optional(Type.String()),
    skillDraft: Type.Optional(Type.Object({ name: Type.String() })),
  }),
};

// ---------------------------------------------------------------------------
// boundary parser
// ---------------------------------------------------------------------------

/**
 * Whether this build knows the stream.
 *
 * Unknown streams are not consumed; they are ignored. This is the point that keeps old CLIs
 * from breaking when a newer server sends a new stream.
 */
export function isKnownStream(stream: string): stream is RuntimeStream {
  return Object.prototype.hasOwnProperty.call(EVENT_SCHEMAS, stream);
}

/**
 * Validates the `data` of a WS frame and returns it narrowed to its type.
 *
 * **On validation failure it returns `undefined` — it does not throw.** Stopping the runtime
 * because one event could not be read is far worse (same fail-soft as existing `parseRunCompletedData`).
 *
 * ⚠️ Caller note: for terminal streams (`run.completed`·`run.failed`·`run.aborted`), even when this
 * function returns `undefined`, **the lifecycle transition must still be performed.** Failing to read the
 * payload and the run not ending are different events; confusing them leaves the UI waiting forever.
 *
 * Validation cost: `Value.Check` ~67ns/op, +31% over `JSON.parse` of the same frame (~216ns); 0.003% of a
 * core at 500 chunks/s. A precompiled TypeBox validator (~5ns) is 12x faster, but the gain is unobservable,
 * so it is not used.
 */
export function parseEventData<S extends RuntimeStream>(
  stream: S,
  raw: unknown,
): PayloadFor<S> | undefined {
  return Value.Check(EVENT_SCHEMAS[stream], raw) ? (raw as PayloadFor<S>) : undefined;
}

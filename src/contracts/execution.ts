/**
 * contracts/execution.ts
 *
 * Provider-agnostic execution contract.
 *
 * AttemptExecutor is the single boundary between the app-layer runtime and
 * provider adapters (anthropic/openai/gemini/claudecode). Adapters implement
 * this contract without importing app-layer modules; the app layer consumes
 * it directly (`app/agent/attempt-controller.ts` runs one attempt).
 */
import type { ToolDenial, ToolRegistry } from "./tools/registry.js";
import type { ChannelType } from "./channels/chat-type.js";
import type { AssembledContext, SessionTrust } from "./projects/context.js";
import type { KernelSandbox, SandboxSpec } from "./security/sandbox.js";
import type { PathGrantView } from "./security/path-tier.js";
import type { RequestPathApproval } from "./security/approval.js";
import type { NoticePayload } from "./runtime-events.js";
import type { StoreSessionKey } from "./routing/store-session-key.js";
import type { TurnPdf } from "./sessions/turn-pdf.js";
import type { TurnPicture } from "./sessions/turn-picture.js";

/** What a notice may carry besides its kind and sentence. See `NoticePayload` for what each field means. */
export type NoticeOptions = Pick<NoticePayload, "severity" | "toolResultText" | "skillDraft">;

/**
 * The one shape of the notice path, from the tool that raises a notice up to the runtime that emits it.
 * Declared once: every hop forwards `options` as-is, and a hop that restated a narrower signature would
 * still type-check while silently dropping it.
 */
export type NoticeCallback = (kind: string, message: string, options?: NoticeOptions) => void;

/**
 * Reports that a tool call ended (T-1933).
 * - `call` — the call's name and input. The tool executor passes it on every way a call ends. On the claudecode path
 *   the result comes from the MCP server, whose call id differs from the CLI stream's `toolUseId`; the consumer
 *   then finds the stream's call by name and input (the same reason `onToolDenied` carries them).
 * - Returns the `tool_output` reference of the tool line the consumer recorded for this result
 *   (`core/sessions/tool-output-ref.ts`), or nothing when it recorded no line (a result after the run ended, a call
 *   it could not match, a consumer that records nothing). The tool executor cuts a long result for the model only
 *   when it has that reference, so the model can read the rest; without one the result goes out as before.
 */
export type ToolResultCallback = (
  toolUseId: string,
  result: unknown,
  isError: boolean,
  call?: { readonly name: string; readonly input: unknown },
) => string | void;

/**
 * The text a provider actually sent for one attempt, reported through `onPromptSent` for the debug
 * transcript. It is the provider's final shape, not the runtime's inputs: claudecode moves the variable
 * context to the head of the prompt, anthropic sends no system at all when the stable part is empty,
 * and compaction may have replaced the history — only the provider sees all of that.
 *
 * Text only, no SDK types: tool definitions and cache markers are left out on purpose.
 */
export type SentPrompt =
  | {
      /** API providers (anthropic·openai·gemini): the request's system and messages. */
      readonly kind: "messages";
      /** One string per system block sent — anthropic sends stable and variable as two, the others one. Empty when none. */
      readonly system: readonly string[];
      /** The messages as sent, this attempt's message last. */
      readonly messages: ReadonlyArray<{ readonly role: "user" | "assistant"; readonly content: string }>;
    }
  | {
      /** claudecode: the text written to the CLI's stdin and the `--system-prompt(-file)` value. */
      readonly kind: "prompt";
      /** The system prompt text itself, also when it went through a temp file. `undefined` when none was passed. */
      readonly systemPrompt: string | undefined;
      readonly prompt: string;
    };

/**
 * Where a run's model reads today's date when the submitter decides it (cron, T-2027): the instant the run started,
 * whose local day every attempt shows — or `"in-message"` when the message itself already states it, so it is not
 * said twice (a late scheduled run, `app/cron/late-run.ts`).
 */
export type RunDate = { readonly atMs: number } | "in-message";

/**
 * Why a run did not get the user's pictures (T-2258): the model is known to take none (its provider takes none, or a
 * refusal said so), or a request with them was refused for a reason nobody could read, which may be about these
 * pictures alone — so nothing is said about what the model can do.
 */
export type PicturesUnseenReason = "model-takes-none" | "refused-this-time";

/**
 * Why a run did not get the user's PDF (T-2410): sponge sends this provider none, or this one file was not taken — over
 * the provider's size limit, or refused by it (a password, damage, its length). The second says nothing about the model.
 */
export type PdfUnseenReason = "model-takes-none" | "refused-this-time";

/**
 * Why the PDF was not sent as it is. `left-to-tool` (T-2415): the provider is sent none, but this attempt has the tool that
 * opens a received file and the model was told how, so nothing is said about whether it saw the pages.
 */
export type PdfUnsentReason = PdfUnseenReason | "left-to-tool";

export type AttemptInput = {
  runId: string;
  sessionId: string;
  attempt: number;
  provider: string;
  model: string;
  /**
   * The conversation **before** this turn, oldest first. This turn's user line is never in it — the runtime
   * renders the transcript without the run in progress (`app/agent/transcript-history.ts`). Calls with no
   * conversation (one-shot calls, checks) pass `[]`. Executors never read a transcript on their own.
   */
  history: ReadonlyArray<{ role: "user" | "assistant"; content: string }>;
  /**
   * This turn's user content, notes included (`core/sessions/turn-input.ts` `composeTurn`). Every executor
   * sends `[...history, { role: "user", content: turn }]` and nothing else as the conversation (T-1224).
   */
  turn: string;
  /**
   * The pictures the user attached to this turn (T-2229), sent with `turn` and with no later turn. An executor gets them
   * only when its provider takes them (`takesTurnPictures` of the descriptor); for any other the router takes them out,
   * tells the model so in `turn` and calls `onPicturesUnseen`. An executor does the same for a model that refuses them.
   * The reason decides what the user is told (`PicturesUnseenReason`).
   */
  pictures?: readonly TurnPicture[];
  /**
   * Called when this attempt's model does not get the user's pictures. The runtime tells the user, once the run is
   * answered by such an attempt — a candidate that failed over to one that saw them leaves nothing to say.
   */
  onPicturesUnseen?: (reason: PicturesUnseenReason) => void;
  /**
   * The PDF the user sent with this turn (T-2410), sent with `turn` and with no later turn. Never together with
   * `pictures`: a message brings one file. An executor gets it only when its provider reads one (`turnPdf` of the
   * descriptor) and it is within that limit; otherwise the router takes it out as it does pictures.
   */
  pdf?: TurnPdf;
  /** The id `received_file` opens that PDF by (T-2415), for the note of a turn that loses it. Set together with `pdf`. */
  pdfFileId?: string;
  /** Called when this attempt's model does not get the PDF, as `onPicturesUnseen` is for pictures. */
  onPdfUnseen?: (reason: PdfUnsentReason) => void;
  /**
   * Always a store key, one-shot calls included: providers bill usage under it (the usage key), so a
   * synthetic name would put the cost in no project.
   */
  sessionKey: StoreSessionKey;
  abortSignal: AbortSignal;
  /**
   * Fires when a text delta arrives.
   *
   * **Contract: only non-overlapping new text is delivered** — the accumulated text is
   * not resent. Consumers concatenate the deltas to build the full text.
   *
   * **Granularity differs per provider**: anthropic, openai, and gemini stream per token,
   * while claudecode streams per assistant message block (`stream-json` delivers complete
   * messages, so it cannot be reduced to token granularity). Consumers therefore **must not
   * depend on the call count or size** — mapping one delta directly to one user-visible output
   * would make the same feature behave differently across providers. It must be absorbed
   * along the time axis (see `platform/streaming/draft-stream.ts`).
   */
  onChunk?: (text: string) => void;
  /** Fires when a tool call starts. toolUseId distinguishes tool calls within the same run. */
  onToolCall?: (toolUseId: string, toolName: string, args: unknown) => void;
  /** Fires when a tool call completes. See `ToolResultCallback`. */
  onToolResult?: ToolResultCallback;
  /**
   * Fires once for a refused tool call, **before** its `onToolResult`, with the refusal as the check
   * decided it (layer and path rule). The refusal sentence still goes through `onToolResult` unchanged.
   *
   * `call` carries the name and input as well as the id: on the claudecode path the refusal comes from
   * the MCP server, whose call id differs from the CLI stream's `toolUseId`, so a consumer matches by
   * name and input when the id does not match.
   */
  onToolDenied?: (
    call: { readonly id: string; readonly name: string; readonly input: unknown },
    denial: ToolDenial,
  ) => void;
  /** Fires when a thinking block delta arrives. */
  onThinkingBlock?: (text: string) => void;
  /**
   * A runtime notice to show to the user. The runtime emits it as a `notice` event.
   *
   * Because `emit` is private and requires a `RunRecord`, lower layers cannot call it directly,
   * so it is passed down as a callback, like `onChunk` and `onToolCall`.
   *
   * ⚠️ `message` must be a complete, human-readable sentence — never put untrusted raw text in it.
   */
  onNotice?: NoticeCallback;
  /**
   * Fires once per attempt with what the provider sent, right after it built the request and before the
   * first model call. Later calls of the tool loop are not reported (their tool results are already in the
   * transcript). The value must be a snapshot — the runtime serializes it later, after the loop has grown
   * its own arrays.
   */
  onPromptSent?: (sent: SentPrompt) => void;
  /** Per-run tool registry override (e.g. session tools). */
  toolRegistry?: ToolRegistry;
  /**
   * Exposes this attempt's tools as a **list only, without executing them** (for pre-flight checks).
   *
   * A separate axis from `toolsDisabled`. `toolsDisabled` states the intent "do not use tools", so no
   * tool plumbing is attached at all. This flag instead **lets the model pick tools as usual and only
   * checks whether those picks pass the policy**. Emptying the list would stop the model from calling
   * any tool, so the check would falsely pass as if nothing were blocked.
   *
   * The assembly point (`app/bootstrap/session-executor.ts`) wraps the session registry with a probe —
   * the flag is needed because that point overwrites a probe passed via `toolRegistry` by the caller.
   */
  probeTools?: boolean;
  /**
   * **Probe run only** — after the check run ends, announces tool names the model believes it can use
   * but that are **not registered** in this session registry (e.g. the skill catalog is visible but there
   * is no bash to run a skill's commands).
   *
   * Why it is needed: the pre-flight check only collects "rejected results", so a tool missing from
   * the list leaves no signal if the model says "cannot do it" without calling it. The assembly point
   * (`session-executor`), which knows the tool list and catalog, computes and passes it down. Not called for
   * runs other than `probeTools` runs.
   */
  onProbeUnavailable?: (toolNames: readonly string[]) => void;
  /**
   * Runs this attempt **without tools** — the provider attaches no tool plumbing at all.
   *
   * A separate axis from `toolRegistry`. `toolRegistry` decides "which tool list to use" (unset =
   * provider default), while this flag expresses the **intent** "do not use tools". Expressing that
   * with an empty registry gives different results per provider: API providers build the tool list
   * from the registry and happen to get zero tools, but claudecode's tool plumbing is MCP servers,
   * not the registry, so the same signal never reaches it. It also cannot be told apart from a session
   * whose registry is temporarily empty because policy denied every tool, so plumbing would silently vanish.
   *
   * Current call sites are the compaction summary (`app/compaction/llm-strategy.ts`) and project
   * distillation (`app/projects/distillation-service.ts`) — both are single tool-less calls, no assembly.
   */
  toolsDisabled?: boolean;
  /** See `RunDate`. Absent: the today line shows the day this attempt is assembled (conversations). */
  runDate?: RunDate;
  /** Channel type of the originating request. Defaults to "cli" if unset. */
  channelType?: ChannelType;
  /** Whether the requesting channel is the owner. Defaults to false if unset. */
  isOwner?: boolean;
  /**
   * Per-run assembled system context. When set, it takes precedence over the executor's static systemPrompt.
   * See contracts/projects/context.ts for the meaning of the stable/variable split.
   */
  systemContext?: AssembledContext;
  /** Session trust coordinates. When unset, treated as `NARROWEST_TRUST` (fail-closed). */
  sessionTrust?: SessionTrust;
  /**
   * Per-run **path decision** boundary, resolved from project and settings by the app layer.
   *
   * Passed as data, not a function: the executor lives in `adapters`, so it cannot import the
   * project registry (`app`). Injecting a resolution closure would smuggle app state into adapters,
   * whereas passing values keeps the contract pure data.
   * Same approach as `systemContext` and `sessionTrust`.
   *
   * **Unset has only one meaning**: the assembly path does not know the sandbox (tests). The user's
   * `sandbox.enabled:false` was abolished on 2026-09-26. **Never empty because of the platform** — path
   * decisions are pure string comparisons that hold without a kernel. Before 2026-09-18, on non-macOS
   * platforms this value was entirely empty, so the boundary disappeared.
   */
  sandbox?: SandboxSpec;
  /**
   * Per-run **kernel delegation** boundary. Filled only when the shell can be wrapped (macOS Seatbelt).
   *
   * For why it is separate from `sandbox`, see `KernelSandbox` in `contracts/security/sandbox.ts` —
   * so code that read "a boundary object exists" as "a kernel exists" is distinguished by type.
   */
  kernel?: KernelSandbox;
  /**
   * Remaining path-tier inputs (home, read grants, repo state); set with `sandbox` (Phase B D-B1).
   */
  pathGrants?: PathGrantView;
  /**
   * This session's function for requesting approval of outside paths. The executor calls it when policy
   * returns `ask`.
   *
   * Carried as a function because approval is channel IO and cannot be passed as a value.
   * Unset = no approval surface, so `ask` is denied (spec PM-11).
   */
  requestPathApproval?: RequestPathApproval;

  /**
   * This session's skill root (`<projectDir>/skills`).
   *
   * The **path declarer** uses this to compute the target path of the skill write tools
   * (`skill_create`·`skill_update`). They take no path argument, since letting the model choose the
   * save location would make tier isolation meaningless, so the declarer can get the value only here.
   *
   * Flows as a judgment input, not a constructor argument (like `sandbox`): values are per-session,
   * but the policy engine and declarer are created once per process.
   *
   * **Unset makes the skill write tools' declared paths `[]`, so `PathBoundaryPolicy` denies them**
   * (fail-closed). It must be `[]`, not `undefined`: `undefined` means "not checked" and passes,
   * while `[]` means "no path could be extracted" and is denied.
   */
  projectSkillsDir?: string;

  /**
   * The directory that **relative paths resolve against** in this session.
   *
   * The shell cwd, relative-path resolution in file tools, and path declarations all read **this one value**.
   * If they diverge, `read_file({path:"a.txt"})` and `bash("cat a.txt")` point at different files, and worse,
   * **the declared path and the path actually touched differ**, making boundary decisions meaningless.
   * Before 2026-09-20 they did diverge: the assembler set the session value only for the shell, and
   * everything else fell back to `process.cwd()` (wherever the gateway was started).
   *
   * Flows as a judgment input rather than a constructor argument, like `sandbox` and `projectSkillsDir`:
   * the value is per-session, but declarers are created once per process.
   *
   * **Unset makes the declarations of path-argument tools `[]`, so they are denied** (fail-closed).
   * The point is having no default: with one, a forgetful assembler would pass silently.
   *
   * The claudecode subprocess cwd is this value too (2026-09-24 project-fs-boundary D-A1). Previously it
   * was the first kernel write entry, so without a kernel (non-macOS or isolation off) it fell to home.
   */
  workingDir?: string;
};

export type AttemptOutput = {
  assistantText?: string;
  /**
   * Where in `assistantText` the last turn that has text starts (T-2002), so a short excerpt can show the conclusion
   * instead of what the model said before its tools. Absent when the answer is one piece of text.
   */
  lastTextStart?: number;
  usage?: {
    inputTokens: number;
    outputTokens: number;
    model: string;
    contextOccupiedTokens?: number;
    /** Cache tokens, excluded from `inputTokens`. Absent means the provider did not report them. */
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
  };
  /**
   * Set when the answer is not the whole answer, or not an answer: `"output-limit"` — the model hit its output token
   * limit, so the text stops mid-way and any tool call of that turn was not run; `"context-full"` — the same, but the
   * conversation and the answer together filled the context window, so asking to go on needs a compaction first; `"turn-limit"` — the
   * tool loop used up its turns while the model still wanted tools; `"refusal"` — the model declined to
   * answer on safety grounds, so there may be no answer at all; `"empty"` — the last model turn ended
   * normally with neither text nor a tool call (earlier turns may have written text); `"incomplete-stream"` —
   * the turn ended without a stop reason, or with one that does not say the answer is finished.
   * Absent means the model finished. The run still completes with what it has; the runtime tells the user.
   */
  cutOff?: AttemptCutOff;
};

export type AttemptCutOff = "output-limit" | "context-full" | "turn-limit" | "refusal" | "empty" | "incomplete-stream";

/**
 * Why a tool line has no result (T-1275): the attempt running the tool ended before the tool reported one — the
 * user aborted the run, the run timed out, or the attempt failed. Written as the tool line's `cutOff`
 * (`contracts/sessions/transcript-entry.ts`). A different fact from `AttemptCutOff`, which says an answer was not a
 * whole one, so the two do not share a type.
 */
export type ToolCutOff = "aborted" | "timeout" | "error";

export type AttemptExecutor = (input: AttemptInput) => Promise<AttemptOutput> | AttemptOutput;

// ---------------------------------------------------------------------------
// Tool-call arguments produced by the model — this is external input.
//
// The three provider executors each handled this differently: only openai caught `JSON.parse` failures,
// falling back to an empty object with a warning, while anthropic and gemini blindly asserted with
// `as Record<string, unknown>`. An assertion is not validation: even if the model sent an array or a
// string, only the compiler is fooled, and the failure surfaces far from its cause, inside a tool.
//
// Here we check **only whether it is an object**. Each tool already validates its own schema, and if
// the contract started knowing about tools, the dependency direction would flip.
// ---------------------------------------------------------------------------

export type ToolCallInputParse =
  | { ok: true; input: Record<string, unknown> }
  | { ok: false; reason: string };

/**
 * Validates tool-call arguments. **Never throws** — the caller falls back to an empty object and
 * logs a warning, which is this boundary's convention (as the openai executor already did). A single
 * bad argument must not kill the whole run, or the model loses its chance to fix it next turn.
 *
 * Arrays are rejected too: `typeof [] === "object"` passes a shallow check, but every tool pulls
 * named fields out, so an array is always an error.
 */
export function parseToolCallInput(raw: unknown): ToolCallInputParse {
  if (raw === null || raw === undefined) {
    return { ok: false, reason: "tool call input is null or undefined" };
  }
  if (Array.isArray(raw)) {
    return { ok: false, reason: "tool call input is an array, expected an object" };
  }
  if (typeof raw !== "object") {
    return { ok: false, reason: `tool call input is ${typeof raw}, expected an object` };
  }
  return { ok: true, input: raw as Record<string, unknown> };
}

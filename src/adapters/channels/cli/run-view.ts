/**
 * RunView — which run this window's screen is drawing, as a state machine over the `agent` events.
 *
 * - **Own runs**: learned from a `chat.send`/`skill.new` acceptance (`markOwn`), which arrives before the run's
 *   `run.started`. Every window of a session receives every run of it (T-233); this is how a window tells its own
 *   run (whose user line it already shows as queued) from another window's.
 * - **The viewed run**: from its `run.started` to its end. Runs of one session never overlap (the lane runs them
 *   in order), so while one is shown, another run's pieces are stray and dropped instead of being mixed into the
 *   shown answer. A notice is never stray — it is a standalone line, not part of an answer.
 * - **Abandoned runs**: closed by a dropped connection or left by a conversation change (T-950 D6). The rest of
 *   such a run may still arrive; it is dropped so a closed turn does not reopen as a fragment.
 * - **Ended runs**: the last 32 that ended here. A new window's `session.init` answer may name a run whose end
 *   already arrived (the end raced the answer); following it would open a turn that never closes.
 * - **Answered**: the shown run's answer has arrived whole (its `assistant` event). A notice after it is about that
 *   answer — another model gave it, it was cut off — and is marked `afterAnswer`, so the screen puts it below
 *   (T-2428). The order the runtime sends says this for every kind; no list of kinds is kept here.
 * - **Skill drafts**: the drafts this window's own runs saved (T-1173), handed over once after that run's end so
 *   the turn closes first. Another window's or seat's run is not collected — the seat that started it asks.
 *
 * Knows nothing of sockets or requests. An event goes to the callbacks of the connection it arrived on; the
 * other entries read the client's current callbacks and logger through getters, because the client replaces them
 * on every connect while this state lives across reconnects.
 */
import { parseRunCompletedData } from "../../../contracts/gateway/payloads.js";
import { parseEventData, type RuntimeStream } from "../../../contracts/runtime-events.js";
import type { NoticeOptions } from "../../../contracts/execution.js";
import type { TranscriptLine } from "../../../contracts/gateway/transcript-line.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import type { RunEndSummary } from "./renderer.js";

/** `afterAnswer`: the run's whole answer came before this notice, so it reads below that answer. Absent otherwise. */
export type RunNoticeOptions = NoticeOptions & { afterAnswer?: true };

/** The client callbacks a run's events reach. */
export type RunViewCallbacks = {
  onRunStart(runId: string): void;
  /**
   * Another window of the same session, or another seat on the same conversation, started a run (T-233,
   * T-950). `input` is the message it sent, absent when the run has no user message; `channel` is the channel
   * of the seat that started it, absent when the gateway does not say. Renderers without it get `onRunStart`.
   */
  onForeignRunStart?(runId: string, input: string | undefined, channel: string | undefined): void;
  /**
   * This window stopped watching another seat's run because its own conversation changed (T-950 D6): the rest
   * of that run's events will not come here, so the screen stops showing the turn as in progress.
   */
  onForeignRunLeft?(runId: string): void;
  onChunk(delta: string, fullText: string): void;
  /**
   * A later attempt of the run started (failover, T-1282): the earlier attempt's text is not the answer, so
   * the live answer starts over. `fullText` of the next `onChunk` counts from this attempt. What the screen does
   * with the earlier attempt's settled lines (T-1350) is the receiver's: the Ink screen drops its text and marks
   * its tools; an append-only stdout can only add a line.
   */
  onAttemptRestart?(runId: string): void;
  onToolStart(runId: string, toolUseId: string, toolName: string, args: unknown): void;
  onToolDone(runId: string, toolUseId: string, result: unknown, isError: boolean): void;
  onRunEnd(
    runId: string,
    status: "completed" | "failed" | "aborted",
    summary?: RunEndSummary,
    error?: string,
  ): void;
  /**
   * The session's recent turns, given once to a new window that asked for them (`sessionInit` with
   * `wantsRecent`). Called before a run in progress is followed, so its turn opens below them. `newerLines` is how
   * many of the conversation's lines a newer build wrote, left out of `messages` (T-1752); 0 when none.
   */
  onRecentConversation?(messages: TranscriptLine[], newerLines: number): void;
  onThinkingChunk?(delta: string): void;
  onThinkingDone?(): void;
  onCompacted?(summary: string): void;
  /**
   * A decision the system made without a user request (e.g. a deleted project, a compaction wait).
   * `options` passes on what the sender attached: the color to use and the tool-result lines that say
   * the same thing. Notices the client raises itself (connection loss) attach neither.
   */
  onNotice?(kind: string, message: string, options?: RunNoticeOptions): void;
  /**
   * This window's own run ended after saving skill drafts (T-1173): their names, each once, in save order.
   * Called right after `onRunEnd`. Not called for another window's or seat's run, nor for a run the
   * connection closed.
   */
  onOwnRunSkillDrafts?(names: readonly string[]): void;
};

export type RunViewOptions = {
  callbacks: () => RunViewCallbacks | undefined;
  logger: () => StructuredLogger | undefined;
  /** The error a failed run shows when its event carries none, in the display language. */
  unknownRunError: string;
};

const ENDED_RUNS_KEPT = 32;

export class RunView {
  /** Streamed text per run, for each chunk's `fullText`. */
  private readonly chunkBuffers = new Map<string, string>();
  private readonly ownRunIds = new Set<string>();
  private viewedRunId: string | undefined;
  /** The run whose current attempt's answer has arrived whole. */
  private answeredRunId: string | undefined;
  private readonly abandonedRunIds = new Set<string>();
  private readonly runSkillDrafts = new Map<string, string[]>();
  private readonly endedRunIds: string[] = [];
  /**
   * The (runId, stream) pairs that have already logged a validation failure. `chunk` and `thinking` arrive
   * hundreds of times per second, so persistent failures would flood the log — each run and stream logs once.
   */
  private readonly loggedRejections = new Set<string>();

  constructor(private readonly options: RunViewOptions) {}

  /** A run this window submitted (its `chat.send`/`skill.new` acceptance named it). */
  markOwn(runId: string): void {
    this.ownRunIds.add(runId);
  }

  /**
   * A new window joins its session (T-234): draws the recent turns, then follows the run in progress as
   * another window's run — its earlier pieces are not sent again, so the turn shows from here on. A run this
   * window already saw end, or closed when the connection dropped, is not followed. `channel` labels its answer
   * the way `run.started` would have; its user line is already in `recent`, so no input is passed.
   */
  join(
    recent: TranscriptLine[],
    activeRunId: string | undefined,
    channel: string | undefined,
    redraw = false,
    newerLines = 0,
  ): void {
    const cb = this.options.callbacks();
    // A conversation whose every line a newer build wrote shows no turns, but still says so (T-1752).
    if (recent.length > 0 || redraw || newerLines > 0) cb?.onRecentConversation?.(recent, newerLines);
    if (activeRunId === undefined) return;
    if (this.abandonedRunIds.has(activeRunId) || this.endedRunIds.includes(activeRunId)) return;
    if (this.viewedRunId !== undefined) return;
    this.chunkBuffers.set(activeRunId, "");
    this.viewedRunId = activeRunId;
    if (cb?.onForeignRunStart) cb.onForeignRunStart(activeRunId, undefined, channel);
    else cb?.onRunStart(activeRunId);
  }

  /**
   * This window's conversation changed while it watched another window's or seat's run (T-950 D6). The
   * gateway sends a run to the windows whose seat points at its conversation, so the rest of that run will not
   * come here; it is dropped like a run the connection closed, and the screen stops showing it as running.
   * This window's own run is left alone: the switch stops it, and its end event still comes to the submitter.
   */
  leaveForeign(): void {
    const runId = this.viewedRunId;
    if (runId === undefined || this.ownRunIds.has(runId)) return;
    this.abandonedRunIds.add(runId);
    this.chunkBuffers.delete(runId);
    this.viewedRunId = undefined;
    this.options.callbacks()?.onForeignRunLeft?.(runId);
  }

  /**
   * The connection dropped: the shown run's end will not come here, so its turn is closed and the run is
   * abandoned. A run the connection closed never reports its end, so its drafts are not asked about; the notice
   * already said how to approve them.
   */
  connectionClosed(): void {
    if (this.viewedRunId !== undefined) this.abandonedRunIds.add(this.viewedRunId);
    this.viewedRunId = undefined;
    this.runSkillDrafts.clear();
  }

  /**
   * One `agent` event of a stream this build knows, delivered to `cb` — the callbacks of the connection the frame
   * arrived on.
   */
  handleAgentEvent(cb: RunViewCallbacks, stream: RuntimeStream, runId: string, raw: unknown): void {
    if (this.isStray(stream, runId)) {
      if (stream === "run.completed" || stream === "run.failed" || stream === "run.aborted") this.forgetRun(runId);
      return;
    }

    switch (stream) {
      case "run.started": {
        this.chunkBuffers.set(runId, "");
        this.viewedRunId = runId;
        if (this.ownRunIds.has(runId) || !cb.onForeignRunStart) {
          cb.onRunStart(runId);
          break;
        }
        // Another window's run: the screen draws its user line from the event, since it has no queued copy.
        const started = parseEventData("run.started", raw);
        cb.onForeignRunStart(runId, started?.input, started?.channel);
        break;
      }

      // A decision the system made must not pass silently, for the same reason as compaction.
      case "notice": {
        const d = parseEventData("notice", raw);
        if (!d) { this.noteRejected(stream, runId); break; }
        cb.onNotice?.(d.kind, d.message, {
          ...(d.severity ? { severity: d.severity } : {}),
          ...(d.toolResultText !== undefined ? { toolResultText: d.toolResultText } : {}),
          ...(this.answeredRunId === runId ? { afterAnswer: true as const } : {}),
        });
        if (d.skillDraft && this.ownRunIds.has(runId)) {
          const names = this.runSkillDrafts.get(runId) ?? [];
          if (!names.includes(d.skillDraft.name)) names.push(d.skillDraft.name);
          this.runSkillDrafts.set(runId, names);
        }
        break;
      }

      // Auto-compaction is an action the user did not request, so the fact that it happened must be visible.
      case "compaction": {
        const d = parseEventData("compaction", raw);
        if (!d) { this.noteRejected(stream, runId); break; }
        cb.onCompacted?.(d.summary ?? "");
        break;
      }

      case "chunk": {
        const d = parseEventData("chunk", raw);
        if (!d) { this.noteRejected(stream, runId); break; }
        const prev = this.chunkBuffers.get(runId) ?? "";
        const fullText = prev + d.delta;
        this.chunkBuffers.set(runId, fullText);
        cb.onChunk(d.delta, fullText);
        break;
      }

      case "tool.start": {
        const d = parseEventData("tool.start", raw);
        if (!d) { this.noteRejected(stream, runId); break; }
        cb.onToolStart(runId, d.toolUseId, d.toolName, d.args);
        break;
      }

      case "tool.done": {
        const d = parseEventData("tool.done", raw);
        if (!d) { this.noteRejected(stream, runId); break; }
        cb.onToolDone(runId, d.toolUseId, d.result, d.isError);
        break;
      }

      case "thinking": {
        const d = parseEventData("thinking", raw);
        if (!d) { this.noteRejected(stream, runId); break; }
        cb.onThinkingChunk?.(d.delta);
        break;
      }

      case "assistant": {
        // Full assistant text (non-streaming fallback: whole message at once)
        const d = parseEventData("assistant", raw);
        if (!d) { this.noteRejected(stream, runId); break; }
        if (d.text && !this.chunkBuffers.get(runId)) {
          // Only synthesize chunk if we haven't received real chunk events
          cb.onChunk(d.text, d.text);
          this.chunkBuffers.set(runId, d.text);
        }
        this.answeredRunId = runId;
        break;
      }

      // ── Terminal streams ─────────────────────────────────────────────────
      // ⚠️ The three branches below **always** call onRunEnd, regardless of the payload validation result.
      // Failing to read the payload and the run not ending are different events; confusing them
      // would leave the spinner spinning forever. A validation failure only loses the summary display.

      case "run.completed": {
        const summary = parseRunCompletedData(raw);
        if (!summary) this.noteRejected(stream, runId);
        this.endRun(cb, runId, () => cb.onRunEnd(runId, "completed", summary));
        break;
      }

      case "run.aborted":
        // Does not use the payload, so there is no reason to validate it.
        this.endRun(cb, runId, () => cb.onRunEnd(runId, "aborted"));
        break;

      case "run.failed": {
        const d = parseEventData("run.failed", raw);
        if (!d) this.noteRejected(stream, runId);
        this.endRun(cb, runId, () => cb.onRunEnd(runId, "failed", undefined, d?.message || this.options.unknownRunError));
        break;
      }

      // Only a later attempt's start matters here: its answer replaces the earlier attempt's streamed text.
      case "lifecycle": {
        const d = parseEventData("lifecycle", raw);
        if (!d) { this.noteRejected(stream, runId); break; }
        if (d.phase !== "attempt.start" || d.attempt <= 1) break;
        this.chunkBuffers.set(runId, "");
        if (this.answeredRunId === runId) this.answeredRunId = undefined;
        cb.onAttemptRestart?.(runId);
        break;
      }

      default:
        break;
    }
  }

  /** A run's end, in the order the screen relies on: thinking closes, the turn ends, then its drafts. */
  private endRun(cb: RunViewCallbacks, runId: string, reportEnd: () => void): void {
    this.chunkBuffers.delete(runId);
    cb.onThinkingDone?.();
    reportEnd();
    const names = this.runSkillDrafts.get(runId);
    this.runSkillDrafts.delete(runId);
    if (names && names.length > 0) cb.onOwnRunSkillDrafts?.(names);
    this.forgetRun(runId);
  }

  /**
   * Whether an event belongs to a run this screen is not drawing: a run the dropped connection closed, or
   * any run other than the shown one while one is shown. `run.started` is never stray (it picks the shown
   * run), nor is a notice, which is a standalone line rather than part of an answer.
   */
  private isStray(stream: RuntimeStream, runId: string): boolean {
    if (this.abandonedRunIds.has(runId)) return true;
    if (stream === "run.started" || stream === "notice") return false;
    return this.viewedRunId !== undefined && runId !== this.viewedRunId;
  }

  /** A run ended: it is no longer shown, owned, or abandoned. */
  private forgetRun(runId: string): void {
    this.endedRunIds.push(runId);
    if (this.endedRunIds.length > ENDED_RUNS_KEPT) this.endedRunIds.shift();
    if (this.viewedRunId === runId) this.viewedRunId = undefined;
    if (this.answeredRunId === runId) this.answeredRunId = undefined;
    this.ownRunIds.delete(runId);
    this.abandonedRunIds.delete(runId);
    this.chunkBuffers.delete(runId);
    this.runSkillDrafts.delete(runId);
  }

  /**
   * Logs a payload that was dropped because validation failed.
   *
   * **The raw payload is never logged** — conversation content and tool arguments would leak into logs.
   * Repeated failures from a high-frequency stream would flood the log, so each run and stream logs once.
   */
  private noteRejected(stream: RuntimeStream, runId: string): void {
    const key = `${runId}:${stream}`;
    if (this.loggedRejections.has(key)) return;
    this.loggedRejections.add(key);
    this.options.logger()?.warn("cli.ws.event_payload_rejected", { stream, runId });
  }
}

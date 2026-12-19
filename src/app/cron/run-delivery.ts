/**
 * app/cron/run-delivery.ts
 *
 * Collects the result text of a cron run and delivers it back to the **channel that created the job**.
 *
 * Why this lives here and not in the scheduler: the scheduler only knows about submission
 * (`onAccepted` just signals that a run started, not that it finished). The result text exists
 * only in runtime events, so the side that listens to those events is the natural owner of
 * delivery. Channel implementations sit behind `CronDeliveryPort`, so this module does not
 * know about any adapter directly.
 *
 * **The conversation keeps what it was sent (T-229).** The run happens in the job's own session, so the
 * conversation that receives the result had no record of it, and asked "why did it fail?" the agent guessed.
 * After a delivery, the port names the conversation the body was posted into, and that conversation gets
 * one assistant line: a header (job, fire time, how the run ended) and the body as delivered. A body kept in
 * the inbox reached no conversation, so nothing is written for it. Every ending — delivered or not — also
 * hands the scheduler its first line, which `cron_list` shows as the job's last run. A completed run's first line is
 * taken from the last turn's text (T-2002) — the conclusion, not what was said before the tools; the body is whole.
 *
 * **A run that did not finish is told too (T-851).** `run.failed` and `run.aborted` go through the same
 * delivery as a completion: same header, and the body is one "did not finish: <reason>" line (a timeout abort
 * gets a fixed phrase). No sleep note: the run holds nothing that says sleep cut it short. The conversation
 * line records the real `ended:` value.
 *
 * **A failed delivery keeps the result (T-850).** The port never rejects (`NoticeDelivery`, T-1227): a body that
 * reached no conversation is kept in the job project's inbox by the port itself — the same inbox a result goes
 * to when no window can take it — and only one it could keep nowhere comes back `lost`. It is not retried: a Mac
 * that wakes for seconds fails the second send as well, and a retry would add a lifecycle of its own. The inbox
 * item is recorded in a conversation when one shows it, not here. A `lost` result (including a port that broke its
 * contract and threw) goes to the scheduler with the ending, so a completed run whose result was lost is recorded
 * as `undelivered` rather than `completed` (T-1549).
 *
 * **A run with nothing to send says so (T-1221).** A completed run whose text is empty (it only used tools) is
 * delivered with the header and one catalog line, instead of being skipped with a log. Runs with no delivery
 * target are still skipped.
 *
 * **A run that did not finish says what it did finish (T-1194).** A run cut short after its collection script
 * already succeeded read as a failure. So the body of `run.failed` / `run.aborted` lists the `bash` runs that ended
 * before it stopped: the start of the command and its exit code (0 is a success). Only facts from the run go in;
 * other tools and a command still in flight (no result yet) are left out. The list is cut to the last few lines
 * with a count of the omitted ones. The record is per run and dropped on every ending, like `buffers`.
 *
 * **A failure may be held back (T-1974).** Before a failed run is told, the scheduler is asked whether the occurrence
 * runs once more when the network is back (`holdForRetry`). Then nothing is told now: the second run's result is the
 * occurrence's one message. If there will be no second run, the scheduler has the failure told after all
 * (`deliverHeldFailure`), with the words, header and path it would have had.
 *
 * **A run's files go where its result went (T-1863).** `send_file` in a scheduled run does not send: it attaches the
 * file to the shelf this delivery takes from (`scheduled-result-files.ts`), because only the delivery knows which conversation the result lands in (a
 * deleted topic is routed again, another project's result goes to its topic). Once the body is delivered, each file
 * goes to the first conversation it landed in, in the order attached. A held body keeps them: the port puts their
 * paths on the inbox item, and whoever shows it later sends them (T-1914) — logged as held with the count. A lost
 * body, a job with no origin, or an assembly with no file sender sends none — logged with the count, never silently
 * dropped. A run's files are taken off the shelf on every ending, like `buffers`.
 *
 * **The body says who wrote it (T-2014).** A finished run's answer is the model's Markdown, the port's default. A "did
 * not finish" body is sponge's own and its command lines hold `*` and `_`, so the port is told `plain`. The line for an
 * empty answer goes as an answer: it is fixed copy with no formatting character, so it reads the same either way.
 */
import type { RuntimeEvent } from "../../contracts/runtime-events.js";
import type { CronDeliveryPort, CronDeliveryTarget } from "../../contracts/cron/delivery.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import { projectIdOfSessionKey } from "../../core/routing/session-key.js";
import { sessionKindOf } from "../../core/routing/session-key-view.js";
import { formatLateRunHeaderLine, type LateRun } from "./late-run.js";
import type { Locale } from "../../contracts/config/locale.js";
import type { CronRunDeliveryResult, CronRunFailure, CronRunOutcome } from "./types.js";
import { CRON_LAST_RUN_FIRST_LINE_MAX } from "../../contracts/cron/last-run.js";
import { lastTextOf } from "../../core/text/last-turn-excerpt.js";
import { cronText } from "./cron-text.js";
import { formatModelMoment } from "../../core/time/local-clock.js";
import { processTimeZone } from "../../platform/locale/os-time-zone.js";
import { errorMessage } from "../../contracts/errors.js";
import type { OutgoingFile } from "../../contracts/channels/file-send.js";
import type { ScheduledResultFileShelf } from "./scheduled-result-files.js";
import type { MessageOpResult } from "../../contracts/channels/message-ops.js";
import { CRON_RESULT_RUN_ID_PREFIX } from "../../core/sessions/recorded-line.js";

export type CronJobLookup = {
  id: string;
  name: string;
  origin?: CronDeliveryTarget;
  /** If the job's last accepted fire was a late run, the times of that run (`CronJobState.lastLateRun`). */
  lateRun?: LateRun;
  /** Start of the accepted occurrence whose run this is (`CronJobState.runStartedAtMs`). */
  firedAtMs?: number;
  /** The job's own time zone (recurring jobs only); absent means the process zone. */
  tz?: string;
};

/** The runId prefix of a scheduled result kept in a conversation's transcript (owned by `core/sessions/recorded-line.ts`). */
export { CRON_RESULT_RUN_ID_PREFIX };

export type CronRunDeliveryDeps = {
  /** The display language: the second header line of a late result is written in it. */
  locale: Locale;
  /** `runtime.onEvent` — Returns the unsubscribe function. */
  subscribe: (listener: (event: RuntimeEvent) => void) => () => void;
  port: CronDeliveryPort;
  logger: StructuredLogger;
  /** Finds a job by its run session key (`CronScheduler.getJobBySessionKey`). */
  getJob: (sessionKey: string) => CronJobLookup | undefined;
  /**
   * Called when a cron-session run ends: after the delivery attempt on completion, and
   * immediately on failure or abort (`CronScheduler.settleRun`). It is the signal that keeps
   * a one-shot job from disappearing before delivery.
   *
   * It carries **how** the run ended, because this is the only place that knows: the scheduler sees
   * only that a submission was accepted. A `watch` job moves its cursor on `completed` alone — counting
   * a failed run as success would skip the files written before it, for good.
   *
   * `errorKind` is the kind of model failure a failed run ended on (`RunFailedPayload.errorKind`), passed only when
   * the event carries one.
   */
  onRunSettled?: (
    sessionKey: string,
    outcome: CronRunOutcome,
    firstLine?: string,
    delivery?: CronRunDeliveryResult,
    errorKind?: string,
  ) => void;
  /**
   * Asked before a failed run is told (`CronScheduler.holdForRetry`). `true`: the scheduler has settled the run and
   * keeps its failure, so it is neither told nor passed to `onRunSettled`. If unset, every failure is told at once.
   */
  holdForRetry?: (sessionKey: string, failure: CronRunFailure) => boolean;
  /**
   * Keeps a delivered result in the transcript of the conversation it was posted into, after the work
   * already queued there (`SpongeAgentRuntime.appendAfterSessionWork`). If unset, nothing is kept.
   */
  recordInConversation?: (sessionKey: string, text: string, runId: string) => void;
  /**
   * Sends a scheduled run's attached file into the conversation a landed key names (T-1863). Never rejects. Absent:
   * attached files are not sent, and that is logged.
   */
  sendFile?: (sessionKey: string, file: OutgoingFile) => Promise<MessageOpResult>;
  /** Where `send_file` keeps a scheduled run's files (T-1863). Absent: no run has files. */
  files?: ScheduledResultFileShelf;
  /** The zone of the process, injected so a test can pin it. Absent means the `Intl` default. */
  timeZone?: string;
  nowMs?: () => number;
};

/** First non-empty line, cut to what the last-run record keeps. */
export function firstResultLine(text: string | undefined): string | undefined {
  const line = text
    ?.split("\n")
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  return line === undefined ? undefined : line.slice(0, CRON_LAST_RUN_FIRST_LINE_MAX);
}

/** Stands for the run in the logs of a failure told later: its own id is gone, possibly with the process. */
const HELD_FAILURE_RUN_ID = "held-failure";

/** Most `bash` lines shown in an unfinished body, and how much of a command's first line is kept. */
const FINISHED_BASH_MAX_LINES = 5;
const FINISHED_BASH_COMMAND_MAX = 60;

type FinishedBash = { command: string; exitCode: number };
type BashRecord = { started: Map<string, string>; finished: FinishedBash[] };

/** `bash` on the API providers, `mcp__sponge__bash` on the MCP bridge. */
function isBashToolName(name: string): boolean {
  return name === "bash" || name.endsWith("__bash");
}

/** The first line of a command, cut for display; absent args give an empty string. */
function commandStart(args: unknown): string {
  const command =
    typeof args === "object" && args !== null && "command" in args && typeof args.command === "string"
      ? args.command
      : "";
  const first = command.split("\n").find((l) => l.trim().length > 0)?.trim() ?? "";
  return first.length > FINISHED_BASH_COMMAND_MAX ? `${first.slice(0, FINISHED_BASH_COMMAND_MAX)}…` : first;
}

/** The `exit code: N` line of a bash result (`adapters/tools/bash/shared.ts` formatOutput); undefined if absent. */
function bashExitCode(result: unknown): number | undefined {
  if (typeof result !== "string") return undefined;
  const match = /^exit code: (-?\d+)$/m.exec(result);
  return match?.[1] === undefined ? undefined : Number(match[1]);
}

export class CronRunDelivery {
  /** Per run: its answers whole, and the last turn's text of the latest one. */
  private readonly buffers = new Map<string, { texts: string[]; lastText: string }>();
  /** Per run: `bash` commands by tool-use id, and the ones that ended with their exit codes (see the file header). */
  private readonly bashRuns = new Map<string, BashRecord>();
  private unsubscribe: (() => void) | undefined;

  constructor(private readonly deps: CronRunDeliveryDeps) {}

  /** Starts the subscription. Calling the returned function releases it. */
  start(): () => void {
    this.unsubscribe?.();
    this.unsubscribe = this.deps.subscribe((event) => this.handle(event));
    return () => this.stop();
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.buffers.clear();
    this.bashRuns.clear();
    this.deps.files?.clear();
  }

  private handle(event: RuntimeEvent): void {
    // Only cron-dedicated sessions are handled; channels already render user-conversation runs.
    if (sessionKindOf(event.sessionKey) !== "cron") return;

    switch (event.stream) {
      case "assistant": {
        const buffer = this.buffers.get(event.runId) ?? { texts: [], lastText: "" };
        buffer.texts.push(event.data.text);
        buffer.lastText = lastTextOf(event.data.text, event.data.lastTextStart);
        this.buffers.set(event.runId, buffer);
        return;
      }
      case "tool.start": {
        if (!isBashToolName(event.data.toolName)) return;
        const record = this.bashRuns.get(event.runId) ?? { started: new Map(), finished: [] };
        record.started.set(event.data.toolUseId, commandStart(event.data.args));
        this.bashRuns.set(event.runId, record);
        return;
      }
      case "tool.done": {
        const record = this.bashRuns.get(event.runId);
        const command = record?.started.get(event.data.toolUseId);
        if (record && command !== undefined) {
          record.started.delete(event.data.toolUseId);
          const exitCode = bashExitCode(event.data.result);
          if (exitCode !== undefined) record.finished.push({ command, exitCode });
        }
        return;
      }
      case "run.completed": {
        const buffer = this.buffers.get(event.runId);
        const text = (buffer?.texts ?? []).join("\n\n").trim();
        // The buffer **must** be cleared on all three terminal events; leaving it would leak per run.
        this.buffers.delete(event.runId);
        this.bashRuns.delete(event.runId);
        const sessionKey = event.sessionKey;
        this.deliverThenSettle(sessionKey, event.runId, text, "completed", firstResultLine(buffer?.lastText));
        return;
      }
      case "run.failed": {
        this.buffers.delete(event.runId);
        const sessionKey = event.sessionKey;
        const line = firstResultLine(event.data.message);
        const { errorKind, toolsUsed } = event.data;
        if (this.deps.holdForRetry?.(sessionKey, { firstLine: line, errorKind, toolsUsed })) {
          this.bashRuns.delete(event.runId);
          return;
        }
        const body = this.unfinishedBody(event.runId, line ?? "");
        this.deliverThenSettle(sessionKey, event.runId, body, "failed", line, errorKind);
        return;
      }
      case "run.aborted": {
        this.buffers.delete(event.runId);
        const sessionKey = event.sessionKey;
        const line = firstResultLine(event.data.reason);
        const cron = cronText(this.deps.locale);
        const why = line === "timeout" ? cron.timeoutReason : (line ?? cron.abortedReason);
        this.deliverThenSettle(sessionKey, event.runId, this.unfinishedBody(event.runId, why), "aborted", line);
        return;
      }
      default:
        return;
    }
  }

  /** Tells a failure the scheduler held back and will not follow with a second run (see the header). */
  async deliverHeldFailure(sessionKey: string, firstLine: string | undefined): Promise<void> {
    const runId = HELD_FAILURE_RUN_ID;
    await this.deliver(sessionKey, runId, this.unfinishedBody(runId, firstLine ?? ""), "failed");
  }

  /** The "did not finish" line plus the `bash` runs that ended before it (takes and drops the run's record). */
  private unfinishedBody(runId: string, reason: string): string {
    const cron = cronText(this.deps.locale);
    const finished = this.bashRuns.get(runId)?.finished ?? [];
    this.bashRuns.delete(runId);
    const head = cron.unfinished(reason);
    if (finished.length === 0) return head;
    const shown = finished.slice(-FINISHED_BASH_MAX_LINES);
    const lines = shown.map((r) =>
      r.exitCode === 0 ? cron.finishedBash.ok(r.command) : cron.finishedBash.failed(r.command, String(r.exitCode)),
    );
    const omitted = finished.length - shown.length;
    if (omitted > 0) lines.unshift(cron.finishedBash.omitted(String(omitted)));
    return [head, cron.finishedBash.header, ...lines].join("\n");
  }

  /**
   * Delivers, then hands the scheduler the ending with what became of the delivery (T-1549: a completed run whose
   * result was lost is not recorded as completed). The ending is handed over whatever the delivery did — a throw
   * inside it is logged and the run still settles, so a one-shot job is never left waiting.
   */
  private deliverThenSettle(
    sessionKey: string,
    runId: string,
    body: string,
    ended: CronRunOutcome,
    firstLine: string | undefined,
    errorKind?: string,
  ): void {
    const kind: [errorKind?: string] = errorKind === undefined ? [] : [errorKind];
    const files = this.deps.files?.take(runId) ?? [];
    void this.deliver(sessionKey, runId, body, ended, files).then(
      (delivery) => this.deps.onRunSettled?.(sessionKey, ended, firstLine, delivery, ...kind),
      (error: unknown) => {
        this.deps.logger.warn("cron.run.delivery_error", { runId, sessionKey, error: errorMessage(error) });
        if (errorKind === undefined) this.deps.onRunSettled?.(sessionKey, ended, firstLine);
        else this.deps.onRunSettled?.(sessionKey, ended, firstLine, undefined, errorKind);
      },
    );
  }

  /** `lost` when the result reached no conversation and no inbox; `undefined` otherwise (or when nothing was sent). */
  private async deliver(
    sessionKey: string,
    runId: string,
    text: string,
    ended: CronRunOutcome = "completed",
    files: readonly OutgoingFile[] = [],
  ): Promise<CronRunDeliveryResult | undefined> {
    const job = this.deps.getJob(sessionKey);
    if (!job?.origin) {
      this.filesNotSent(runId, files, "no_origin");
      // A job with no origin, such as a config job: record the fact instead of dropping it silently.
      this.deps.logger.info("cron.run.delivery_skipped", {
        runId,
        sessionKey,
        reason: job ? "origin_absent" : "job_not_found",
      });
      return undefined;
    }
    // T-1221: a run that ended with no text (it only used tools) still tells the owner it ran; silence would read
    // as a schedule that never fired. It goes through the same header, port and inbox fallback as any result.
    if (!text) this.deps.logger.info("cron.run.empty_result", { runId, sessionKey });
    const content = text || cronText(this.deps.locale).emptyResult;

    // The message arrives outside the conversation flow, so the header states which project and schedule
    // produced it: a chat may have moved to another project since the job was made. A late run adds the
    // originally scheduled time on a second line; the same string goes to Telegram, the CLI, and the
    // missed-results inbox alike. On-time runs keep only the first line.
    const projectId = projectIdOfSessionKey(job.origin.sessionKey);
    const title = `⏰ [${projectId}] ${job.name}`;
    const header = job.lateRun ? `${title}\n${formatLateRunHeaderLine(job.lateRun, this.deps.locale)}` : title;
    const body = `${header}\n\n${content}`;
    // The port never rejects (T-1227): a body that reached no conversation is already in the inbox (`held`), and
    // one it could keep nowhere is `lost` and already logged there; this line ties the loss to the run.
    const fields = { runId, jobId: job.id, channelType: job.origin.channelType };
    // A port that breaks its contract and rejects must still not leave an unhandled rejection behind the run.
    // The files go along only when there are any, so a run without files calls the port as it always did.
    const attached = files.length > 0 ? files : undefined;
    const delivery = ended !== "completed"
      ? this.deps.port.deliver(job.origin, body, attached, "plain")
      : attached
        ? this.deps.port.deliver(job.origin, body, attached)
        : this.deps.port.deliver(job.origin, body);
    const outcome = await delivery.catch((error: unknown) => ({ status: "lost" as const, reason: errorMessage(error) }));
    if (outcome.status === "lost") {
      this.deps.logger.warn("cron.run.delivery_failed", { ...fields, reason: outcome.reason, keptInInbox: false });
      this.filesNotSent(runId, files, "lost");
      return "lost";
    }
    const landed = outcome.status === "delivered" ? outcome.landedKeys : [];
    this.deps.logger.info("cron.run.delivered", { ...fields, inConversation: landed.length > 0 });
    for (const key of new Set(landed)) this.recordInConversation(key, job, body, ended);
    await this.sendFiles(runId, landed[0], files, outcome.status);
    return undefined;
  }

  /** The run's files, in order, into the first conversation its result landed in. */
  private async sendFiles(
    runId: string,
    landedKey: string | undefined,
    files: readonly OutgoingFile[],
    status: "delivered" | "held",
  ): Promise<void> {
    if (files.length === 0) return;
    const sendFile = this.deps.sendFile;
    // Held: the inbox item keeps them for whoever shows it (the port put them there), so nothing was dropped.
    if (status === "held") return this.deps.logger.info("cron.delivery.files_held", { runId, count: files.length });
    if (landedKey === undefined) return this.filesNotSent(runId, files, "no_conversation");
    if (!sendFile) return this.filesNotSent(runId, files, "no_sender");
    for (const file of files) {
      const sent = await sendFile(landedKey, file).catch((error: unknown) => ({ ok: false as const, reason: errorMessage(error) }));
      if (!sent.ok) this.deps.logger.warn("cron.delivery.file_failed", { runId, kind: file.kind, reason: sent.reason });
    }
  }

  /** Attached files that will not be sent: the count and why, never their paths. */
  private filesNotSent(runId: string, files: readonly OutgoingFile[], reason: string): void {
    if (files.length === 0) return;
    this.deps.logger.warn("cron.delivery.files_not_sent", { runId, count: files.length, reason });
  }

  /**
   * The header is a factual label (no instruction), so it stays here rather than in the model copy. `ended`
   * is how the run really ended (completed, failed, aborted), so a user asking why it failed finds the
   * answer in the conversation. A completed body still says whether the work itself went well.
   */
  private recordInConversation(sessionKey: string, job: CronJobLookup, body: string, ended: CronRunOutcome): void {
    if (!this.deps.recordInConversation) return;
    const firedAtMs = job.firedAtMs ?? (this.deps.nowMs ?? Date.now)();
    const zone = job.tz ?? processTimeZone(this.deps.timeZone);
    const header = `[Scheduled run result — job ${JSON.stringify(job.name)} (${job.id}), fired ${formatModelMoment(firedAtMs, zone)}, ended: ${ended}]`;
    this.deps.recordInConversation(sessionKey, `${header}\n\n${body}`, `${CRON_RESULT_RUN_ID_PREFIX}${job.id}-${firedAtMs}`);
  }
}

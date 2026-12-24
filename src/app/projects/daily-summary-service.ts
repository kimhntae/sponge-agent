/**
 * app/projects/daily-summary-service.ts
 *
 * Writes daily summaries (`memory/summary/<date>.md`) from the days' logs. It runs as the `daily-summary`
 * system job (`app/system-jobs/jobs/daily-summary.ts`) — every day at 00:05, once for a missed slot, and
 * when context assembly finds yesterday's summary missing. The queue keeps one run at a time and owns the
 * failure backoff; this service keeps no state between runs.
 *
 * Which days: those with a log after the distillation mark, yesterday always, and the six days before yesterday
 * whether distilled or not (the prompt's look-back window), newest first, at most `DAILY_SUMMARY_MAX_DAYS_PER_RUN`
 * model calls per run (`core/projects/daily-summary.ts`). A day already
 * summarized, an empty log, or yesterday's log shorter than the summary cap costs no call — the prompt carries
 * yesterday's short log as it is. An older short day is summarized once, like a long one: the days before
 * yesterday reach the prompt only through their summary's open task lines.
 *
 * The `[note]` lines are taken from the log by the code and appended after the model's task lines
 * (`normalizeDailySummary`); the model is given only the cap left over. A day whose notes alone fill the cap is
 * written without a model call.
 *
 * Same shape as `DistillationService` and for the same reasons: it works outside the run, calls the LLM once
 * per day through `callOneShotLlm` (tools disabled, a raced time limit), scans the output for injection before it can reach the prompt
 * (the summary is injected into the owner's instructions every turn), and writes only through
 * `PersonalLayerWriter`. The executor and the abort signal come with each call — the queue meters the
 * executor and aborts the signal at the job's time limit. The session key follows the project contract
 * (`project:<id>:daily-summary`) so token usage is counted per project.
 *
 * A run stops at the first failed day: failures are mostly the provider's, and the next day would wait out
 * the same timeout. Every failure is logged — a summary that silently never appears would leave the agent
 * on the fallback forever.
 */
import type { AttemptExecutor } from "../../contracts/execution.js";
import { storeSessionKey } from "../../core/routing/session-key.js";
import { localDayKey } from "../../core/projects/daily-log.js";
import {
  buildDailySummaryPrompt,
  dailySummaryCandidateDays,
  dailySummaryNeed,
  dailyNoteLines,
  dailySummaryTaskBudget,
  localDayDate,
  normalizeDailySummary,
  pickDaysToSummarize,
  renderDailySummaryFile,
} from "../../core/projects/daily-summary.js";
import { scanUntrustedContent } from "../../core/security/untrusted-content-scanner.js";
import type { PromptTemplate } from "../../core/text/prompt-template.js";
import type { PersonalLayerWriter } from "../../platform/projects/personal-layer-writer.js";
import type { ProjectStore } from "../../platform/projects/store.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import type { AwakeTimer } from "../../platform/clock/wake-signal.js";
import { callOneShotLlm, type OneShotLlmResult } from "../llm/one-shot-call.js";
import { errorMessage } from "../../contracts/errors.js";

/** One day's log is short next to a weekly rewrite; this leaves room for a slow model. */
const SUMMARY_TIMEOUT_MS = 120_000;
/** Session key rest segment for the summary LLM call. */
const SUMMARY_SESSION_REST = "daily-summary";
const DAY_MS = 24 * 60 * 60 * 1000;

/** `aborted` — the caller's signal fired (the job's time limit, or the Gateway stopping). */
export type DailySummaryFailure = "timeout" | "aborted" | "empty" | "scan" | "error";

/** What one run did. Days are `YYYY-MM-DD`. */
export type DailySummaryRun = {
  /** Days whose summary was written, newest first. */
  readonly written: readonly string[];
  /** Yesterday, when it was skipped without a call because its log is shorter than the summary cap. */
  readonly short: readonly string[];
  /** The day the run stopped at, and why. */
  readonly failed?: { readonly day: string; readonly reason: DailySummaryFailure };
};

export interface DailySummaryServiceDeps {
  store: Pick<ProjectStore, "readDailyLog" | "readDailySummary" | "undistilledLogDates" | "loadManifest">;
  writer: Pick<PersonalLayerWriter, "writeDailySummary">;
  provider: string;
  model: string;
  /** The summary request (`prompts/daily-summary.md`). */
  template: PromptTemplate;
  /** The language to write in, asked on every run — USER.md can change without a restart (`forOwner` of the output-language resolver). */
  outputLanguage: () => string;
  logger: StructuredLogger;
  /** What the model call's time limit counts (T-1515) — the gateway's wake signal. Absent: wall time. */
  timer?: AwakeTimer;
  now?: () => Date;
  /** LLM call limit (ms). Defaults to `SUMMARY_TIMEOUT_MS`; injected by tests. */
  timeoutMs?: number;
}

export type DailySummaryCallOptions = {
  /** The executor for this run's calls (the queue's metered one). */
  readonly executor: AttemptExecutor;
  /** Aborted when the run must stop; checked before each day and passed to each call. */
  readonly signal?: AbortSignal;
};

export class DailySummaryService {
  private readonly deps: DailySummaryServiceDeps;

  constructor(deps: DailySummaryServiceDeps) {
    this.deps = deps;
  }

  /** Writes the summaries this project is missing (see the header for which days). */
  async summarizePending(projectId: string, options: DailySummaryCallOptions): Promise<DailySummaryRun> {
    const { store, logger } = this.deps;
    const now = this.deps.now?.() ?? new Date();
    const manifest = store.loadManifest(projectId);
    if (!manifest.ok) {
      logger.info("project.daily_summary.no_project", { projectId, reason: manifest.reason });
      return { written: [], short: [] };
    }
    const yesterday = localDayKey(new Date(now.getTime() - DAY_MS));
    const candidates = dailySummaryCandidateDays({
      undistilledDays: store.undistilledLogDates(projectId, now, manifest.value.distilledUntil),
      yesterday,
    });
    const logs = new Map<string, string>();
    const needs = candidates.flatMap((day) => {
      const date = localDayDate(day);
      if (!date) return [];
      const log = store.readDailyLog(projectId, date);
      if (log !== undefined) logs.set(day, log.trim());
      const hasSummary = Boolean(store.readDailySummary(projectId, date)?.trim());
      return [{ day, need: dailySummaryNeed({ log, hasSummary, isYesterday: day === yesterday }) }];
    });
    const picked = pickDaysToSummarize(needs);

    const written: string[] = [];
    for (const day of picked.summarize) {
      const failure = options.signal?.aborted ? "aborted" : await this.summarizeDay(projectId, day, logs.get(day) ?? "", options);
      if (failure !== undefined) return { written, short: picked.short, failed: { day, reason: failure } };
      written.push(day);
    }
    return { written, short: picked.short };
  }

  /** One day. Resolves to the failure kind, or undefined when written. */
  private async summarizeDay(
    projectId: string,
    day: string,
    log: string,
    options: DailySummaryCallOptions,
  ): Promise<DailySummaryFailure | undefined> {
    const { writer, logger } = this.deps;
    const date = localDayDate(day)!;
    logger.info("project.daily_summary.started", { projectId, date: day, logChars: log.length });

    const notes = dailyNoteLines(log);
    const taskBudget = dailySummaryTaskBudget(notes);
    let modelText = "";
    // Named on a failure line only when this day called the model: a notes-only day can fail without a call.
    let calledModel: { provider: string; model: string } | undefined;
    if (taskBudget > 0) {
      const prompt = buildDailySummaryPrompt(this.deps.template, {
        log,
        date,
        outputLanguage: this.deps.outputLanguage(),
        maxChars: taskBudget,
      });
      calledModel = { provider: this.deps.provider, model: this.deps.model };
      const output = await this.callLlm(projectId, prompt, options);
      if (output.kind === "failed") {
        logger.warn("project.daily_summary.failed", {
          projectId,
          date: day,
          ...calledModel,
          reason: output.reason,
          ...(output.reason === "error" ? { error: output.errorName, errorKind: output.errorKind } : {}),
        });
        return output.reason;
      }
      if (output.kind === "cut") {
        // A cut summary would be written as the day's record: write nothing, the day is tried again.
        logger.warn("project.daily_summary.failed", { projectId, date: day, ...calledModel, reason: "cut", why: output.why });
        return "error";
      }
      modelText = output.text;
    }
    const normalized = normalizeDailySummary(modelText, notes);
    if (!normalized.ok) {
      logger.warn("project.daily_summary.failed", { projectId, date: day, ...calledModel, reason: "empty" });
      return "empty";
    }
    // The whole body, notes included: the summary reaches the owner's instructions every turn.
    const scan = scanUntrustedContent(normalized.text);
    if (scan.detected) {
      // Only signature IDs are logged, so the suspicious text is not copied into the logs.
      logger.warn("project.daily_summary.failed", {
        projectId,
        date: day,
        ...calledModel,
        reason: "scan",
        signatures: scan.findings.map((f) => f.signatureId),
      });
      return "scan";
    }
    try {
      writer.writeDailySummary(projectId, date, renderDailySummaryFile(date, normalized.text));
    } catch (error) {
      logger.warn("project.daily_summary.failed", {
        projectId,
        date: day,
        ...calledModel,
        reason: "error",
        error: errorMessage(error),
      });
      return "error";
    }
    logger.info("project.daily_summary.written", { projectId, date: day, chars: normalized.text.length, notes: notes.length });
    return undefined;
  }

  private async callLlm(projectId: string, prompt: string, options: DailySummaryCallOptions): Promise<OneShotLlmResult> {
    return await callOneShotLlm({
      executor: options.executor,
      provider: this.deps.provider,
      model: this.deps.model,
      prompt,
      sessionKey: storeSessionKey({ projectId, rest: SUMMARY_SESSION_REST }),
      runIdPrefix: "daily-summary",
      timeoutMs: this.deps.timeoutMs ?? SUMMARY_TIMEOUT_MS,
      ...(this.deps.timer ? { timer: this.deps.timer } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      logger: this.deps.logger,
      logFields: { projectId },
    });
  }
}

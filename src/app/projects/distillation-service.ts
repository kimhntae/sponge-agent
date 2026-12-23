/**
 * app/projects/distillation-service.ts
 *
 * Distillation use case (loop D, P2-A3·A4) — works outside the run, tool, and audience concepts.
 *
 * Cron sessions have low input trust, so the assembly pipeline and personal-layer policy block writes.
 * Distillation must touch that personal layer, so instead of an agent run, this dedicated service
 * reads ProjectStore and writes through the injected `PersonalLayerWriter`. Only the text to distill is passed to the LLM (same pattern
 * as compaction: tools blocked, timeout), and the system prompt does not expose the personal layer.
 * → D16 isolation guarantee intact.
 *
 * **Exact meaning of "outside the audience"** (2026-09-12): this service does not go through
 * `session-executor`; it calls `router.execute` directly. Session assembly (registry, context,
 * audience decision) never happens. So it does not "breach the boundary" but **skips the path
 * that has the boundary**. Still, `sessionKey` must follow the contract (`project:<projectId>:<rest>`) —
 * because the provider uses that value as the token-usage aggregation key (`sessionKey` of
 * `recordTokenUsage`) and as the claudecode MCP and sandbox arguments. The old constant
 * `"distillation"` lumped the distillation cost of all projects into one bucket.
 *
 * **Full rewrite** (2026-10-05): each run reads the backlog as one batch (limit: 28 log days, 60k chars)
 * and calls the LLM **once** for the whole memory.md document. Backlog beyond the limit
 * is picked up by the next run.
 *
 * Safety order: LLM rewrite → keep the existing title line → output validation (4 sections, budget, sharp drop) → injection
 * scan (added lines only) → interest normalization → change summary → snapshot of memory.md
 * (state folder) → change summary file (`memory/distill/`) → atomic replace → watermark advance. If
 * any step before the replace fails, memory.md and the watermark stay unchanged. If only the watermark
 * save fails after the replace, it reports `failed` (memory.md is already updated), and the next run
 * rewrites the same logs and converges to the same document.
 */
import { storeSessionKey } from "../../core/routing/session-key.js";
import type { AttemptExecutor } from "../../contracts/execution.js";
import type { DistillOutcome } from "../../contracts/projects/distill.js";
import type { PersonalLayerWriter } from "../../platform/projects/personal-layer-writer.js";
import type { ProjectStore } from "../../platform/projects/store.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import type { AwakeTimer } from "../../platform/clock/wake-signal.js";
import { callOneShotLlm, type OneShotLlmResult } from "../llm/one-shot-call.js";
import {
  buildRewritePrompt,
  DISTILL_NOTHING_MARKER,
  findInjectedLines,
  INTEREST_TTL_DAYS,
  keepMemoryTitle,
  normalizeInterests,
  renderChangeSummary,
  REWRITE_MAX_LOG_CHARS,
  REWRITE_MAX_LOG_DAYS,
  summarizeMemoryChange,
  validateRewriteOutput,
} from "../../core/projects/distill.js";
import { localDayKey } from "../../core/projects/daily-log.js";
import { scanUntrustedContent } from "../../core/security/untrusted-content-scanner.js";
import type { PromptTemplate } from "../../core/text/prompt-template.js";
import { errorMessage } from "../../contracts/errors.js";
import { projectBudgets } from "../../contracts/projects/manifest.js";

/**
 * Rewriting outputs the whole document, so it takes longer than append (measured: a 6KB document
 * with haiku takes about 60–120 s). This value leaves read and write headroom within the weekly
 * cron job limit (`DISTILL_JOB_TIMEOUT_MS` in system-jobs/jobs/distill.ts). On 2026-10-05 a 120 s limit made a rewrite of the real-usage copy time out.
 */
const DISTILL_TIMEOUT_MS = 240_000;
/** Session key rest segment for the distillation LLM call — `project:<projectId>:distill`. */
const DISTILL_SESSION_REST = "distill";
/** Deleted-line previews attached to tool results and outcomes. The full list is in the summary file. */
const REMOVED_PREVIEW_COUNT = 5;
/** The outcome reason of a failed rewrite call, by kind. */
const LLM_FAILURE_REASON = {
  timeout: "the LLM call timed out",
  aborted: "aborted",
  error: "the LLM call failed",
} as const;

export interface DistillationServiceDeps {
  store: ProjectStore;
  /** memory.md replace and the change summary in `memory/distill/` — the store cannot write either. */
  writer: Pick<PersonalLayerWriter, "replaceFile" | "writeDistillSummary">;
  provider: string;
  model: string;
  /** The rewrite request (`prompts/distill.md`). */
  template: PromptTemplate;
  /** The language to write in, asked on every run — USER.md can change without a restart (`forOwner` of the output-language resolver). */
  outputLanguage: () => string;
  logger: StructuredLogger;
  /** What the model call's time limit counts (T-1515) — the gateway's wake signal. Absent: wall time. */
  timer?: AwakeTimer;
  now?: () => Date;
}

/** One distillation call. The executor comes with each call so the caller can meter it (system job queue). */
export type DistillCallOptions = {
  readonly executor: AttemptExecutor;
  readonly signal?: AbortSignal;
};

export class DistillationService {
  private readonly deps: DistillationServiceDeps;

  constructor(deps: DistillationServiceDeps) {
    this.deps = deps;
  }

  /**
   * Distills one project (one rewrite). Called by the system job queue — its weekly run and the
   * `project_distill` tool's request. The queue keeps it to one run per project at a time, so two
   * callers cannot distill the same logs twice and race on the watermark.
   */
  async distillProject(projectId: string, options: DistillCallOptions): Promise<DistillOutcome> {
    const { executor, signal } = options;
    const { store, writer, logger } = this.deps;
    const now = this.deps.now?.() ?? new Date();
    /**
     * Today's date (YYYY-MM-DD) in local time, on the same basis as the daily log file name.
     * It is the reference date for an interest's "last mentioned" value.
     */
    const today = localDayKey(now);

    const manifestResult = store.loadManifest(projectId);
    if (!manifestResult.ok) {
      logger.warn("project.distill.no_manifest", { projectId, reason: manifestResult.reason });
      return { status: "no_project" };
    }
    const manifest = manifestResult.value;
    const from = manifest.distilledUntil;
    const base = { ...(from !== undefined ? { distilledFrom: from } : {}) };
    const fail = (phase: string, reason: string, extra: Record<string, unknown> = {}): DistillOutcome => {
      logger.warn("project.distill.failed", { projectId, phase, reason, ...extra });
      return {
        status: "failed",
        ...base,
        ...(manifest.distilledUntil !== undefined ? { distilledUntil: manifest.distilledUntil } : {}),
        reason,
      };
    };

    // A canceled call does not start.
    if (signal?.aborted) return fail("aborted", "aborted");

    const chunk = store.readUndistilledLogChunk(
      projectId,
      now,
      manifest.distilledUntil,
      REWRITE_MAX_LOG_DAYS,
      REWRITE_MAX_LOG_CHARS,
    );
    if (!chunk) {
      logger.info("project.distill.nothing", { projectId });
      return {
        status: "nothing",
        ...base,
        ...(manifest.distilledUntil !== undefined ? { distilledUntil: manifest.distilledUntil } : {}),
      }; // no-op — watermark unchanged, LLM not called
    }
    logger.info("project.distill.started", {
      projectId,
      watermark: from ?? null,
      chunkStart: chunk.chunkStart,
      chunkEnd: chunk.chunkEnd,
      logFiles: chunk.fileCount,
      logChars: chunk.logs.length,
    });

    const currentMemory = store.readProjectFile(projectId, "memory.md") ?? "";
    const budget = projectBudgets(manifest).memoryMd;

    // 1) LLM rewrite — if it fails, nothing changes.
    const reply = await this.callLlm(
      executor,
      projectId,
      buildRewritePrompt(this.deps.template, {
        currentMemory,
        dailyLogs: chunk.logs,
        today,
        budgetChars: budget,
        interestTtlDays: INTEREST_TTL_DAYS,
        outputLanguage: this.deps.outputLanguage(),
      }),
      signal,
    );
    if (reply.kind === "failed") return fail("llm", LLM_FAILURE_REASON[reply.reason]);
    // A rewrite that stopped early can still pass validation with its last section cut mid-way.
    if (reply.kind === "cut") return fail("llm", `the LLM answer was cut off (${reply.why})`);
    // The file's title line is kept by code, not by the model (T-1447); the NOTHING marker stays bare.
    const text =
      reply.text.trim() === DISTILL_NOTHING_MARKER ? reply.text : keepMemoryTitle(currentMemory, reply.text);

    // 2) Validation — empty output, 4 sections, budget, sharp drop
    const validation = validateRewriteOutput(text, { currentMemory, budgetChars: budget });
    if (!validation.ok) return fail("validate", `validation failed: ${validation.reason}`);

    let nextMemory = currentMemory;
    let memoryChange: DistillOutcome["memoryChange"];
    if (!validation.nothing) {
      // 3) Injection scan — only lines added to the new document. Not skipped even for a migration.
      const flagged = findInjectedLines(currentMemory, text).flatMap((line) => {
        const scan = scanUntrustedContent(line);
        return scan.detected ? scan.findings.map((f) => f.signatureId) : [];
      });
      if (flagged.length > 0) {
        // The full line text is not logged — only signature IDs, so the poisoned text is not copied
        // into logs.
        return fail("scan", "refused by the injection scan — a suspicious pattern was found in a new item", {
          signatures: [...new Set(flagged)],
          hits: flagged.length,
        });
      }

      // 4) Interest normalization (date correction, expiry removal) → change summary
      nextMemory = `${normalizeInterests(text.trim(), today, INTEREST_TTL_DAYS)}\n`;
      const change = summarizeMemoryChange(currentMemory, nextMemory);
      const changed = nextMemory.trim() !== currentMemory.trim();
      let summaryPath: string | undefined;
      if (changed) {
        // 5) Snapshot (state folder) → change summary (memory/distill/) → atomic replace. If it fails up to here,
        //    memory.md stays as is.
        const stamp = String(now.getTime());
        try {
          const snapshot = store.snapshotFile(projectId, "memory.md", `distill-${stamp}`);
          summaryPath = writer.writeDistillSummary(
            projectId,
            now,
            renderChangeSummary({
              at: now.toISOString(),
              change,
              migration: validation.migration,
              snapshot,
            }),
          );
          writer.replaceFile(projectId, "memory.md", nextMemory, "distillation");
        } catch (err) {
          return fail("write", `the snapshot-and-replace step failed: ${errorMessage(err)}`);
        }
      } else {
        nextMemory = currentMemory;
      }
      memoryChange = {
        added: changed ? change.added.length : 0,
        removed: changed ? change.removed.length : 0,
        ...(changed && change.removed.length > 0
          ? { removedPreview: change.removed.slice(0, REMOVED_PREVIEW_COUNT) }
          : {}),
        ...(summaryPath !== undefined ? { summaryPath } : {}),
        ...(validation.migration ? { migration: true } : {}),
      };
    } else {
      logger.info("project.distill.no_new_memory", { projectId });
    }

    // 6) Watermark advance — after the replace; on failure the document is updated but the watermark is not.
    // Re-read inside `updateManifest`: the manifest read at the start is stale after the model call, and
    // saving it would undo grants added or revoked meanwhile (T-1206).
    const saved = store.updateManifest(projectId, (latest) => ({ ...latest, distilledUntil: chunk.chunkEnd }));
    if (!saved.ok) {
      return fail(
        "watermark",
        `saving the watermark failed (memory.md is already updated — the next run reflects the same logs again): ${saved.reason}`,
      );
    }

    logger.info("project.distill.completed", {
      projectId,
      logFiles: chunk.fileCount,
      memoryBefore: currentMemory.length,
      memoryAfter: nextMemory.length,
      added: memoryChange?.added ?? 0,
      removed: memoryChange?.removed ?? 0,
      summaryPath: memoryChange?.summaryPath ?? null,
      migration: memoryChange?.migration ?? false,
      distilledUntil: chunk.chunkEnd,
    });
    return {
      status: "advanced",
      ...base,
      distilledUntil: chunk.chunkEnd,
      firstLogDate: chunk.chunkStart,
      logFiles: chunk.fileCount,
      ...(memoryChange ? { memoryChange } : {}),
    };
  }

  /**
   * The rewrite call (`callOneShotLlm`: tools off, a raced time limit). A failure is logged with its kind.
   *
   * `projectId` is passed to attribute the session key to the project, so usage aggregation
   * is split per project (see the header comment).
   */
  private async callLlm(
    executor: AttemptExecutor,
    projectId: string,
    prompt: string,
    signal?: AbortSignal,
  ): Promise<OneShotLlmResult> {
    const result = await callOneShotLlm({
      executor,
      provider: this.deps.provider,
      model: this.deps.model,
      prompt,
      sessionKey: storeSessionKey({ projectId, rest: DISTILL_SESSION_REST }),
      runIdPrefix: "distill",
      timeoutMs: DISTILL_TIMEOUT_MS,
      ...(this.deps.timer ? { timer: this.deps.timer } : {}),
      ...(signal !== undefined ? { signal } : {}),
      logger: this.deps.logger,
      logFields: { projectId },
    });
    if (result.kind === "failed") {
      this.deps.logger.warn("project.distill.llm_error", {
        projectId,
        provider: this.deps.provider,
        model: this.deps.model,
        reason: result.reason,
        ...(result.reason === "error" ? { error: result.errorName, errorKind: result.errorKind } : {}),
      });
    }
    if (result.kind === "cut") {
      const { provider, model } = this.deps;
      this.deps.logger.warn("project.distill.llm_error", { projectId, provider, model, reason: "cut", why: result.why });
    }
    return result;
  }
}

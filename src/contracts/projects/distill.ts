/**
 * contracts/projects/distill.ts
 *
 * Execution contract for project distillation (daily logs → memory.md, watermark `distilledUntil` advanced).
 *
 * Distillation **rewrites the whole memory.md** (not an append). One run reads pending logs as one batch
 * and calls the LLM once. Input is capped (`core/projects/distill.ts`); the next run picks up the rest.
 *
 * Distillation has two callers: the weekly maintenance job and the agent tool (`project_distill`). The result
 * must be returned as a value rather than a log, so the tool can say "organized" **based on facts**.
 * (A defect where the agent only moved files and said "organized" was caused by a result-less description.)
 */
import { Type } from "@sinclair/typebox";
import { parserFor } from "../parse.js";

export type DistillStatus =
  /** Watermark advanced. */
  | "advanced"
  /** No logs to distill — watermark unchanged. */
  | "nothing"
  /** The run failed or was aborted — the watermark is unchanged. */
  | "failed"
  | "no_project"
  /** Assembly state in which the distillation service is not yet connected. */
  | "unavailable";

export type DistillOutcome = {
  readonly status: DistillStatus;
  /** Watermark **before** this run started (undefined if none). */
  readonly distilledFrom?: string;
  /** Watermark **after** the run — on failure or nothing to do, the unchanged prior watermark. */
  readonly distilledUntil?: string;
  /**
   * **The first date and file count of the daily logs this run actually read**.
   * `distilledFrom` is only the prior watermark, not the range read. Use this to tell the user
   * what was organized.
   */
  readonly firstLogDate?: string;
  readonly logFiles?: number;
  /** Human-readable reason for `failed`. */
  readonly reason?: string;
  /** How memory.md changed on `advanced` — the source of the change summary shown to the user. */
  readonly memoryChange?: MemoryChangeSummary;
};

/** Change summary of one distillation to memory.md (line-based diff).
 * A modification counts as a deletion plus an addition. */
export type MemoryChangeSummary = {
  readonly added: number;
  readonly removed: number;
  /** Preview of removed lines (the first few). The full list is in the `summaryPath` file. */
  readonly removedPreview?: readonly string[];
  /** Path of the change summary file under `memory/distill/` — absent if the content did not change. */
  readonly summaryPath?: string;
  /** Whether this was the **first rewrite** (reclassification) of a memory.md lacking fixed four sections. */
  readonly migration?: boolean;
};

export interface ProjectDistillPort {
  /** If `signal` is aborted, the next chunk is not started and the in-flight LLM call is cut off. */
  distill(projectId: string, options?: { signal?: AbortSignal }): Promise<DistillOutcome>;
}

/** `project_distill` input — none. The project is derived from the session key;
 * the model cannot specify it. */
export const ProjectDistillInputSchema = Type.Object({}, { additionalProperties: false });
export const parseProjectDistillInput = parserFor(ProjectDistillInputSchema);

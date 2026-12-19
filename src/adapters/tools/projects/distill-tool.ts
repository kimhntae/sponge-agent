/**
 * adapters/tools/projects/distill-tool.ts
 *
 * `project_distill` — the tool the agent uses to run an **actual distillation** when asked to
 * tidy the daily logs.
 *
 * Without this tool, the agent moved the logs to `archive/` with file tools and reported the cleanup
 * as complete. The distilled-until date (`distilledUntil`) stayed the same, so the next run still
 * raised a cleanup-needed signal.
 *
 * **Result sentences are fixed per status.** The completion wording is emitted only for `advanced`
 * and `nothing`. Failed and unconnected states are worded so they do not claim completion. A request made
 * while the same project's distillation is already running joins that run and reports its outcome
 * (the system job queue), so there is no "in progress" result.
 * If the model repeats these sentences verbatim, a false completion report becomes structurally impossible.
 *
 * The project is **derived from the session key** (not a model argument), so the personal layer of another
 * project cannot be distilled. Whether the tool is exposed (`live-owner` only) is decided by
 * `session-executor.ts`.
 */
import { MODEL_COPY } from "../../../contracts/model-copy/catalog.js";
import type { Tool } from "../../../contracts/tools/registry.js";
import { defineTool, implementTool, toolFailure } from "../define-tool.js";
import {
  ProjectDistillInputSchema,
  type DistillOutcome,
  type ProjectDistillPort,
} from "../../../contracts/projects/distill.js";
import { parseProjectSessionKey } from "../../../core/routing/session-key-utils.js";
import { fillTemplate } from "../../../core/text/template.js";
import { errorMessage } from "../../../contracts/errors.js";

export const PROJECT_DISTILL_TOOL_NAME = "project_distill";

export const PROJECT_DISTILL_TOOL = defineTool(PROJECT_DISTILL_TOOL_NAME, MODEL_COPY.tools.project_distill, ProjectDistillInputSchema, {
  mutates: true,
  shapesLaterSessions: true,
  schedules: false,
  readsOwnerRecords: false,
  administersProjects: false,
  opensSites: false,
  ingestsExternal: false,
  declaresPaths: false,
  probeRunsReal: false,
  sendsFiles: false,
  onlyOnChannel: null,
});

export type ProjectDistillToolDeps = {
  readonly port: ProjectDistillPort;
  /**
   * sessionKey of the current run context, the source the project is derived from.
   * Injected as a closure by session-executor.
   */
  readonly getSessionKey: () => string;
};

export function createProjectDistillTool(deps: ProjectDistillToolDeps): Tool {
  return implementTool(PROJECT_DISTILL_TOOL, {
    async execute(_input, signal): Promise<unknown> {
      // If it is not a project key, never falls back to the default project: running nothing beats
      // distilling the wrong one.
      const projectId = parseProjectSessionKey(deps.getSessionKey())?.projectId;
      if (!projectId) throw toolFailure(describeOutcome({ status: "no_project" }));
      let outcome: DistillOutcome;
      try {
        outcome = await deps.port.distill(projectId, { signal });
      } catch (err) {
        // Rethrown with the tool's own sentence: the raw exception would leave out "do not say it is done".
        const detail = errorMessage(err);
        throw toolFailure(fillTemplate(MODEL_COPY.results.distill.errorThrown, { detail }));
      }
      const sentence = describeOutcome(outcome);
      if (!tidied(outcome)) throw toolFailure(sentence);
      return sentence;
    },
  });
}

/** Only these two outcomes carry the completion wording; every other one is a failed call (T-1255). */
function tidied(outcome: DistillOutcome): boolean {
  return (outcome.status === "advanced" && Boolean(outcome.distilledUntil)) || outcome.status === "nothing";
}

const PREVIEW_ITEMS = 5;
const PREVIEW_CHARS = 80;

/**
 * Collapses to one line and truncates long text, so the tool result format
 * does not break on deleted items.
 */
function previewLine(line: string): string {
  const oneLine = line.replace(/\s+/g, " ").trim();
  return oneLine.length <= PREVIEW_CHARS ? oneLine : `${oneLine.slice(0, PREVIEW_CHARS - 1)}…`;
}

/**
 * Summary of memory.md changes, attached only to `advanced`.
 * Empty string when there is no change info (older form).
 */
function describeMemoryChange(outcome: DistillOutcome): string {
  const change = outcome.memoryChange;
  if (!change) return "";
  const lines = [
    fillTemplate(MODEL_COPY.results.distill.memoryChanges, { added: change.added, removed: change.removed }),
  ];
  if (change.migration) lines.push(MODEL_COPY.results.distill.memoryMigration);
  const preview = (change.removedPreview ?? []).slice(0, PREVIEW_ITEMS).map(previewLine);
  if (preview.length > 0) {
    const rest = change.removed - preview.length;
    lines.push(
      fillTemplate(MODEL_COPY.results.distill.removedItems, {
        items: preview.map((p) => `"${p}"`).join(", "),
        rest: rest > 0 ? fillTemplate(MODEL_COPY.results.distill.removedMore, { count: rest }) : "",
      }),
    );
  }
  if (change.summaryPath) lines.push(fillTemplate(MODEL_COPY.results.distill.summaryFile, { path: change.summaryPath }));
  return lines.join("");
}

/**
 * Maps the outcome to the sentence returned to the model. The completion wording
 * appears only for `advanced` and `nothing` (contract, PD-07).
 */
export function describeOutcome(outcome: DistillOutcome): string {
  switch (outcome.status) {
    case "advanced": {
      // No completion wording without a date: if the result looks wrong, report an abnormal state.
      if (!outcome.distilledUntil) {
        return MODEL_COPY.results.distill.noDate;
      }
      // The previous watermark is not the range read, so report the range and count actually read.
      const read =
        outcome.firstLogDate !== undefined && outcome.logFiles !== undefined
          ? fillTemplate(MODEL_COPY.results.distill.readRange, {
              range:
                outcome.firstLogDate === outcome.distilledUntil
                  ? outcome.firstLogDate
                  : `${outcome.firstLogDate}~${outcome.distilledUntil}`,
              count: outcome.logFiles,
            })
          : MODEL_COPY.results.distill.readPlain;
      return fillTemplate(MODEL_COPY.results.distill.advanced, {
        read,
        distilledUntil: outcome.distilledUntil,
        memoryChange: describeMemoryChange(outcome),
      });
    }
    case "nothing":
      return MODEL_COPY.results.distill.nothing;
    case "failed": {
      const kept = outcome.distilledUntil
        ? fillTemplate(MODEL_COPY.results.distill.failedKept, { distilledUntil: outcome.distilledUntil })
        : "";
      const reason = outcome.reason
        ? fillTemplate(MODEL_COPY.results.distill.failedReason, { reason: outcome.reason })
        : "";
      return fillTemplate(MODEL_COPY.results.distill.failed, { reason, kept });
    }
    case "no_project":
      return MODEL_COPY.results.distill.noProject;
    case "unavailable":
      return MODEL_COPY.results.distill.unavailable;
  }
}

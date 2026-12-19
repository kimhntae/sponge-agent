/**
 * app/projects/structure-proposer.ts
 *
 * One round of the weekly structure review for one project (spec WM-04): survey → facts → (model)
 * → checks → the stored proposal → one notice. It runs as its own system job, ordered after the
 * distillation job of the same week, so the mentions it reads in `memory.md` are the ones distillation
 * just wrote (`app/system-jobs/jobs/structure-review.ts`).
 *
 * **A round never changes the project folder.** This class is given no way to: it receives a
 * survey function that only reads, and a store that writes outside the folder. There is no mover
 * here and no file tool — the model call has tools disabled. Whatever the model answers, the most
 * that happens is that a proposal is stored for the user to look at.
 *
 * What a round does with each outcome:
 *
 * | outcome | waiting proposal | `lastReviewedAt` | notice | `review` returns |
 * |---|---|---|---|---|
 * | the held names are unknown (the record cannot be used or written) — skipped before the survey | kept | unchanged | — | `failed` |
 * | the survey could not be taken | kept | unchanged | — | `failed` |
 * | the folder is over the entry cap | discarded | set | — | `nothing` |
 * | no facts | discarded | set | — | `nothing` |
 * | the model call failed, timed out, was aborted or cut | replaced by the held moves alone, if any | **unchanged** | — | `failed` (the queue retries) |
 * | the answer is not a plan, no held moves | discarded | set | — | `nothing` |
 * | the answer is not a plan, held moves exist | replaced by the held moves alone | set | once | `proposed` |
 * | nothing survives the checks | discarded | set | — | `nothing` |
 * | the proposal could not be stored | discarded | unchanged | — | `failed` |
 * | a plan survives | replaced | set | once | `proposed` |
 *
 * **Held skeleton names come first, and not from the model.** When the project's user holds a name a later
 * template version made skeleton (`core/projects/skeleton-names.ts`), the round puts one `move` per held entry at
 * the top of the plan, to the destination the rule computes — the same folder gives the same plan. The survey
 * walks into those entries so their fingerprint is real, a model operation that takes one as its source is
 * dropped, and a round with held names but no other fact proposes the moves without calling the model.
 * A model answer that is not a plan counts as zero model proposals: the held moves are proposed at once, like an
 * empty plan, because the model has answered and nothing retries the round.
 * A round whose model call gives no answer still stores those moves, checked the same way: they do not depend on
 * the model, so waiting for the retry would only delay them. That round still ends `failed` — no notice and no
 * `lastReviewedAt` — so the queue retries it, and the retry replaces the plan with the same moves plus the model's
 * and announces it once.
 *
 * Once a round has surveyed the folder, last week's proposal is built on facts that are a week old,
 * so it is discarded whatever follows.
 *
 * `review` never rejects — it answers with how the round ended, which the system job queue records.
 * The executor comes with each call so the queue can meter it.
 * Logs carry event names and counts only — never a path or a reason sentence.
 */
import type { AttemptExecutor } from "../../contracts/execution.js";
import { parseStructurePlanDraftOps, type StructureOpDraft } from "../../contracts/projects/structure-review.js";
import { storeSessionKey } from "../../core/routing/session-key.js";
import {
  buildStructureReviewPrompt,
  extractStructurePlanJson,
  type StructureReviewTemplate,
} from "../../core/projects/structure-review-prompt.js";
import {
  deriveReviewFacts,
  hasReviewFacts,
  isReviewablePath,
  pathKey,
  validateStructurePlan,
  type HomeSurvey,
  type ReviewDocs,
  type ReviewFacts,
} from "../../core/projects/structure-review.js";
import { heldEntryMoves } from "../../core/projects/skeleton-names.js";
import { scanUntrustedContent } from "../../core/security/untrusted-content-scanner.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import type { AwakeTimer } from "../../platform/clock/wake-signal.js";
import { callOneShotLlm } from "../llm/one-shot-call.js";
import type { StructureReviewStore } from "../../platform/projects/structure-review-store.js";

/** How long the model may take. Past it the round ends without a proposal. */
export const STRUCTURE_REVIEW_LLM_TIMEOUT_MS = 120_000;

export interface StructureProposerDeps {
  readonly store: Pick<StructureReviewStore, "writeState" | "writeProposal" | "deleteProposal">;
  /** Lists the project folder, walking into the held entries too. Read-only. */
  readonly survey: (projectId: string, held: readonly string[]) => HomeSurvey;
  /**
   * The skeleton names the project's user holds (`SkeletonNames.held`), or `undefined` when the record cannot be
   * used or written — then the round is skipped: a held document is the user's, and without the names any of them
   * may be, so none is read into the prompt (T-1719). An IO error is thrown and fails the round. Absent: none.
   */
  readonly heldNames?: (projectId: string) => readonly string[] | undefined;
  /** The reason shown for a held-name move, in the display language. */
  readonly heldMoveReason?: string;
  /**
   * Bodies of the four project documents, read after distillation. A document whose name the user holds is not
   * sponge's and is left out (its feature is off in that project).
   */
  readonly readDocs: (projectId: string, held: readonly string[]) => ReviewDocs;
  readonly provider: string;
  readonly model: string;
  readonly template: StructureReviewTemplate;
  /** The language of the plan's reasons and table purposes, asked on every review (`forOwner` of the output-language resolver). */
  readonly outputLanguage: () => string;
  /** Tells the user a proposal is waiting. A failure here does not undo the stored proposal. */
  readonly notify: (projectId: string, count: number) => void | Promise<void>;
  readonly now: () => Date;
  readonly logger: StructuredLogger;
  /** What the model call's time limit counts (T-1515) — the gateway's wake signal. Absent: wall time. */
  readonly timer?: AwakeTimer;
  readonly timeoutMs?: number;
}

/** How one round ended (see the table above). */
export type StructureReviewRound = "proposed" | "nothing" | "failed";

export type StructureReviewCallOptions = {
  readonly executor: AttemptExecutor;
  /** Aborting it ends the round like a model failure. */
  readonly signal?: AbortSignal;
};

export class StructureProposer {
  constructor(private readonly deps: StructureProposerDeps) {}

  async review(projectId: string, options: StructureReviewCallOptions): Promise<StructureReviewRound> {
    try {
      return await this.round(projectId, options);
    } catch (error) {
      this.deps.logger.warn("project.structure_review.failed", {
        projectId,
        error: error instanceof Error ? error.name : "unknown",
      });
      return "failed";
    }
  }

  private async round(projectId: string, options: StructureReviewCallOptions): Promise<StructureReviewRound> {
    const { store, logger } = this.deps;
    const reviewed = (): void => {
      store.writeState(projectId, { version: 1, lastReviewedAt: this.deps.now().toISOString() });
    };

    const held = this.deps.heldNames ? this.deps.heldNames(projectId) : [];
    if (held === undefined) {
      // Which names are the user's is unknown, so any document may be theirs: nothing is read or sent to the model.
      logger.warn("project.structure_review.skipped_held_unknown", { projectId });
      return "failed";
    }
    const survey = this.deps.survey(projectId, held);
    store.deleteProposal(projectId);
    if (survey.truncated) {
      logger.info("project.structure_review.skipped_large", { projectId, entries: survey.entries.length });
      reviewed();
      return "nothing";
    }
    const docs = this.deps.readDocs(projectId, held);
    const facts = deriveReviewFacts(survey, docs, this.deps.now().getTime());
    const heldMoves = heldEntryMoves(held, survey, this.deps.heldMoveReason ?? "");
    if (!hasReviewFacts(facts)) {
      if (heldMoves.length > 0) {
        return this.propose(projectId, heldMoves, { survey, facts, docs, held, reviewed, offered: heldMoves.length, truncated: false });
      }
      logger.info("project.structure_review.nothing", { projectId });
      reviewed();
      return "nothing";
    }
    logger.info("project.structure_review.surveyed", {
      projectId,
      entries: survey.entries.length,
      stale: facts.staleFiles.length,
      unlisted: facts.unlistedFolders.length,
      missing: facts.missingFolders.length,
      stray: facts.strayFiles.length,
    });

    const prompt = buildStructureReviewPrompt(this.deps.template, {
      facts,
      structure: docs.structure,
      paths: survey.entries.filter((entry) => isReviewablePath(entry.path)).map((entry) => entry.path),
      outputLanguage: this.deps.outputLanguage(),
    });
    const reply = await this.callModel(projectId, prompt, options);
    if (reply === undefined) {
      this.keepHeldMoves(projectId, heldMoves, survey, facts, docs.structure, held);
      return "failed";
    }

    const parsed = parseStructurePlanDraftOps(extractStructurePlanJson(reply));
    if (!parsed.ok) {
      logger.info("project.structure_review.plan_invalid", { projectId, reason: "parse" });
      if (heldMoves.length > 0) {
        // The model answered, so nothing retries this round: treat the answer as zero model proposals and
        // propose the held moves now, the same as when the model returns an empty plan.
        return this.propose(projectId, heldMoves, { survey, facts, docs, held, reviewed, offered: heldMoves.length, truncated: false });
      }
      reviewed();
      return "nothing";
    }
    if (parsed.value.ops.length === 0 && parsed.value.dropped === 0 && heldMoves.length === 0) {
      // The model looked at the facts and proposed nothing.
      logger.info("project.structure_review.nothing", { projectId });
      reviewed();
      return "nothing";
    }
    const heldKeys = new Set(held.map(pathKey));
    const clean = parsed.value.ops.filter(
      (op) => !carriesInjection(op) && !(op.kind === "move" && heldKeys.has(pathKey(op.from))),
    );
    return this.propose(projectId, [...heldMoves, ...clean], {
      survey,
      facts,
      docs,
      held,
      reviewed,
      offered: heldMoves.length + parsed.value.ops.length + parsed.value.dropped,
      truncated: parsed.value.truncated,
    });
  }

  /** Checks the plan, stores what survives and announces it once. `offered` counts every operation put forward. */
  private async propose(
    projectId: string,
    drafts: readonly StructureOpDraft[],
    round: {
      readonly survey: HomeSurvey;
      readonly facts: ReviewFacts;
      readonly docs: ReviewDocs;
      readonly held: readonly string[];
      readonly reviewed: () => void;
      readonly offered: number;
      readonly truncated: boolean;
    },
  ): Promise<StructureReviewRound> {
    const { store, logger } = this.deps;
    const { survey, facts, docs, held, reviewed } = round;
    const { ops } = validateStructurePlan(drafts, survey, facts, docs.structure, held);
    if (ops.length === 0) {
      logger.info("project.structure_review.plan_invalid", { projectId, reason: "no_valid_operation" });
      reviewed();
      return "nothing";
    }
    if (!store.writeProposal(projectId, { version: 1, createdAt: this.deps.now().toISOString(), ops })) return "failed";
    reviewed();
    logger.info("project.structure_review.proposed", {
      projectId,
      ops: ops.length,
      dropped: round.offered - ops.length,
      truncated: round.truncated,
    });
    try {
      await this.deps.notify(projectId, ops.length);
    } catch (error) {
      logger.warn("project.structure_review.notify_failed", {
        projectId,
        error: error instanceof Error ? error.name : "unknown",
      });
    }
    return "proposed";
  }

  /**
   * Stores the held moves alone after a model call gave no answer. Nothing is announced and the review time is not
   * set: the round failed, and the retry proposes the whole plan.
   */
  private keepHeldMoves(
    projectId: string,
    heldMoves: readonly StructureOpDraft[],
    survey: HomeSurvey,
    facts: ReviewFacts,
    structure: string | undefined,
    held: readonly string[],
  ): void {
    if (heldMoves.length === 0) return;
    const { ops } = validateStructurePlan(heldMoves, survey, facts, structure, held);
    if (ops.length === 0) return;
    if (!this.deps.store.writeProposal(projectId, { version: 1, createdAt: this.deps.now().toISOString(), ops })) return;
    this.deps.logger.info("project.structure_review.held_kept", { projectId, ops: ops.length });
  }

  /** The model's reply, or `undefined` when the call failed, ran out of time or was aborted (logged). */
  private async callModel(
    projectId: string,
    prompt: string,
    options: StructureReviewCallOptions,
  ): Promise<string | undefined> {
    const result = await callOneShotLlm({
      executor: options.executor,
      provider: this.deps.provider,
      model: this.deps.model,
      prompt,
      sessionKey: storeSessionKey({ projectId, rest: "structure-review" }),
      runIdPrefix: "structure-review",
      timeoutMs: this.deps.timeoutMs ?? STRUCTURE_REVIEW_LLM_TIMEOUT_MS,
      ...(this.deps.timer ? { timer: this.deps.timer } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      logger: this.deps.logger,
      logFields: { projectId },
      lateFailureEvent: "project.structure_review.llm_late_failure",
    });
    if (result.kind === "ok") return result.text;
    if (result.kind === "cut") {
      // A review that stopped early may have lost proposals or half-written one: use none of it.
      this.deps.logger.warn("project.structure_review.llm_failed", { projectId, reason: "cut", why: result.why });
      return undefined;
    }
    this.deps.logger.warn("project.structure_review.llm_failed", {
      projectId,
      reason: result.reason,
      ...(result.reason === "error" ? { error: result.errorName, errorKind: result.errorKind } : {}),
    });
    return undefined;
  }
}

/** Whether a text the model wrote for the user and for `STRUCTURE.md` carries an injected instruction. */
function carriesInjection(op: StructureOpDraft): boolean {
  const text = op.kind === "structureRow" ? `${op.reason}\n${op.purpose ?? ""}` : op.reason;
  const scan = scanUntrustedContent(text);
  return scan.detected && scan.severity === "high";
}

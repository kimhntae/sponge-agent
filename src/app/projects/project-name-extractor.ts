/**
 * app/projects/project-name-extractor.ts
 *
 * The model call behind `ProjectNameExtractor` (T-817): one call with no tools (`callOneShotLlm`) that reads
 * the name of the project the owner asks for out of one message. The owner is waiting in the chat, so the
 * call has a time limit of its own; past it the surface asks in general terms instead.
 *
 * - **Never rejects**: every failure (time limit, abort, provider error) is a `failed` result, logged here
 *   with its kind. The surface falls back to the question without a name.
 * - **Billed to the default project** under a key of its own: no project exists yet for this message.
 * - **Logs carry the outcome, never the message or the name** (A-06: a project name is user text).
 *
 * Prompt building is in `core/projects/project-name-extract.ts`; the answer is read in
 * `contracts/projects/project-name.ts`.
 */
import type { AttemptExecutor } from "../../contracts/execution.js";
import { parseProjectNameAnswer, type ProjectNameExtraction, type ProjectNameExtractor } from "../../contracts/projects/project-name.js";
import {
  buildProjectNameExtractPrompt,
  messageBreaksFence,
  type ProjectNameExtractTemplate,
} from "../../core/projects/project-name-extract.js";
import { DEFAULT_PROJECT_ID, storeSessionKey } from "../../core/routing/session-key.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import type { AwakeTimer } from "../../platform/clock/wake-signal.js";
import { callOneShotLlm } from "../llm/one-shot-call.js";

/** Rest of the call's key, under the default project. */
const EXTRACT_SESSION_REST = "project-name-extract";
/** How long the owner waits for the name before the general question is asked instead. */
export const PROJECT_NAME_EXTRACT_TIMEOUT_MS = 10_000;

export interface LlmProjectNameExtractorDeps {
  readonly executor: AttemptExecutor;
  readonly provider: string;
  readonly model: string;
  readonly template: ProjectNameExtractTemplate;
  readonly logger: StructuredLogger;
  /** What the model call's time limit counts (T-1515) — the gateway's wake signal. Absent: wall time. */
  readonly timer?: AwakeTimer;
  /** Defaults to `PROJECT_NAME_EXTRACT_TIMEOUT_MS`. */
  readonly timeoutMs?: number;
}

export class LlmProjectNameExtractor implements ProjectNameExtractor {
  constructor(private readonly deps: LlmProjectNameExtractorDeps) {}

  async extract(message: string, signal?: AbortSignal): Promise<ProjectNameExtraction> {
    const { logger } = this.deps;
    if (messageBreaksFence(message)) {
      logger.info("project_name.extract.result", { outcome: "none", reason: "fence" });
      return { kind: "none" };
    }
    const result = await callOneShotLlm({
      executor: this.deps.executor,
      provider: this.deps.provider,
      model: this.deps.model,
      prompt: buildProjectNameExtractPrompt(this.deps.template, message),
      sessionKey: storeSessionKey({ projectId: DEFAULT_PROJECT_ID, rest: EXTRACT_SESSION_REST }),
      runIdPrefix: "project-name",
      timeoutMs: this.deps.timeoutMs ?? PROJECT_NAME_EXTRACT_TIMEOUT_MS,
      ...(this.deps.timer ? { timer: this.deps.timer } : {}),
      ...(signal !== undefined ? { signal } : {}),
      logger,
    });
    if (result.kind === "failed") {
      logger.warn("project_name.extract.failed", {
        reason: result.reason,
        ...(result.reason === "error" ? { error: result.errorName, errorKind: result.errorKind } : {}),
      });
      return { kind: "failed", reason: result.reason };
    }
    if (result.kind === "cut") {
      logger.warn("project_name.extract.failed", { reason: "cut", why: result.why });
      return { kind: "failed", reason: "error" };
    }
    const answer = parseProjectNameAnswer(result.text);
    logger.info("project_name.extract.result", { outcome: answer.kind });
    return answer;
  }
}

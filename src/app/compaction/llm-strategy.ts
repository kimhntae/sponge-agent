// ---------------------------------------------------------------------------
// LlmCompactionStrategy — AI summary-based compaction strategy
//
// Injected as the strategy of CompactionManager, it sends the whole conversation to the LLM once
// and asks for a summary in the form "done so far / in progress / related files / next steps".
//
// The summary call is a single tool-less call (`callOneShotLlm`), so it has no side effects.
// ---------------------------------------------------------------------------

import type { AttemptExecutor } from "../../contracts/execution.js";
import type { StoreSessionKey } from "../../contracts/routing/store-session-key.js";
import { storeSessionKey } from "../../core/routing/session-key.js";
import { describeSessionKey } from "../../core/routing/session-key-view.js";
import type { CompactionStrategy, SummaryFailure } from "./compaction-manager.js";
import type { ContextEntry, ContextContentBlock } from "../../core/compaction/types.js";
import { COMPACTION_SEED_USER_TEXT } from "../../core/compaction/compaction-seed.js";
import { buildCompactionPrompt } from "../../core/compaction/summary-prompt.js";
import type { PromptTemplate } from "../../core/text/prompt-template.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import type { AwakeTimer } from "../../platform/clock/wake-signal.js";
import { callOneShotLlm } from "../llm/one-shot-call.js";

const SUMMARY_TIMEOUT_MS = 60_000;

/** Rest of the summary call's key, under the compacted session's project (like `distill`, `daily-summary`). */
const COMPACTION_SESSION_REST = "compaction";

function flattenBlock(content: string | ContextContentBlock[]): string {
  if (typeof content === "string") return content;
  return content
    .map((block) => {
      if (block.type === "text") return block.text;
      const c = block.content;
      return typeof c === "string" ? c : c.map((t) => t.text).join("\n");
    })
    .filter(Boolean)
    .join("\n");
}

function toTranscript(
  entries: ContextEntry[],
): Array<{ role: "user" | "assistant"; content: string }> {
  return entries.map((e) => ({ role: e.role, content: flattenBlock(e.content) }));
}

export type LlmCompactionStrategyDeps = {
  executor: AttemptExecutor;
  provider: string;
  model: string;
  /** The summary request (`prompts/compaction-summary.md`); the conversation goes along as the transcript. */
  prompt: PromptTemplate;
  /**
   * The summary language for a session (`forSession` of the output-language resolver). It reads the user
   * profile only for a session allowed to (spec PM-25); every other session gets the display language.
   */
  languageFor: (sessionKey: string) => string;
  logger?: StructuredLogger;
  /** What the summary call's time limit counts (T-1515) — the gateway's wake signal. Absent: wall time. */
  timer?: AwakeTimer;
};

/**
 * Creates an AI summary strategy that reuses the provider executor.
 * A failed summary call (error, timeout, abort, cut-off answer) comes back as a `SummaryFailure` carrying the
 * same reason code it logs; an empty answer comes back as `null`. Either way CompactionManager falls back to
 * pruning, unless its caller applies only a summary.
 */
export function createLlmCompactionStrategy(deps: LlmCompactionStrategyDeps): CompactionStrategy {
  return {
    async summarise(
      entries: ContextEntry[],
      context: { readonly sessionKey: StoreSessionKey; readonly signal?: AbortSignal },
    ): Promise<ContextEntry[] | SummaryFailure | null> {
      if (entries.length === 0) return null;
      const result = await callOneShotLlm({
        executor: deps.executor,
        provider: deps.provider,
        model: deps.model,
        prompt: buildCompactionPrompt(deps.prompt, { outputLanguage: deps.languageFor(context.sessionKey) }),
        // The compacted session's project, so the cost lands in that project's usage. Not the conversation's own
        // key: `callOneShotLlm` uses the key as the session id too, and the summary is not a turn of that
        // conversation. The key has no store session, so providers that wire tools per session (claudecode's
        // MCP) must not try to — `callOneShotLlm` states that with `toolsDisabled`.
        sessionKey: storeSessionKey({
          projectId: describeSessionKey(context.sessionKey).projectId,
          rest: COMPACTION_SESSION_REST,
        }),
        runIdPrefix: "compact",
        timeoutMs: SUMMARY_TIMEOUT_MS,
        ...(deps.timer ? { timer: deps.timer } : {}),
        ...(context.signal !== undefined ? { signal: context.signal } : {}),
        history: toTranscript(entries),
        ...(deps.logger !== undefined ? { logger: deps.logger } : {}),
      });
      if (result.kind === "failed") {
        deps.logger?.warn("compaction.summarise_failed", {
          provider: deps.provider,
          model: deps.model,
          reason: result.reason,
          ...(result.reason === "error" ? { error: result.errorName, errorKind: result.errorKind } : {}),
        });
        return { failed: result.reason === "error" ? result.errorKind : result.reason };
      }
      if (result.kind === "cut") {
        // A summary that stopped early would replace the history it summarises: keep the history, try later.
        deps.logger?.warn("compaction.summarise_failed", {
          provider: deps.provider,
          model: deps.model,
          reason: "cut",
          why: result.why,
        });
        return { failed: result.why };
      }
      const text = result.text.trim();
      if (!text) return null;
      // A user→assistant pair, like the manual-compaction seed: the retry context must start with a user
      // line, since providers require a user-first alternating sequence.
      return [
        { role: "user", content: COMPACTION_SEED_USER_TEXT },
        { role: "assistant", content: text },
      ];
    },
  };
}

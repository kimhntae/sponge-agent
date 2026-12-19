/**
 * adapters/gateway/handlers/context-handlers.ts
 *
 * `context.inspect` — measures, section by section, how much each part uses of the session's context window.
 * It is the data source for the context chapter of the CLI `/usage` screen.
 *
 * ⚠️ **Context bodies are never returned.** The return type has no body field at all.
 * The trust-coordinate contract (a session whose output reaches a third party may neither read nor
 * write the personal layer) must not break in the RPC payload, so fail-closed is enforced by the type.
 * Labels are fixed strings, and values are integers only.
 */
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import type { AgentServiceLike } from "../../../contracts/runtime.js";
import { NARROWEST_TRUST, type InputTrust, type OutputReach, type SessionTrust } from "../../../contracts/projects/context.js";
import type { ToolRegistry } from "../../../contracts/tools/registry.js";
import type { ModelProfileEntry } from "../../../contracts/gateway/payloads.js";
import type { StableParts, PersonalParts } from "../../../core/projects/assembly.js";
import {
  buildContextBreakdown,
  estimateToolDefinitionTokens,
  type ContextBreakdown,
  type ContextSectionId,
} from "../../../core/observability/context-breakdown.js";
import { estimateTokens } from "../../../core/compaction/token-estimate.js";
import type { SessionContextEntry, SessionContextRefusal } from "../../../core/projects/session-context.js";
import { normalizeStoreSessionKey, type StoreSessionKey } from "../../../core/routing/session-key.js";
import type { MethodHandler } from "../handler-types.js";
import type { Locale } from "../../../contracts/config/locale.js";
import { handlerText, type HandlerText } from "./handler-text.js";
import {
  parseContextInspectParams,
  parseContextSessionParams,
  parseContextSetParams,
} from "../../../contracts/gateway/admin-params.js";

/** Port that collects context parts (structurally implemented by `app/projects/ProjectContextService`). */
export interface ContextPartsSource {
  assembleWithParts(params: {
    sessionKey: string;
    reach?: OutputReach;
    /** Input trust — the personal layer is read per entry, so an omitted value shows the narrowest view. */
    trust?: InputTrust;
  }): Promise<{ stable: StableParts; personal?: PersonalParts } | undefined>;
}

/** Access to a session's tool registry (already provided by `app/bootstrap/session-executor`). */
export type SessionToolContextAccessor = (
  sessionKey: string,
  signal: AbortSignal,
) => { registry: ToolRegistry } | undefined;

/** A tool line's `input`/`result`: a string as is, anything else as JSON; absent counts as empty. */
function stringifyField(value: unknown): string {
  if (value === undefined) return "";
  return typeof value === "string" ? value : (JSON.stringify(value) ?? "");
}

/** Words a refused `/context` set. Every reason has a sentence — a new reason fails to compile here. */
function describeRefusal(refusal: SessionContextRefusal, text: HandlerText["context"]): string {
  switch (refusal.reason) {
    case "invalid_key":
      return text.invalidKey(refusal.maxKeyLength);
    case "empty_value":
      return text.emptyValue;
    case "budget_exceeded":
      return text.budgetExceeded(refusal.budgetChars, refusal.size);
    case "not_owner_session":
      return text.notOwnerSession;
  }
}

export function buildContextHandlers(options: {
  agentService: AgentServiceLike;
  logger: StructuredLogger;
  contextParts?: ContextPartsSource;
  getSessionToolContext?: SessionToolContextAccessor;
  getSessionTrust?: (sessionKey: StoreSessionKey) => SessionTrust | undefined;
  modelProfiles?: ModelProfileEntry[];
  /**
   * The model's context window, including learned measured values.
   * When not injected, the static value from `modelProfiles`.
   */
  resolveContextWindow?: (model: string) => number | undefined;
  /**
   * Session context accessor for `/context`. When not injected, `context.*` methods respond as unavailable.
   */
  sessionContext?: {
    setSessionContext(sessionKey: StoreSessionKey, key: string, value: string): { ok: true } | SessionContextRefusal;
    listSessionContext(sessionKey: StoreSessionKey): SessionContextEntry[];
    clearSessionContext(sessionKey: StoreSessionKey): void;
  };
  /** Display language of the row names and the error sentences. */
  locale: Locale;
}): Record<string, MethodHandler> {
  const { agentService, logger } = options;
  const text = handlerText(options.locale).context;

  return {
    "context.inspect": async (params) => {
      const parsed = parseContextInspectParams(params);
      if (!parsed.ok) return { error: { message: parsed.reason } };
      // The request key is normalized once here: the executor records trust under the store key a run uses.
      const sessionKey = normalizeStoreSessionKey(parsed.value.sessionKey);
      // Diagnostics **only read and never judge.** The execution path (session-executor) is the single
      // owner of the coordinates. Recomputing here would give diagnostics a different answer than the
      // actual run, so the screen that verifies the boundary would mislead. Unset: narrowest (fail-closed).
      const sessionTrust: SessionTrust = options.getSessionTrust?.(sessionKey) ?? NARROWEST_TRUST;

      const texts: Partial<Record<ContextSectionId, string | undefined>> = {};
      const tokens: Partial<Record<ContextSectionId, number | undefined>> = {};

      const parts = await options.contextParts?.assembleWithParts({
        sessionKey,
        reach: sessionTrust.reach,
        trust: sessionTrust.trust,
      });
      if (parts) {
        texts.runtimePrompt = parts.stable.runtimePrompt;
        texts.skillsPrompt = parts.stable.skillsPrompt;
        texts.projectMd = parts.stable.projectMd;
        if (parts.personal) {
          texts.userProfile = parts.personal.userProfile;
          texts.structureMd = parts.personal.structureMd;
          texts.memoryMd = parts.personal.memoryMd;
          texts.dailySummary = parts.personal.dailySummary;
          texts.dailyLogs = parts.personal.dailyLogs;
          texts.todoMd = parts.personal.todoMd;
          texts.browserSites = parts.personal.browserSites;
          texts.projectHealth = parts.personal.projectHealth;
        }
      }

      let toolCount = 0;
      if (options.getSessionToolContext) {
        const controller = new AbortController();
        const toolCtx = options.getSessionToolContext(sessionKey, controller.signal);
        if (toolCtx) {
          const defs = await toolCtx.registry.listTools();
          toolCount = defs.length;
          tokens.tools = estimateToolDefinitionTokens(defs);
        }
      }

      const history = agentService.getChatHistory(sessionKey, { includeTools: true });
      let historyTokens = 0;
      for (const message of history.messages) {
        // Count only the fields that reach the model: text lines carry `text`, tool lines carry
        // `input` and `result`. Metadata (ids, timestamps) is not part of the context.
        if (message.role === "tool") {
          historyTokens += estimateTokens(stringifyField(message.input));
          historyTokens += estimateTokens(stringifyField(message.result));
        } else {
          historyTokens += estimateTokens(message.text);
        }
      }
      tokens.history = historyTokens;

      const session = agentService.getSession(sessionKey);
      const lastModel = (session?.usage as { lastModel?: string } | undefined)?.lastModel;
      const windowTokens =
        (lastModel === undefined ? undefined : options.resolveContextWindow?.(lastModel)) ??
        (options.modelProfiles ?? []).find((profile) => profile.model === lastModel)?.contextWindow ??
        0;

      const breakdown: ContextBreakdown = buildContextBreakdown({ texts, tokens, windowTokens, locale: options.locale });
      logger.info("gateway.context.inspect", {
        sessionKey,
        reach: sessionTrust.reach,
        trust: sessionTrust.trust,
        sections: breakdown.sections.length,
        totalTokens: breakdown.totalTokens,
      });

      return {
        sessionKey,
        trust: sessionTrust,
        toolCount,
        messageCount: history.messages.length,
        ...breakdown,
      };
    },

    /**
     * `context.set` — sets a session-scoped key-value pair.
     *
     * The **app layer** (`setSessionContext`) judges the trust gate. Judging again here could let the
     * two places disagree. Fail-closed requires the side that performs the actual write to own the gate.
     */
    "context.set": async (params) => {
      const parsed = parseContextSetParams(params);
      if (!parsed.ok) return { error: { message: parsed.reason } };
      const p = parsed.value;
      if (!options.sessionContext) {
        return { error: { message: text.unavailable } };
      }
      const sessionKey = normalizeStoreSessionKey(p.sessionKey);
      const result = options.sessionContext.setSessionContext(sessionKey, p.key, p.value);
      if (!result.ok) return { error: { message: describeRefusal(result, text) } };
      logger.info("gateway.context.set", { sessionKey, key: p.key });
      return { ok: true, entries: options.sessionContext.listSessionContext(sessionKey) };
    },

    "context.list": async (params) => {
      const parsed = parseContextSessionParams("context.list", params);
      if (!parsed.ok) return { error: { message: parsed.reason } };
      return { entries: options.sessionContext?.listSessionContext(normalizeStoreSessionKey(parsed.value.sessionKey)) ?? [] };
    },

    "context.clear": async (params) => {
      const parsed = parseContextSessionParams("context.clear", params);
      if (!parsed.ok) return { error: { message: parsed.reason } };
      const sessionKey = normalizeStoreSessionKey(parsed.value.sessionKey);
      options.sessionContext?.clearSessionContext(sessionKey);
      logger.info("gateway.context.clear", { sessionKey });
      return { ok: true };
    },
  };
}

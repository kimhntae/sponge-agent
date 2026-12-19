import type { AgentServiceLike, RuntimeRunParams } from "../../../contracts/runtime.js";
import type { AgentAbortPayload } from "../../../contracts/gateway/payloads.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { parseAgentParams, parseAgentWaitParams, parseAgentAbortParams, parseAgentsListParams, parseAgentsCreateParams, parseAgentsUpdateParams, parseAgentsDeleteParams, parseAgentIdentityGetParams } from "../../../contracts/gateway/params.js";
import { resolveAgentIdentity } from "../../../core/agents/identity.js";
import { normalizeProjectId } from "../../../core/routing/session-key.js";
import { parseProjectSessionKey } from "../../../core/routing/session-key-utils.js";
import {
  listAgentProfiles,
  createAgentProfile,
  updateAgentProfile,
  deleteAgentProfile,
  type AgentProfileError,
} from "../../../platform/config/agent-profiles.js";
import {
  buildAcceptedAgentPayload,
  mapRuntimeWaitToGatewayWait,
} from "../payloads.js";
import { MANUAL_RESPONSE, type MethodHandler, type MethodContext } from "../handler-types.js";
import { deletedProjectRefusal, type RunAdmission } from "./run-admission.js";
import { invalidRequest, type HandlerError } from "./gateway-error.js";
import { rewordingConfigRefusal } from "./config-write-refusal.js";
import type { Locale } from "../../../contracts/config/locale.js";
import { respondAcceptedThenFinal } from "./submit-response.js";


/**
 * Picks the message from the error kind, so each failure says what actually went wrong
 * (a refused write must not be reported as "already exists" or "unknown agentId").
 */
function profileErrorToGatewayError(error: AgentProfileError): HandlerError {
  switch (error.kind) {
    case "duplicate":
      return invalidRequest(`agent already exists: ${error.agentId}`);
    case "not_found":
      return invalidRequest(`unknown agentId: ${error.agentId}`);
    case "invalid_entries": {
      const listed = error.entries
        .map((e) => `${e.location}${e.id !== undefined ? ` (id "${e.id}")` : ""}: ${e.problems.join("; ")}`)
        .join(" | ");
      return invalidRequest(
        `agents.list has malformed entries; fix them in the config file before changing agents (nothing was written): ${listed}`,
        { invalidEntries: error.entries },
      );
    }
  }
}

export function buildAgentHandlers(options: {
  agentService: AgentServiceLike;
  logger: StructuredLogger;
  /**
   * Config file read and written by profile CRUD. **It must be the same file that `agent.identity.get`
   * reads.** If they diverge, values written through CRUD are reflected nowhere (the state before
   * 2026-08-29). When not injected, `agents.*` is not registered: exposing methods without a known
   * write target would fail silently.
   */
  configPath?: string;
  /** Refuses a deleted project's session before any run (`run-admission.ts`). Unset means no check. */
  admission?: RunAdmission;
  /** Display language of the sentence a refused profile write answers with. */
  locale: Locale;
}): Record<string, MethodHandler> {
  const { agentService, logger, configPath, admission, locale } = options;


  const profileHandlers: Record<string, MethodHandler> = configPath
    ? {
        "agents.list": async (params: unknown) => {
          const parsed = parseAgentsListParams(params);
          if (!parsed.ok) throw invalidRequest(parsed.reason);
          const profiles = await listAgentProfiles(configPath);
          logger.info("gateway.agents.list", { count: profiles.length });
          return { agents: profiles };
        },

        "agents.create": async (params: unknown) => {
          const parsed = parseAgentsCreateParams(params);
          if (!parsed.ok) throw invalidRequest(parsed.reason);
          const { agentId, input } = parsed.value;
          const result = await rewordingConfigRefusal(locale, () =>
            createAgentProfile(configPath, agentId, input),
          );
          if (!result.ok) throw profileErrorToGatewayError(result.error);
          logger.info("gateway.agents.create", { agentId });
          return result.value;
        },

        "agents.update": async (params: unknown) => {
          const parsed = parseAgentsUpdateParams(params);
          if (!parsed.ok) throw invalidRequest(parsed.reason);
          const { agentId, input: patch } = parsed.value;
          const result = await rewordingConfigRefusal(locale, () =>
            updateAgentProfile(configPath, agentId, patch),
          );
          if (!result.ok) throw profileErrorToGatewayError(result.error);
          logger.info("gateway.agents.update", { agentId });
          return result.value;
        },

        "agents.delete": async (params: unknown) => {
          const parsed = parseAgentsDeleteParams(params);
          if (!parsed.ok) throw invalidRequest(parsed.reason);
          const { agentId } = parsed.value;
          const result = await rewordingConfigRefusal(locale, () =>
            deleteAgentProfile(configPath, agentId),
          );
          // Returning ok for an unknown id would make the UI show "deleted" when nothing changed.
          if (!result.ok) throw profileErrorToGatewayError(result.error);
          logger.info("gateway.agents.delete", { agentId });
          return { ok: true, id: agentId };
        },
      }
    : {};

  return {
    ...profileHandlers,
    agent: async (params: unknown, context: MethodContext = {}) => {
      const parsed = parseAgentParams(params);
      if (!parsed.ok) {
        throw invalidRequest(`invalid agent params: ${parsed.reason}`);
      }
      const runParams: RuntimeRunParams = parsed.value;

      logger.info("gateway.agent.request", {
        requestId: context.requestId,
        sessionKey: runParams.sessionKey,
      });

      const deleted = deletedProjectRefusal(runParams.sessionKey, admission, logger);
      if (deleted) return deleted;

      if (!context.connection || !context.requestId) {
        const accepted = agentService.runAgent(runParams);
        return buildAcceptedAgentPayload(accepted);
      }

      const workflow = agentService.startAgentRequest(runParams);
      respondAcceptedThenFinal(context.connection, context.requestId, workflow, logger, {
        accepted: "gateway.agent.accepted",
        final: "gateway.agent.final",
      });

      return MANUAL_RESPONSE;
    },

    "agent.wait": async (params: unknown) => {
      const parsed = parseAgentWaitParams(params);
      if (!parsed.ok) {
        throw invalidRequest(`invalid agent.wait params: ${parsed.reason}`);
      }
      const p = parsed.value;

      logger.info("gateway.agent.wait", {
        runId: p.runId,
        timeoutMs: p.timeoutMs,
      });
      const snapshot = await agentService.waitForRun(p.runId, { timeoutMs: p.timeoutMs });
      return mapRuntimeWaitToGatewayWait(snapshot);
    },

    "agent.abort": async (params: unknown): Promise<AgentAbortPayload> => {
      const parsed = parseAgentAbortParams(params);
      if (!parsed.ok) {
        throw invalidRequest(`invalid agent.abort params: ${parsed.reason}`);
      }
      const p = parsed.value;
      logger.warn("gateway.agent.abort", { runId: p.runId });
      return agentService.abortRun(p.runId);
    },

    // Registered with or without `configPath`: without one, every agent resolves to its fallback identity.
    "agent.identity.get": async (params: unknown) => {
      const parsed = parseAgentIdentityGetParams(params);
      if (!parsed.ok) {
        throw invalidRequest(`invalid agent.identity.get params: ${parsed.reason}`);
      }
      const p = parsed.value;
      // Only a project key names a profile; anything else keeps the "main" fallback rather than
      // the default project that projectIdOfSessionKey would give.
      const parsedKey = parseProjectSessionKey(p.sessionKey);
      const agentId = p.agentId ?? (parsedKey ? normalizeProjectId(parsedKey.projectId) : undefined) ?? "main";
      // Read every time via the **same path** as `agents.*` CRUD. A boot snapshot would make
      // CRUD-created agents show up only as fallbacks until restart; that was the original bug.
      const profiles = configPath ? await listAgentProfiles(configPath) : [];
      const profile = profiles.find((e) => e.id === agentId);
      // `found` tells apart the reason for the fallback: false means the profile **truly does not exist**.
      // The third case, "the snapshot is stale", is now structurally impossible.
      logger.info("gateway.agent.identity.get", { agentId, found: profile !== undefined });
      return resolveAgentIdentity(profile, agentId);
    },
  };
}

import type { AgentServiceLike } from "../../../contracts/runtime.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { parseSessionQueryParams, parseChatHistoryParams } from "../../../contracts/gateway/params.js";
import { type ChatHistoryPayload } from "../../../contracts/gateway/payloads.js";
import type { MethodHandler } from "../handler-types.js";
import { invalidRequest } from "./gateway-error.js";
import { toTranscriptLines } from "../transcript-lines.js";


export function buildSessionHandlers(options: {
  agentService: AgentServiceLike;
  logger: StructuredLogger;
}): Record<string, MethodHandler> {
  const { agentService, logger } = options;

  return {
    "sessions.get": async (params: unknown) => {
      const parsed = parseSessionQueryParams(params);
      if (!parsed.ok) {
        throw invalidRequest(`invalid sessions.get params: ${parsed.reason}`);
      }
      const p = parsed.value;

      logger.info("gateway.sessions.get", {
        sessionKey: p.sessionKey,
      });
      const session = agentService.getSession(p.sessionKey);
      if (!session) {
        return {
          status: "not_found",
          sessionKey: p.sessionKey,
        };
      }
      return {
        status: "ok",
        sessionKey: session.key,
        session,
      };
    },

    // Stored lines are copied into wire lines before they leave (T-1305), as `sessions.resume` does.
    "chat.history": async (params: unknown): Promise<ChatHistoryPayload> => {
      const parsed = parseChatHistoryParams(params);
      if (!parsed.ok) {
        throw invalidRequest(`invalid chat.history params: ${parsed.reason}`);
      }
      const p = parsed.value;

      logger.info("gateway.chat.history", {
        sessionKey: p.sessionKey,
        includeTools: p.includeTools === true,
      });
      const history = agentService.getChatHistory(p.sessionKey, {
        includeTools: p.includeTools,
        limit: p.limit,
      });
      return { status: history.status, sessionKey: history.sessionKey, messages: toTranscriptLines(history.messages) };
    },
  };
}

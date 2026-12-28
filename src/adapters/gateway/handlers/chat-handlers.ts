import type { AgentServiceLike } from "../../../contracts/runtime.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { parseChatSendParams, parseChatAbortParams, parseChatInjectParams, parseSkillNewParams } from "../../../contracts/gateway/params.js";
import type { DefaultModelMismatchBlockedPayload, SkillTurnedOffBlockedPayload } from "../../../contracts/gateway/payloads.js";
import {
  buildAcceptedAgentPayload,
} from "../payloads.js";
import { MANUAL_RESPONSE, type MethodHandler, type MethodContext } from "../handler-types.js";
import { blockOnFirstMessage } from "../../../core/models/detect-default-model-mismatch.js";
import type { ProfilesAccessor } from "../../../contracts/models/profiles-accessor.js";
import { deletedProjectRefusal, type RunAdmission } from "./run-admission.js";
import type { Locale } from "../../../contracts/config/locale.js";
import type { BuiltinSkillAdmin } from "../../../contracts/skills/builtin-admin.js";
import { splitSlashCommand } from "../../../core/commands/owner-command-parse.js";
import { handlerText } from "./handler-text.js";
import { invalidRequest } from "./gateway-error.js";
import { errorMessage } from "../../../contracts/errors.js";
import { respondAcceptedThenFinal } from "./submit-response.js";

/** `chat.send` and `skill.new` come from a CLI window, so their turns carry this label (other seats show `[cli]`). */
const CLI_CHANNEL = "cli";

export function buildChatHandlers(options: {
  agentService: AgentServiceLike;
  logger: StructuredLogger;
  profilesAccessor?: ProfilesAccessor;
  configPath?: string;
  /** Refuses a deleted project's session before any run (`run-admission.ts`). Unset means no check. */
  admission?: RunAdmission;
  /**
   * Builds the `/skills new` turn for a skill name and its purpose, if one was given (`app/skills/skill-new-turn.ts`) — the sentence names a tool,
   * so it is filled where the session's provider is known, not in the client. Unset: `skill.new` is not registered.
   */
  skillNewTurn?: (name: string, purpose?: string) => Promise<string>;
  /** Answers `/name` of a turned-off bundled skill without a run. Unset: such a message runs like any other. */
  turnedOffSkills?: { readonly admin: Pick<BuiltinSkillAdmin, "isTurnedOff">; readonly locale: Locale };
}): Record<string, MethodHandler> {
  const { agentService, logger, profilesAccessor, configPath, admission, skillNewTurn, turnedOffSkills } = options;

  /** Starts a CLI turn — the one run path of `chat.send` and `skill.new`, after their own checks. */
  function startCliRun(
    run: { sessionKey: string; message: string; models?: string[]; timeoutMs?: number },
    context: MethodContext,
    events: { accepted: string; final: string },
  ): unknown {
    const params = {
      sessionKey: run.sessionKey,
      message: run.message,
      models: run.models,
      timeoutMs: run.timeoutMs,
      channel: CLI_CHANNEL,
    };
    if (!context.connection || !context.requestId) {
      return buildAcceptedAgentPayload(agentService.runAgent(params));
    }
    const workflow = agentService.startAgentRequest(params);
    respondAcceptedThenFinal(context.connection, context.requestId, workflow, logger, events);
    return MANUAL_RESPONSE;
  }

  /**
   * A skill called by name is a command, so whether it is on must not be left to the model: some models answer the
   * request some other way and never say the skill is off. Anything else, a slash word that is no skill included, runs.
   */
  async function turnedOffSkillRefusal(sessionKey: string, message: string): Promise<SkillTurnedOffBlockedPayload | undefined> {
    const name = turnedOffSkills && splitSlashCommand(message)?.name;
    if (!turnedOffSkills || name === undefined || !(await turnedOffSkills.admin.isTurnedOff(sessionKey, name))) return undefined;
    logger.info("gateway.chat.skill_turned_off", { sessionKey, name });
    return { ok: false, reason: "skill-turned-off", name, text: handlerText(turnedOffSkills.locale).skill.turnedOff(name) };
  }

  async function checkMismatchBlock(sessionKey: string): Promise<DefaultModelMismatchBlockedPayload | null> {
    if (!profilesAccessor || !configPath) return null;
    const history = agentService.getChatHistory(sessionKey);
    // The accessor's decision is the only one: the same one models.list and the run's default use (T-346).
    const { profiles, defaultModelMismatch } = await profilesAccessor.getProfiles();
    const check = blockOnFirstMessage(defaultModelMismatch, history.messages.length === 0);
    if (!check.blocked) return null;
    logger.warn("chat.default-model-mismatch-blocked", {
      sessionKey,
      savedProfileId: check.mismatch.savedProfileId,
      fallbackProfileId: check.mismatch.fallbackProfileId,
    });
    return {
      ok: false,
      reason: "default-model-mismatch",
      savedProfileId: check.mismatch.savedProfileId,
      fallbackProfileId: check.mismatch.fallbackProfileId,
      // The client opens its model picker with these, so they are the ones `models.list` shows.
      profiles: profilesAccessor.pickerProfiles(profiles),
    };
  }

  return {
    "chat.send": async (params: unknown, context: MethodContext = {}) => {
      const parsed = parseChatSendParams(params);
      if (!parsed.ok) {
        throw invalidRequest(`invalid chat.send params: ${parsed.reason}`);
      }
      const p = parsed.value;

      logger.info("gateway.chat.send", { sessionKey: p.sessionKey, requestId: context.requestId });

      // Before the model check: a deleted project's session must not run whatever the model state.
      const deleted = deletedProjectRefusal(p.sessionKey, admission, logger);
      if (deleted) return deleted;

      // Before the model check: this answer needs no model.
      const turnedOff = await turnedOffSkillRefusal(p.sessionKey, p.message);
      if (turnedOff) return turnedOff;

      const blocked = await checkMismatchBlock(p.sessionKey);
      if (blocked) return blocked;

      return startCliRun(p, context, {
        accepted: "gateway.chat.send.accepted",
        final: "gateway.chat.send.final",
      });
    },

    ...(skillNewTurn
      ? {
          // No default-model mismatch block: its remedy re-sends the typed message once a model is picked, and
          // this request carries no typed message. The block only fires on an empty session, which has no
          // conversation to draft a skill from anyway.
          "skill.new": async (params: unknown, context: MethodContext = {}) => {
            const parsed = parseSkillNewParams(params);
            if (!parsed.ok) {
              throw invalidRequest(`invalid skill.new params: ${parsed.reason}`);
            }
            const p = parsed.value;

            logger.info("gateway.skill.new", { sessionKey: p.sessionKey, requestId: context.requestId });

            const deleted = deletedProjectRefusal(p.sessionKey, admission, logger);
            if (deleted) return deleted;

            const message = await (p.purpose === undefined ? skillNewTurn(p.name) : skillNewTurn(p.name, p.purpose));
            return startCliRun({ sessionKey: p.sessionKey, message }, context, {
              accepted: "gateway.skill.new.accepted",
              final: "gateway.skill.new.final",
            });
          },
        }
      : {}),

    "chat.abort": async (params: unknown) => {
      const parsed = parseChatAbortParams(params);
      if (!parsed.ok) {
        throw invalidRequest(`invalid chat.abort params: ${parsed.reason}`);
      }
      const p = parsed.value;

      logger.warn("gateway.chat.abort", { sessionKey: p.sessionKey, reason: p.reason });

      return agentService.abortSession(p.sessionKey, { reason: p.reason });
    },

    // Writes to any session key, including channel-owned ones, without an ownership check. This does
    // not change trust; the reasoning is in the header comment of `send-handler.ts`.
    "chat.inject": async (params: unknown) => {
      const parsed = parseChatInjectParams(params);
      if (!parsed.ok) {
        throw invalidRequest(`invalid chat.inject params: ${parsed.reason}`);
      }
      const p = parsed.value;

      logger.info("gateway.chat.inject", { sessionKey: p.sessionKey, role: p.role });

      // Not awaited: the line is written after the conversation's lane work (a run in progress and the runs
      // queued behind it), and a run whose tool called this would otherwise wait for itself.
      const written =
        p.role === "assistant"
          ? agentService.appendAssistantMessage(p.sessionKey, p.content)
          : agentService.appendUserMessage(p.sessionKey, p.content);
      written.catch((error: unknown) => {
        logger.warn("gateway.chat.inject_failed", {
          sessionKey: p.sessionKey,
          role: p.role,
          error: errorMessage(error),
        });
      });

      return { injected: true, sessionKey: p.sessionKey };
    },
  };
}

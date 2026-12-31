import type { AgentServiceLike } from "../../../contracts/runtime.js";
import type { SessionTrust } from "../../../contracts/projects/context.js";
import type { TurnPictureRef, TurnPictureStore } from "../../../contracts/sessions/turn-picture.js";
import type { ToolPicture } from "../../../contracts/tools/tool-picture.js";
import { normalizeStoreSessionKey, type StoreSessionKey } from "../../../core/routing/session-key.js";
import { isTrustRoot } from "../../../core/routing/session-trust.js";
import { withPictureMark } from "../../../core/sessions/turn-picture-mark.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { parseChatSendParams, parseChatAbortParams, parseChatInjectParams, parseSkillNewParams } from "../../../contracts/gateway/params.js";
import type {
  DefaultModelMismatchBlockedPayload,
  PicturesOwnerOnlyBlockedPayload,
  SkillTurnedOffBlockedPayload,
} from "../../../contracts/gateway/payloads.js";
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

/** What `chat.send` does with the pictures of a message (T-2394). */
export type ChatPictures = {
  /** The trust the run about to start will get (`connectionRunTrust` of the session executor). */
  readonly trustOf: (sessionKey: StoreSessionKey) => SessionTrust;
  readonly save: TurnPictureStore["save"];
  readonly locale: Locale;
};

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
  /** Unset: no picture can be kept, so a message's pictures are left out, as on a session the owner does not type in. */
  pictures?: ChatPictures;
}): Record<string, MethodHandler> {
  const { agentService, logger, profilesAccessor, configPath, admission, skillNewTurn, turnedOffSkills, pictures } = options;

  /** Starts a CLI turn — the one run path of `chat.send` and `skill.new`, after their own checks. */
  function startCliRun(
    run: { sessionKey: string; message: string; models?: string[]; timeoutMs?: number; pictures?: readonly TurnPictureRef[] },
    context: MethodContext,
    events: { accepted: string; final: string },
    picturesTaken?: number,
  ): unknown {
    const params = {
      sessionKey: run.sessionKey,
      message: run.message,
      models: run.models,
      timeoutMs: run.timeoutMs,
      channel: CLI_CHANNEL,
      ...(run.pictures !== undefined ? { pictures: run.pictures } : {}),
    };
    if (!context.connection || !context.requestId) {
      return buildAcceptedAgentPayload(agentService.runAgent(params), picturesTaken);
    }
    const workflow = agentService.startAgentRequest(params);
    respondAcceptedThenFinal(context.connection, context.requestId, workflow, logger, events, picturesTaken);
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

  /**
   * The message as the run gets it: its pictures saved and marked in the text, or left out. Pictures skip the injection
   * scan, so only a session the owner types in may bring them — Telegram's rule. All are saved or the request fails:
   * the mark must not name a picture the model will not get.
   */
  async function takePictures(
    sessionKey: string,
    message: string,
    attached: readonly ToolPicture[],
  ): Promise<{ readonly message: string; readonly pictures?: readonly TurnPictureRef[] }> {
    const key = normalizeStoreSessionKey(sessionKey);
    if (pictures === undefined || !isTrustRoot(pictures.trustOf(key).trust)) {
      logger.info("gateway.chat.pictures_left_out", { sessionKey, count: attached.length });
      return { message };
    }
    const refs = await Promise.all(attached.map((picture) => pictures.save(key, picture)));
    return { message: withPictureMark(pictures.locale, refs.length, message), pictures: refs };
  }

  /** The pictures were left out and nothing was written with them. */
  function nothingLeftToRun(sessionKey: string): PicturesOwnerOnlyBlockedPayload {
    // An assembly gap, not a refusal of this session: the sentence about the owner would be untrue.
    if (pictures === undefined) throw invalidRequest("chat.send takes no pictures on this gateway");
    logger.info("gateway.chat.pictures_only_refused", { sessionKey });
    return { ok: false, reason: "pictures-owner-only", text: handlerText(pictures.locale).pictures.ownerOnly };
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

      const events = { accepted: "gateway.chat.send.accepted", final: "gateway.chat.send.final" };
      const { pictures: attached, ...run } = p;
      if (attached === undefined) return startCliRun(run, context, events);

      // Last before the run: an answer without one must leave no picture behind.
      const taken = await takePictures(p.sessionKey, p.message, attached);
      if (taken.message.trim() === "") return nothingLeftToRun(p.sessionKey);
      return startCliRun({ ...run, ...taken }, context, events, taken.pictures?.length ?? 0);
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

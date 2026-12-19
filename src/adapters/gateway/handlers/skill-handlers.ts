import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import type { SkillLoader } from "../../../platform/skills/loader.js";
import { getMissingBins, getMissingEnvs } from "../../../platform/skills/gate.js";
import type { MethodHandler } from "../handler-types.js";
import type { Locale } from "../../../contracts/config/locale.js";
import { describeSkillError } from "../../../core/skills/skill-error-text.js";
import type { SkillApproveError, SkillDraftAdmin } from "../../../contracts/skills/draft-admin.js";
import { invalidRequest } from "./gateway-error.js";
import { readSkillParams, type SkillParams } from "../../../contracts/gateway/admin-params.js";
import {
  storeSessionKey,
  CLI_MAIN_SESSION_REST,
  DEFAULT_PROJECT_ID,
} from "../../../core/routing/session-key.js";

const DEFAULT_SESSION_KEY = storeSessionKey({
  projectId: DEFAULT_PROJECT_ID,
  rest: CLI_MAIN_SESSION_REST,
});

/** Reads the params; without a session key, treats the call as the default project's CLI main session. */
function readParams(params: unknown): SkillParams & { sessionKey: string } {
  const read = readSkillParams(params);
  return { ...read, sessionKey: read.sessionKey ?? DEFAULT_SESSION_KEY };
}

export function buildSkillHandlers(options: {
  skillLoader: SkillLoader;
  logger?: StructuredLogger;
  /** When not injected, skill.* RPCs are not registered (assembly does not know about skill management). */
  draftService?: SkillDraftAdmin;
  /** Display language of the error sentences. */
  locale: Locale;
}): Record<string, MethodHandler> {
  const { skillLoader, logger, draftService } = options;
  const rpcError = (error: SkillApproveError): Error => invalidRequest(describeSkillError(error, options.locale));

  const draftHandlers: Record<string, MethodHandler> = draftService
    ? {
        "skill.list": async (params: unknown) => {
          const p = readParams(params);
          const result = draftService.list(p.sessionKey);
          if (!result.ok) throw rpcError(result.error);
          // `catalog` is what the model sees (all tiers); the rest is the project tier `/skills` manages.
          const catalog = await draftService.catalog(p.sessionKey);
          if (!catalog.ok) throw rpcError(catalog.error);
          return { ...result.value, catalog: catalog.value };
        },

        "skill.show": async (params: unknown) => {
          const p = readParams(params);
          const result = await draftService.show(p.sessionKey, p.name);
          if (!result.ok) throw rpcError(result.error);
          return { name: p.name, content: result.value.content, tier: result.value.tier };
        },

        "skill.approve": async (params: unknown) => {
          const p = readParams(params);
          const result = draftService.approve(p.sessionKey, p.name, { toUser: p.toUser });
          if (!result.ok) throw rpcError(result.error);
          return result.value;
        },

        "skill.delete": async (params: unknown) => {
          const p = readParams(params);
          const result = draftService.remove(p.sessionKey, p.name);
          if (!result.ok) throw rpcError(result.error);
          return result.value;
        },

        "skill.trash": async (params: unknown) => {
          const p = readParams(params);
          const result = draftService.listTrash(p.sessionKey);
          if (!result.ok) throw rpcError(result.error);
          return { entries: result.value };
        },

        "skill.restore": async (params: unknown) => {
          const p = readParams(params);
          const result = draftService.restore(p.sessionKey, p.entry);
          if (!result.ok) throw rpcError(result.error);
          return result.value;
        },
      }
    : {};

  return {
    ...draftHandlers,
    "skills.status": async () => {
      const skills = await skillLoader.loadEligibleSkills();
      logger?.info("gateway.skills.status", { count: skills.length });
      return {
        total: skills.length,
        skills: skills.map((s) => ({
          name: s.name,
          description: s.description,
          source: s.source,
          eligible: true,
        })),
      };
    },

    "skills.bins": async () => {
      const skills = await skillLoader.loadEligibleSkills();
      const result = skills.map((s) => ({
        name: s.name,
        missingBins: getMissingBins(s.metadata),
        missingEnvs: getMissingEnvs(s.metadata),
      }));
      logger?.info("gateway.skills.bins", { count: result.length });
      return { skills: result };
    },
  };
}

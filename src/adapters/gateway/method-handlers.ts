import type { SessionTrust } from "../../contracts/projects/context.js";
import type { StoreSessionKey } from "../../core/routing/session-key.js";
import type { AgentServiceLike } from "../../contracts/runtime.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import type { ModelProfileEntry } from "../../contracts/gateway/payloads.js";
import type { ChannelAdapter } from "../../contracts/channels/adapter.js";
import type { UsageAggregator } from "../../platform/observability/usage.js";
import type { SessionStore } from "../../contracts/sessions/store.js";
import type { SkillLoader } from "../../platform/skills/loader.js";
import { errorMessage } from "../../contracts/errors.js";
import type { MethodHandler } from "./handler-types.js";
import type { Locale } from "../../contracts/config/locale.js";
import { buildAgentHandlers } from "./handlers/agent-handlers.js";
import { buildSessionHandlers } from "./handlers/session-handlers.js";
import { buildModelHandlers } from "./handlers/model-handlers.js";
import { createProfilesAccessor } from "../../platform/models/profiles-accessor.js";
import type { ProfilesAccessor } from "../../contracts/models/profiles-accessor.js";
import { buildSendHandler } from "./handlers/send-handler.js";
import { buildChatHandlers, type ChatPictures } from "./handlers/chat-handlers.js";
import type { RunAdmission } from "./handlers/run-admission.js";
import { buildSessionMgmtHandlers } from "./handlers/session-mgmt-handlers.js";
import { buildConfigHandlers } from "./handlers/config-handlers.js";
import { buildSkillHandlers } from "./handlers/skill-handlers.js";
import { buildHealthHandlers } from "./handlers/health-handlers.js";
import type { KeepAliveReason, LaneHealth, SystemJobStatus } from "../../contracts/gateway/payloads.js";
import { buildProjectHandlers } from "./handlers/project-handlers.js";
import {
  buildContextHandlers,
  type ContextPartsSource,
  type SessionToolContextAccessor,
} from "./handlers/context-handlers.js";
import { buildGrantHandlers } from "./handlers/grant-handlers.js";
import type { SkillDraftAdmin } from "../../contracts/skills/draft-admin.js";
import type { BuiltinSkillAdmin } from "../../contracts/skills/builtin-admin.js";
import { buildBypassHandlers } from "./handlers/bypass-handlers.js";
import type { OwnerCommandAdmin } from "../../contracts/commands/owner-commands.js";

import { buildStructureHandlers } from "./handlers/structure-handlers.js";
import { buildBrowserHandlers } from "./handlers/browser-handlers.js";

export function buildGatewayMethodHandlers(options: {
  agentService: AgentServiceLike;
  logger: StructuredLogger;
  /** Display language of the sentences handlers put in an error `message`. Settled once at gateway start. */
  locale: Locale;
  modelProfiles?: ModelProfileEntry[];
  fetchProfiles?: () => Promise<ModelProfileEntry[]>;
  channels?: Map<string, ChannelAdapter>;
  usageAggregator?: UsageAggregator;
  configPath?: string;
  sessionStore?: SessionStore;
  skillLoader?: SkillLoader;
  /** Enables skill.* RPCs (list, show, approve, delete, trash, restore); when not injected, they are not registered. */
  skillDraftService?: SkillDraftAdmin;
  /** Enables `skill.setEnabled`, the `builtin` list of `skill.list`, and `chat.send`'s answer for a turned-off `/name`. */
  builtinSkillService?: BuiltinSkillAdmin;
  /**
   * The owner commands (`grants.*`, `bypass.*`, `structure.*`, `project.*`, `browser.*`). Each group is registered
   * only when the service can serve it (`available`).
   */
  ownerCommands?: OwnerCommandAdmin;
  profilesAccessor?: ProfilesAccessor;
  /** Context-part collector for `context.inspect`. When not injected, the system prompt sections are
   *  omitted from the instrumentation. */
  contextParts?: ContextPartsSource;
  /** Session tool registry accessor; used to instrument tool definitions for `context.inspect`. */
  getSessionToolContext?: SessionToolContextAccessor;
  getSessionTrust?: (sessionKey: StoreSessionKey) => SessionTrust | undefined;
  /** Session context accessor for `/context`. */
  sessionContext?: Parameters<typeof buildContextHandlers>[0]["sessionContext"];
  /**
   * Session end for `sessions.reset` and `sessions.delete`: grants (Phase B D-B10), bypass (spec PM-14), the
   * `/context` memo and the persistent shell. The assembly passes the one `SessionEnd`
   * (`app/agent/session-end.ts`) every other end path also uses; typed by shape, since adapters do not import app.
   */
  sessionEnd?: (sessionKey: StoreSessionKey, reason: "reset" | "delete") => Promise<void>;
  /** Collector for why the gateway stays resident; the `status` RPC returns `pid` and `keepAlive`. */
  getKeepAliveReasons?: () => KeepAliveReason[];
  /** System job state for the `status` RPC (`systemJobs`). */
  getSystemJobs?: () => SystemJobStatus[];
  /** Session lane counts for the `health` RPC (`lanes`). */
  getLaneHealth?: () => LaneHealth;
  /** Failed Gateway log writes for `health` and `status`; omitted from both when not injected. */
  getLogWriteErrors?: () => number;
  /** Inbound connection state per channel for the `health` RPC (`channels`). */
  getChannelHealth?: Parameters<typeof buildHealthHandlers>[0]["getChannelHealth"];
  /** Whether the project list cannot be read, for `status` (`projectRegistryUnreadable`, T-1520). */
  getProjectRegistryUnreadable?: () => boolean;
  /** The files kept read-only because of their format, for `status` (`newerFormatFiles`, T-1760). */
  getNewerFormatFiles?: Parameters<typeof buildHealthHandlers>[0]["getNewerFormatFiles"];
  /** Failed conversation-record and session-store writes, for `status` (T-1544). */
  getStoreWriteErrors?: Parameters<typeof buildHealthHandlers>[0]["getStoreWriteErrors"];
  /** The status board's notices for `status` (`notices`, T-1824). */
  getNotices?: Parameters<typeof buildHealthHandlers>[0]["getNotices"];
  /** This Gateway's build identity for `status` (`build`, T-1734). */
  buildIdentity?: string;
  /** Attached clients and unfinished runs for `status` (`activity`). */
  getActivity?: Parameters<typeof buildHealthHandlers>[0]["getActivity"];
  /**
   * Whether a project is registered now. When injected, `chat.send` and `agent` refuse a deleted
   * project's session before any run (`handlers/run-admission.ts`); when not, they do not check.
   */
  isProjectRegistered?: (projectId: string) => boolean;
  /** Builds the `/skills new` turn for a skill name and its optional purpose; when not injected, `skill.new` is not registered. */
  skillNewTurn?: (name: string, purpose?: string) => Promise<string>;
  /** Lets `chat.send` take pictures; when not injected, a message's pictures are left out. */
  chatPictures?: Omit<ChatPictures, "locale">;
}): Record<string, MethodHandler> {
  const log = options.logger;
  const usageAggregator = options.usageAggregator;
  const admission: RunAdmission | undefined = options.isProjectRegistered
    ? { isProjectRegistered: options.isProjectRegistered, locale: options.locale }
    : undefined;

  const profilesAccessor =
    options.profilesAccessor ??
    createProfilesAccessor({
      modelProfiles: options.modelProfiles ?? [],
      fetchProfiles: options.fetchProfiles,
      logger: log,
      configPath: options.configPath,
    });

  // ⚠️ Groups `sessions.*`·`config.*`·`skill(s).*`·`health`·`status` are conditional: without a dependency
  // (`sessionStore`·`configPath`·`skillLoader`…), the group is dropped and calls return `unknown method`.
  // The owner command groups (`grants.*`·`bypass.*`·`project.*`·`structure.*`·`browser.*`) follow
  // `ownerCommands.available` instead. `connect` is handled by the handshake in `ws-connection.ts`, not by this table.
  return {
    "system.ping": async () => ({ pong: true, ts: Date.now() }),
    // configPath is the file that `agents.*` CRUD reads and writes, and that `agent.identity.get` reads.
    // Both use `listAgentProfiles(configPath)`, so write and read locations cannot diverge.
    // Previously this invariant had to be kept by a rule written in this comment.
    ...buildAgentHandlers({
      agentService: options.agentService,
      logger: log,
      locale: options.locale,
      ...(options.configPath ? { configPath: options.configPath } : {}),
      ...(admission ? { admission } : {}),
    }),
    ...buildSessionHandlers({ agentService: options.agentService, logger: log }),
    ...buildModelHandlers({
      modelProfiles: options.modelProfiles ?? [],
      fetchProfiles: options.fetchProfiles,
      logger: log,
      configPath: options.configPath,
      profilesAccessor,
      locale: options.locale,
    }),
    ...buildSendHandler({
      agentService: options.agentService,
      channels: options.channels,
      logger: log,
    }),
    ...buildChatHandlers({
      agentService: options.agentService,
      logger: log,
      profilesAccessor,
      configPath: options.configPath,
      ...(admission ? { admission } : {}),
      ...(options.skillNewTurn ? { skillNewTurn: options.skillNewTurn } : {}),
      ...(options.builtinSkillService
        ? { turnedOffSkills: { admin: options.builtinSkillService, locale: options.locale } }
        : {}),
      ...(options.chatPictures ? { pictures: { ...options.chatPictures, locale: options.locale } } : {}),
    }),
    ...(options.sessionStore
      ? buildSessionMgmtHandlers({
          sessionStore: options.sessionStore,
          agentService: options.agentService,
          logger: log,
          ...(options.sessionEnd ? { onSessionEnded: options.sessionEnd } : {}),
        })
      : {}),
    ...ownerCommandHandlers(options.ownerCommands),
    ...(options.configPath
      ? buildConfigHandlers({ configPath: options.configPath, logger: log, locale: options.locale })
      : {}),
    ...(options.skillLoader
      ? buildSkillHandlers({
          skillLoader: options.skillLoader,
          logger: log,
          locale: options.locale,
          ...(options.skillDraftService ? { draftService: options.skillDraftService } : {}),
          ...(options.builtinSkillService ? { builtinSkills: options.builtinSkillService } : {}),
        })
      : {}),
    ...(options.sessionStore
      ? buildHealthHandlers({
          sessionStore: options.sessionStore,
          modelProfiles: options.modelProfiles,
          getDefaultModel: () => defaultModelForStatus(profilesAccessor, log),
          logger: log,
          ...(options.getKeepAliveReasons ? { getKeepAliveReasons: options.getKeepAliveReasons } : {}),
          ...(options.getSystemJobs ? { getSystemJobs: options.getSystemJobs } : {}),
          ...(options.getLaneHealth ? { getLaneHealth: options.getLaneHealth } : {}),
          ...(options.getLogWriteErrors ? { getLogWriteErrors: options.getLogWriteErrors } : {}),
          ...(options.getChannelHealth ? { getChannelHealth: options.getChannelHealth } : {}),
          ...(options.getProjectRegistryUnreadable
            ? { getProjectRegistryUnreadable: options.getProjectRegistryUnreadable }
            : {}),
          ...(options.getNewerFormatFiles ? { getNewerFormatFiles: options.getNewerFormatFiles } : {}),
          ...(options.getStoreWriteErrors ? { getStoreWriteErrors: options.getStoreWriteErrors } : {}),
          ...(options.getNotices ? { getNotices: options.getNotices } : {}),
          ...(options.buildIdentity !== undefined ? { buildIdentity: options.buildIdentity } : {}),
          ...(options.getActivity ? { getActivity: options.getActivity } : {}),
        })
      : {}),
    ...buildContextHandlers({
      agentService: options.agentService,
      logger: log,
      locale: options.locale,
      modelProfiles: options.modelProfiles ?? [],
      resolveContextWindow: profilesAccessor.getContextWindow,
      ...(options.contextParts ? { contextParts: options.contextParts } : {}),
      ...(options.getSessionToolContext ? { getSessionToolContext: options.getSessionToolContext } : {}),
      ...(options.getSessionTrust ? { getSessionTrust: options.getSessionTrust } : {}),
      ...(options.sessionContext ? { sessionContext: options.sessionContext } : {}),
    }),
    "usage.get": async () => {
      const aggregates = usageAggregator?.list() ?? [];
      const total = usageAggregator?.totalTokens() ?? { input: 0, output: 0 };
      // TTFT is a provider responsiveness metric. Each entry's `granularity` must be read alongside it:
      // claudecode counts per message block, not per token, so it is not directly comparable.
      const ttft = usageAggregator?.listTtft() ?? [];
      return { aggregates, total, ttft };
    },
  };
}

/** The owner command groups the service can serve; the rest stay unregistered (`unknown method`). */
function ownerCommandHandlers(ownerCommands: OwnerCommandAdmin | undefined): Record<string, MethodHandler> {
  if (!ownerCommands) return {};
  const { available } = ownerCommands;
  return {
    ...(available.grants ? buildGrantHandlers({ ownerCommands }) : {}),
    ...(available.bypass ? buildBypassHandlers({ ownerCommands }) : {}),
    ...(available.project ? buildProjectHandlers({ ownerCommands }) : {}),
    ...(available.structure ? buildStructureHandlers({ ownerCommands }) : {}),
    ...(available.browser ? buildBrowserHandlers({ ownerCommands }) : {}),
  };
}

/**
 * How long `status` waits for the default model. Reading it may list the providers (a cache past its day), which
 * takes up to `LIST_MODELS_TIMEOUT_MS` — longer than the CLI waits for the whole answer (`STATUS_RPC_TIMEOUT_MS`).
 */
const STATUS_DEFAULT_MODEL_WAIT_MS = 1_000;

/** `status` answers without the field when the model is not known in time: it is asked most when something is wrong. */
async function defaultModelForStatus(
  accessor: Pick<ProfilesAccessor, "getProfiles">,
  logger: StructuredLogger,
): Promise<string | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), STATUS_DEFAULT_MODEL_WAIT_MS);
  });
  const ask = async (): Promise<string | undefined> => {
    try {
      const { profiles } = await accessor.getProfiles();
      return profiles.find((profile) => profile.isDefault)?.model;
    } catch (error) {
      logger.warn("gateway.status.default-model-unavailable", { error: errorMessage(error) });
      return undefined;
    }
  };
  try {
    return await Promise.race([ask(), late]);
  } finally {
    clearTimeout(timer);
  }
}

import type { ChannelHealth } from "../../../contracts/channels/adapter.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import type { SessionStore } from "../../../contracts/sessions/store.js";
import type { ModelProfileEntry } from "../../../contracts/gateway/payloads.js";
import type {
  GatewayHealthPayload,
  KeepAliveReason,
  LaneHealth,
  NewerFormatFileStatus,
  SystemJobStatus,
} from "../../../contracts/gateway/payloads.js";
import type { MethodHandler } from "../handler-types.js";
import type { GatewayActivity } from "../../../contracts/gateway/protocol-mismatch.js";
import type { StatusNotice } from "../../../contracts/gateway/status-notices.js";

export function buildHealthHandlers(options: {
  sessionStore: SessionStore;
  modelProfiles?: ModelProfileEntry[];
  /**
   * The model a conversation runs on when none is picked, for `status` (`defaultModel`). When not injected, the one
   * marked in `modelProfiles` — the start-up list, which does not know a model only the provider lists (T-2167).
   */
  getDefaultModel?: () => Promise<string | undefined>;
  logger?: StructuredLogger;
  /**
   * Gateway residency reason collector, passed the same function as the idle check.
   * When not injected, `status` omits `pid` and `keepAlive`.
   */
  getKeepAliveReasons?: () => KeepAliveReason[];
  /** System job state per job and scope (data only). When not injected, `status` omits `systemJobs`. */
  getSystemJobs?: () => SystemJobStatus[];
  /** Session lane counts for `health` (`lanes`). When not injected, `health` omits `lanes`. */
  getLaneHealth?: () => LaneHealth;
  /**
   * Failed writes to the Gateway log file, for `health` and `status` (`logWriteErrors`). Read on every call.
   * When not injected (the log sink is not a file), both omit the field rather than report 0.
   */
  getLogWriteErrors?: () => number;
  /** Inbound connection state per channel, read on every call. When not injected, `health` omits `channels`. */
  getChannelHealth?: () => Record<string, ChannelHealth>;
  /** Whether the project list cannot be read right now, read on every `status` (T-1520). When not injected, never set. */
  getProjectRegistryUnreadable?: () => boolean;
  /**
   * The files kept read-only because of their format now, read on every `status` (T-1760). The field is set only
   * when there is one. When not injected, never set.
   */
  getNewerFormatFiles?: () => Promise<NewerFormatFileStatus[]>;
  /**
   * Failed writes of the conversation records, of the session store files (T-1544) and of the auth profile state
   * (T-1582) since start, read on every `status`. Each becomes its field only when above 0. When not injected, none is set.
   */
  getStoreWriteErrors?: () => { transcript: number; sessionStore: number; profileStore: number };
  /**
   * The status board's notices (T-1824), read on every `status`. The field is set only when there is one. When not
   * injected, never set. The fields above stay as they are for CLIs older than `notices`.
   */
  getNotices?: () => Promise<StatusNotice[]>;
  /** This Gateway's build identity, read once at start (T-1734). When not injected (unknown), `status` omits `build`. */
  buildIdentity?: string;
  /**
   * Attached clients and unfinished runs, computed on every `status` from the keep-alive reasons that call read.
   * When not injected, or without `getKeepAliveReasons` (the run count is unknown), `status` omits `activity`.
   */
  getActivity?: (reasons: readonly KeepAliveReason[]) => GatewayActivity;
}): Record<string, MethodHandler> {
  const {
    sessionStore,
    modelProfiles,
    getDefaultModel,
    logger,
    getKeepAliveReasons,
    getSystemJobs,
    getLaneHealth,
    getLogWriteErrors,
    getChannelHealth,
    getProjectRegistryUnreadable,
    getNewerFormatFiles,
    getStoreWriteErrors,
    getNotices,
    buildIdentity,
    getActivity,
  } = options;
  const startTime = Date.now();

  return {
    "health": async (): Promise<GatewayHealthPayload> => {
      const mem = process.memoryUsage();
      const { sessionCount } = sessionStore.getDiagnostics();
      logger?.info("gateway.health");
      return {
        uptime: Math.floor((Date.now() - startTime) / 1000),
        nodeVersion: process.version,
        memoryMb: Math.round(mem.rss / 1024 / 1024),
        activeSessions: sessionCount,
        registeredProviders: [...new Set((modelProfiles ?? []).map((p) => p.provider))],
        ...(getLaneHealth ? { lanes: getLaneHealth() } : {}),
        ...(getLogWriteErrors ? { logWriteErrors: getLogWriteErrors() } : {}),
        ...(getChannelHealth ? { channels: getChannelHealth() } : {}),
      };
    },

    "status": async () => {
      const { sessionCount } = sessionStore.getDiagnostics();
      logger?.info("gateway.status");
      const defaultModel = getDefaultModel
        ? await getDefaultModel()
        : (modelProfiles ?? []).find((p) => p.isDefault)?.model;
      // Awaited before the values below are read, so `keepAlive` and `activity` are as of the answer.
      const newerFormatFiles = (await getNewerFormatFiles?.()) ?? [];
      const storeWriteErrors = getStoreWriteErrors?.();
      const notices = (await getNotices?.()) ?? [];
      // Read once: `keepAlive` and the run count in `activity` describe the same moment.
      const keepAlive = getKeepAliveReasons?.();
      const activity = keepAlive !== undefined ? getActivity?.(keepAlive) : undefined;
      return {
        ok: true as const,
        uptime: Math.floor((Date.now() - startTime) / 1000),
        activeSessions: sessionCount,
        defaultModel,
        // Read by the `sponge gateway status` and `sponge chat` exit messages (`parseGatewayStatus`).
        ...(keepAlive !== undefined ? { pid: process.pid, keepAlive } : {}),
        // Read by `sponge gateway status` (one line per job). Never put into a prompt.
        ...(getSystemJobs ? { systemJobs: getSystemJobs() } : {}),
        // Read by `sponge gateway status` (a warning line when above 0).
        ...(getLogWriteErrors ? { logWriteErrors: getLogWriteErrors() } : {}),
        // Same value as `health`'s `channels`; read by `sponge gateway status` and `sponge chat` (a warning line).
        ...(getChannelHealth ? { channels: getChannelHealth() } : {}),
        // Read by `sponge gateway status` and `sponge chat` (a warning line). Only while it cannot be read.
        ...(getProjectRegistryUnreadable?.() === true ? { projectRegistryUnreadable: true as const } : {}),
        // Read by `sponge gateway status` and `sponge chat` (the start notice's words). Only when there is one.
        ...(newerFormatFiles.length > 0 ? { newerFormatFiles } : {}),
        // Read by `sponge gateway status` and `sponge chat` (a warning line each). Only once something was lost.
        ...(storeWriteErrors !== undefined && storeWriteErrors.transcript > 0
          ? { transcriptWriteErrors: storeWriteErrors.transcript }
          : {}),
        ...(storeWriteErrors !== undefined && storeWriteErrors.sessionStore > 0
          ? { sessionStoreWriteErrors: storeWriteErrors.sessionStore }
          : {}),
        ...(storeWriteErrors !== undefined && storeWriteErrors.profileStore > 0
          ? { profileStoreWriteErrors: storeWriteErrors.profileStore }
          : {}),
        // Read by the CLI's same-build check (`queryGatewayStatus`); `activity` decides whether replacing it is safe.
        ...(buildIdentity !== undefined ? { build: buildIdentity } : {}),
        ...(activity !== undefined ? { activity } : {}),
        // Read by `sponge gateway status`, `sponge chat` and `sponge doctor` in place of the health fields above.
        ...(notices.length > 0 ? { notices } : {}),
      };
    },
  };
}

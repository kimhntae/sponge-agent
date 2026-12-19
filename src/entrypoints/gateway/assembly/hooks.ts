/**
 * entrypoints/gateway/assembly/hooks.ts
 *
 * Assembly step 7 — registers four hooks: daily log auto-recording, provenance tracking, write watch, and
 * protected-set audit.
 * Runs after the session executor and before `AgentService` and model selection.
 * Awaited cells: none (the protected-set audit's delivery takes the notice delivery (`deliverNotice`)
 * and calls it at **hit time**) · Filled cells: none.
 *
 * **The registration order is the hook execution order.** After the last `register` call the whole order (user
 * hooks first, then these four) is logged as one `hooks.registered` line, and startup e2e checks it.
 */
import { createDailyLogRecorder } from "../../../app/projects/daily-log-recorder.js";
import { ALL_CHANNEL_DESCRIPTORS } from "../../../adapters/channels/descriptors.js";
import { createProtectedSetAuditor } from "../../../app/security/protected-set-auditor.js";
import { resolveAlertTarget } from "../../../app/security/security-alert-routing.js";
import { SECURITY_ALERT_EVENT } from "../../../contracts/gateway/security-alert.js";
import { createWriteGuardRecorder } from "../../../app/projects/write-guard-recorder.js";
import { normalizeStoreSessionKey } from "../../../core/routing/session-key.js";
import type { Foundation } from "./foundation.js";
import type { State } from "./state.js";
import type { ChannelsAndCron } from "./channels-cron.js";
import type { SessionExecutorAssembly } from "./session-executor.js";
import type { OutOfBandRecorder } from "./out-of-band.js";
import type { NoticeDelivery } from "../../../contracts/cron/delivery.js";

export function registerHooks(
  deps: Pick<Foundation, "logger" | "injectionScan" | "dataLayoutPaths" | "hookRegistry" | "locale"> &
    Pick<State, "projectStore" | "personalLayerWriter" | "structureReverted" | "commandOriginals" | "provenanceTracker" | "rollbackCandidates" | "skeletonNames"> &
    Pick<ChannelsAndCron, "cronScheduler"> &
    Pick<SessionExecutorAssembly, "sessionExecutor"> & { readonly deliverNotice: NoticeDelivery; readonly recordOutOfBand: OutOfBandRecorder },
): void {
  const {
    logger,
    locale,
    injectionScan,
    dataLayoutPaths,
    hookRegistry,
    projectStore,
    personalLayerWriter,
    structureReverted,
    commandOriginals,
    provenanceTracker,
    rollbackCandidates,
    skeletonNames,
    cronScheduler,
    sessionExecutor,
    deliverNotice,
    recordOutOfBand,
  } = deps;

  // D17 [conversation] auto-recording — after_run hook for owner-direct sessions (recorder checks trust)
  hookRegistry.register({
    name: "daily-log",
    handler: createDailyLogRecorder({
      store: projectStore,
      writer: personalLayerWriter,
      // The hook hands the run's key as a plain string (contracts); the executor takes a store key.
      getSessionTrust: (sessionKey) => sessionExecutor.getSessionTrust(normalizeStoreSessionKey(sessionKey)),
      channels: ALL_CHANNEL_DESCRIPTORS,
      logger: logger.child({ component: "daily-log" }),
    }),
  });

  // WS-3 provenance — records low-severity tool results per session. Must come before the write watch:
  // one bash call can print a phrase and append it to a managed file, and the write watch reads this
  // record on that same on_tool_result.
  hookRegistry.register({ name: "provenance", handler: provenanceTracker.handler });

  // Loop C write watch — pre-snapshot on on_tool_call, state recheck on on_tool_result
  hookRegistry.register({
    name: "write-guard",
    handler: createWriteGuardRecorder({
      store: projectStore,
      writer: personalLayerWriter,
      logger: logger.child({ component: "write-guard" }),
      injectionScan,
      onStructureReverted: (projectId) => structureReverted.add(projectId),
      // An older project's own entry under a skeleton name is the user's: the watch leaves that name alone.
      heldNames: (projectId) => skeletonNames.held(projectId),
      provenance: { ingestionsFor: provenanceTracker.ingestionsFor, candidates: rollbackCandidates },
      originals: commandOriginals,
    }),
  });

  // G4 guardrail self-modification defense — compares protected sets between before_run and after_run
  // (file hashes of config, hooks and tool policy). A
  // defense-in-depth against scripts that slip past G1 (ProtectedConfigHooksPolicy·denyWritePaths).
  // Repo-local config is out of scope (see the file header). On a hit, it warns on the user channel.
  // Channels and the WS server come later, so delivery resolves at call time (`deliverNotice`).
  hookRegistry.register({
    name: "protected-set-auditor",
    handler: createProtectedSetAuditor({
      configPaths: [
        dataLayoutPaths.configFile,
        dataLayoutPaths.toolPolicyFile,
      ],
      hookDirs: [dataLayoutPaths.userHooksDir],
      logger: logger.child({ component: "protected-set-auditor" }),
      locale,
      // The conversation the alert landed in keeps it, so asked about it the agent knows (T-232). One that
      // went to the inbox is kept when a window shows it.
      // A failed send is kept in the inbox by the delivery itself (T-857, T-1227).
      notify: async (sessionKey, text) => {
        const outcome = await deliverNotice({
          address: {
            kind: "origin",
            target: resolveAlertTarget(sessionKey, (key) => cronScheduler?.getJobBySessionKey(key), ALL_CHANNEL_DESCRIPTORS),
          },
          text,
          kind: SECURITY_ALERT_EVENT,
        });
        if (outcome.status !== "delivered") return;
        for (const key of new Set(outcome.landedKeys)) recordOutOfBand.record(key, "securityAlert", text);
      },
    }),
  });

  // Read from the registry, after the last registration: the line is the order the hooks will run in.
  logger.child({ component: "hook-registry" }).info("hooks.registered", { names: hookRegistry.names() });
}

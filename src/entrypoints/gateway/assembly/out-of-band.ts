/**
 * entrypoints/gateway/assembly/out-of-band.ts
 *
 * Assembly step 10: the notice delivery (`app/notifications/deliver-notice.ts` — the one path for cron results,
 * security alerts and notices, at an origin or an owner address, T-1227), plus cron result delivery and
 * job-removal cleanup. Which receiver gets what is decided in `app/notifications/`; this file only plugs in each
 * channel and the owner surfaces. Which conversation of an origin a text goes to is `app/projects/binding.ts`;
 * restoring the room from the key and recovering a deleted topic is the channel's (`OriginRoomDelivery`, T-1537).
 * It is called in three parts: the factory `createOutOfBandDelivery` runs **before hook registration**,
 * `wireCronDelivery` runs **after** the gateway exists, and `wireMissedRunNotice` runs after the channel
 * adapters are assembled (T-1009). The order of all three is visible on one screen of
 * `start.ts`. `createOutOfBandRecorder` is the one place a conversation keeps the other out-of-band messages
 * it was shown (security alerts, maintenance notices, inbox items — T-232); cron results keep their own line.
 * Cells waited on: `gateway` (the CLI/WS paths read it with `get()` at **delivery time**: the origin path throws
 * if it is empty, the owner's CLI surface counts as no open window). Cells filled: none.
 *
 * Turning the delivery into a factory is a pure move. Before the split, hook registration
 * referenced the declaration below it through function-declaration hoisting.
 * The factory call only creates a value (no IO, logging, or registration), so calling it earlier keeps
 * the side-effect order unchanged.
 */
import type { SessionEnd } from "../../../app/agent/session-end.js";
import { routeOutOfBandToProject, routeOutOfBandToRoom } from "../../../app/notifications/out-of-band-router.js";
import { resolveOriginConversation } from "../../../app/projects/binding.js";
import { createNoticeDelivery, type InboxAppender, type OwnerSurface } from "../../../app/notifications/deliver-notice.js";
import { cronText } from "../../../app/cron/cron-text.js";
import { CLI_MAIN_SESSION_REST, normalizeStoreSessionKey, storeSessionKey } from "../../../core/routing/session-key.js";
import type { CronDeliveryPort, CronDeliveryTarget, NoticeAddress, NoticeDelivery } from "../../../contracts/cron/delivery.js";
import { CronRunDelivery } from "../../../app/cron/run-delivery.js";
import { processTimeZone } from "../../../platform/locale/os-time-zone.js";
import type { Locale } from "../../../contracts/config/locale.js";
import {
  inboxRecordText,
  outOfBandRecordRunId,
  outOfBandRecordText,
  type OutOfBandRecordKind,
} from "../../../app/notifications/out-of-band-record.js";
import {
  NOTICE_KIND_POLICY,
  missedKindLiveEvent,
  type MissedNotificationKind,
  type MissedNotifications,
} from "../../../contracts/gateway/missed-notifications.js";
import type { createIdleRecheck } from "../keep-alive.js";
import type { Foundation } from "./foundation.js";
import type { State } from "./state.js";
import type { ChannelsAndCron } from "./channels-cron.js";
import type { GatewayCells } from "./cells.js";
import { hasConversationFileSender, hasOriginRoomDelivery } from "../../../contracts/channels/capabilities.js";
import type { OutgoingFile } from "../../../contracts/channels/file-send.js";
import type { MessageOpResult } from "../../../contracts/channels/message-ops.js";
import { errorMessage } from "../../../contracts/errors.js";

export function createOutOfBandDelivery(
  deps: Pick<Foundation, "logger" | "locale"> & Pick<State, "projectStore" | "missedInbox"> & Pick<ChannelsAndCron, "channels">,
  cells: Pick<GatewayCells, "gateway">,
) {
  const { logger, locale, projectStore, channels } = deps;
  const appendMissed = createInboxAppender(deps);

  // ---------------------------------------------------------------------------
  // Cron result delivery: sends results back to the channel that created the job.
  //
  // Without this wiring, cron run results never reach Telegram at all (the adapter
  // renders only the runs it submitted), and the WS broadcasts unregistered runs to every client.
  // Both are opposite symptoms of one gap: nothing knows who the message should go to.
  //
  // Security alerts (hits from the protected-set audit) and maintenance notices use the same delivery path;
  // only the kind differs (it picks the inbox kind and, through `missedKindLiveEvent`, the live event).
  //
  // It resolves to the session key of the conversation the text itself was posted into (`CronDeliveryPort`),
  // or `undefined` when none was: every send below records its key only when what it sent is the text, not
  // the one-line held notice.
  // ---------------------------------------------------------------------------
  const deliverOnce = async (
    target: CronDeliveryTarget,
    text: string,
    kind: MissedNotificationKind,
    appendMissed: InboxAppender,
  ): Promise<string | undefined> => {
    if (target.channelType === "telegram") {
      const adapter = channels.get("telegram");
      if (!adapter || !hasOriginRoomDelivery(adapter)) {
        logger.warn("cron.delivery.channel_absent", { channelType: target.channelType, wsEvent: missedKindLiveEvent(kind), kind });
        // Throwing lets the delivery keep the text in the inbox with the reason logged: a result (T-850) and a
        // missed-run notice (T-1009) are never lost silently because the adapter is not attached.
        throw new Error(`channel adapter absent: ${target.channelType}`);
      }
      const holdable = NOTICE_KIND_POLICY[kind].holdable;
      // The channel restores the room from the key and recovers a deleted topic; which conversation and project it
      // goes to is `binding.ts`, and whether it is sent or held is the router's. The stored origin key is passed
      // unchanged on every attempt: the project and the inbox entry follow it.
      const routed = adapter.routeToOriginRoom(target.sessionKey, text, {
        route: (room) =>
          routeOutOfBandToRoom(
            {
              // Read at delivery time, the way the adapter routes its messages.
              roomProject: () => resolveOriginConversation(projectStore, room, holdable).projectId,
              send: room.send,
              appendMissed,
              heldNotice: (projectId, heldKind) => heldNoticeLine(locale, projectId, heldKind),
              ...(room.toProjectTopic ? { toProjectTopic: room.toProjectTopic } : {}),
              logger,
            },
            target,
            kind,
            text,
          ),
        onRerouted: (resent, projectId) => logger.info("gateway.oob.rerouted_from_deleted_topic", { projectId, kind, resent }),
      });
      if (routed !== undefined) return routed;
      // Without a chat in the key there is nowhere in the channel to send it.
      logger.warn("cron.delivery.no_telegram_target", { wsEvent: missedKindLiveEvent(kind), kind, sessionKey: target.sessionKey });
      const notifyOwnerChat = adapter.notifyOwnerInConversation?.bind(adapter);
      if (resolveOriginConversation(projectStore, undefined, holdable).kind === "none" || !notifyOwnerChat) return undefined;
      // The owner's chat is where it landed, so that is the conversation that keeps it (T-232).
      return notifyOwnerChat(text);
    }
    // CLI/WS: sends only to the **window with the target project open**. Throws if the gateway
    // is not ready yet (during startup); the caller absorbs it into a failure log.
    const gateway = cells.gateway.get();
    if (!gateway) throw new Error("gateway not ready");
    // A window with the project open shows it beside the origin conversation; the inbox is no conversation.
    const pushed = routeOutOfBandToProject(
      {
        pushToProject: (projectId, event, payload) => gateway.pushToProject(projectId, event, payload),
        appendMissed,
        logger,
      },
      target,
      kind,
      text,
    );
    return pushed ? target.sessionKey : undefined;
  };

  // ---------------------------------------------------------------------------
  // The owner surfaces (T-1227): every open CLI window of the project, and each channel's owner chat (a project
  // topic in Telegram's topic mode). Read at delivery time — Telegram attaches after startup.
  // ---------------------------------------------------------------------------
  const cliWindows: OwnerSurface = {
    name: "cli",
    send: async (projectId, text, kind) => {
      const gateway = cells.gateway.get();
      if (!gateway) return undefined;
      const sessionKey = storeSessionKey({ projectId, rest: CLI_MAIN_SESSION_REST });
      // Every open window of the project shares one key, so the line is kept once there (T-232).
      return gateway.pushToProject(projectId, missedKindLiveEvent(kind), { sessionKey, text }) > 0 ? sessionKey : undefined;
    },
  };
  const ownerSurfaces = (): OwnerSurface[] => [
    cliWindows,
    // A channel without `notifyOwnerInConversation` is no surface for notices: its best-effort `notifyOwner`
    // cannot say whether anyone got it, and counting it as delivered would skip the inbox.
    ...[...channels.entries()].flatMap(([name, adapter]): OwnerSurface[] => {
      const notify = adapter.notifyOwnerInConversation?.bind(adapter);
      return notify ? [{ name, send: (projectId, text) => notify(text, projectId) }] : [];
    }),
  ];

  // The one delivery (`app/notifications/deliver-notice.ts`): it keeps what reaches nobody in the inbox, at most
  // once, and never rejects.
  return createNoticeDelivery({
    toOrigin: deliverOnce,
    ownerSurfaces,
    appendMissed,
    logger,
  });
}

/** The one-line held notice for a kind (`NOTICE_KIND_POLICY.heldCopy`); a kind never held gets the result line. */
export function heldNoticeLine(locale: Locale, projectId: string, kind: MissedNotificationKind): string {
  const text = cronText(locale);
  return NOTICE_KIND_POLICY[kind].heldCopy === "notice" ? text.heldNoticeNotice(projectId) : text.heldNotice(projectId);
}

/**
 * The one judgement of which projects keep an inbox, shared by out-of-band routing and a cron result whose
 * delivery failed (T-850). Archived projects get no inbox even if the directory remains: no window can reopen
 * to read it.
 */
export function createInboxAppender(deps: Pick<State, "projectStore" | "missedInbox">): InboxAppender {
  const { projectStore, missedInbox } = deps;
  return (projectId, item) => {
    const registry = projectStore.loadRegistry();
    return registry.ok && registry.value.projects[projectId] !== undefined && missedInbox.append(projectId, item);
  };
}

/**
 * Keeps an out-of-band message in the conversation the user saw it in (T-232): a security alert or a
 * maintenance notice where it landed, and inbox items when a window or chat shows them. The lines are
 * queued behind that conversation's own work, like a cron result's (`wireCronDelivery`), so a run in
 * progress keeps its lines together. A failed append is logged, never thrown: the user already has the message.
 */
export function createOutOfBandRecorder(deps: Pick<Foundation, "logger"> & Pick<State, "runtime"> & { readonly timeZone?: string }) {
  const { logger, runtime } = deps;
  const timeZone = processTimeZone(deps.timeZone);
  const append = (sessionKey: string, kind: string, text: string): void => {
    runtime.appendAfterSessionWork(normalizeStoreSessionKey(sessionKey), text, outOfBandRecordRunId()).catch((error: unknown) => {
      logger.warn("gateway.oob.record_failed", {
        sessionKey,
        kind,
        reason: errorMessage(error),
      });
    });
  };
  return {
    record(sessionKey: string, kind: OutOfBandRecordKind, text: string): void {
      append(sessionKey, kind, outOfBandRecordText(kind, text));
    },
    /** One line per item, oldest first, each with the time it happened. */
    recordInbox(sessionKey: string, missed: Pick<MissedNotifications, "items">): void {
      for (const item of missed.items) append(sessionKey, `inbox:${item.kind}`, inboxRecordText(item, timeZone));
    },
  };
}

export type OutOfBandRecorder = ReturnType<typeof createOutOfBandRecorder>;

/**
 * Cron result delivery and job-removal cleanup. Wired **after** the gateway exists, because
 * `recheckIdle` reads the gateway cell and must not run before then.
 * With cron disabled (no `cronScheduler`), it does nothing.
 */
export function wireCronDelivery(
  deps: Pick<Foundation, "logger" | "locale"> &
    Pick<State, "runtime" | "sessionStore"> &
    Pick<ChannelsAndCron, "cronScheduler"> &
    Partial<Pick<ChannelsAndCron, "channels" | "scheduledResultFiles">> & {
      readonly deliverNotice: NoticeDelivery;
      readonly recheckIdle: ReturnType<typeof createIdleRecheck>;
      /** The gateway's one session end (`app/agent/session-end.ts`), shared with reset, delete and project removal. */
      readonly sessionEnd: SessionEnd;
    },
): void {
  const { logger, locale, runtime, sessionStore, cronScheduler, channels, scheduledResultFiles, deliverNotice, recheckIdle, sessionEnd } =
    deps;

  // A scheduled run's attached file goes to the conversation its result landed in (T-1863). Telegram is the one
  // channel that shows files and tells its own keys apart; a terminal key gets its refusal, so the result goes alone.
  const sendFile = async (sessionKey: string, file: OutgoingFile): Promise<MessageOpResult> => {
    const adapter = channels?.get("telegram");
    if (!hasConversationFileSender(adapter)) return { ok: false, reason: "no channel here can receive files" };
    return adapter.sendFileTo(sessionKey, file);
  };

  // A result that reaches no conversation is kept in the inbox by the delivery itself (T-850, T-1227), with the
  // paths of its files when it carried any (T-1914).
  const cronDeliveryPort: CronDeliveryPort = {
    deliver: (target, text, files, format = "markdown") =>
      deliverNotice({ address: { kind: "origin", target }, text, kind: "cronResult", format, ...(files !== undefined ? { files } : {}) }),
  };

  if (cronScheduler) {
    const scheduler = cronScheduler;
    const runDelivery = new CronRunDelivery({
      subscribe: (listener) => runtime.onEvent(listener),
      port: cronDeliveryPort,
      logger: logger.child({ component: "cron-delivery" }),
      locale,
      getJob: (sessionKey) => scheduler.getJobBySessionKey(sessionKey),
      onRunSettled: (...ending) => scheduler.settleRun(...ending),
      holdForRetry: (sessionKey, failure) => scheduler.holdForRetry(sessionKey, failure),
      // Queued behind the conversation's own work, so a run in progress there keeps its lines together.
      recordInConversation: (sessionKey, text, runId) => {
        runtime.appendAfterSessionWork(normalizeStoreSessionKey(sessionKey), text, runId).catch((error: unknown) => {
          logger.warn("cron.run.record_failed", {
            sessionKey,
            reason: errorMessage(error),
          });
        });
      },
      sendFile,
      ...(scheduledResultFiles ? { files: scheduledResultFiles } : {}),
    });
    runDelivery.start();
    scheduler.setHeldFailureDelivery((sessionKey, firstLine) => runDelivery.deliverHeldFailure(sessionKey, firstLine));

    // When a job is removed, its dedicated session is not kept either, to prevent orphaned transcripts.
    scheduler.setOnJobRemoved((jobId, sessionKey) => {
      // If the last schedule is gone, there may be no reason to stay; exits when no CLI is attached.
      recheckIdle("job-removed");
      // The scheduler hands the job's stored key (a plain string); the runtime takes a store key.
      const key = normalizeStoreSessionKey(sessionKey);
      runtime.clearSessionTranscript(key);
      // The rest of the session (grants, bypass, executor state, shell) ends like any other; it never rejects.
      void sessionEnd(key, "job-removed");
      void sessionStore.deleteSession(sessionKey).catch((error: unknown) => {
        logger.warn("cron.session.cleanup_failed", {
          jobId,
          sessionKey,
          reason: errorMessage(error),
        });
      });
    });
  }
}

/**
 * Hands every scheduler notice to the notice delivery: the ones collected at startup (missed runs T-873, a missed
 * one-shot and a cut-off run T-1227, unreadable jobs T-1235, no next run T-1221) and the ones raised later. Wired
 * **after** the channel adapters are assembled (T-1009): the scheduler starts before Telegram is attached, and a
 * notice sent before that finds no adapter. Telegram on, off, or failed to start — the notice goes by whatever
 * `channels` holds then; one that reaches nobody is kept in the project's inbox by the delivery. Each conversation
 * that shows a notice keeps it once (T-232, T-236).
 */
export function wireMissedRunNotice(
  deps: Pick<ChannelsAndCron, "cronScheduler"> & { readonly deliverNotice: NoticeDelivery; readonly recordOutOfBand: OutOfBandRecorder },
): void {
  const { cronScheduler, deliverNotice, recordOutOfBand } = deps;
  if (!cronScheduler) return;
  cronScheduler.setMissedRunNotifier(async (address, text) => {
    const outcome = await deliverNotice({ address, text, kind: "notice" });
    if (outcome.status !== "delivered") return;
    for (const key of new Set(outcome.landedKeys)) recordOutOfBand.record(key, "notice", text);
  });
}

/**
 * Tells the owner one line about a project, from code, at the `owner` address of the notice delivery (T-1227):
 * every surface attached now — an open CLI window of the project, the owner's Telegram chat (that project's topic
 * in topic mode). Kept in the project's inbox only when no surface took it, so a line the owner already saw does
 * not come back as a missed one. A line that could be kept nowhere is logged as `failedEvent`. Never rejects.
 * The one owner notice path for lines told from code: a structure proposal and a system job failure streak
 * (`maintenance.ts`), a damaged user-data store (`wireUserStoreDamageNotice`, T-1318), and a channel that stopped
 * receiving (`assembly/telegram.ts`, T-1550 — that channel passed in `skipSurfaces`).
 */
export async function notifyOwnerEverywhere(
  deps: Pick<Foundation, "logger"> & { readonly deliverNotice: NoticeDelivery; readonly recordOutOfBand: OutOfBandRecorder },
  projectId: string,
  line: string,
  failedEvent: string,
  skipSurfaces?: readonly string[],
): Promise<void> {
  const address: NoticeAddress = skipSurfaces ? { kind: "owner", projectId, skipSurfaces } : { kind: "owner", projectId };
  const outcome = await deps.deliverNotice({ address, text: line, kind: "notice" });
  if (outcome.status === "lost") deps.logger.warn(failedEvent, { projectId, reason: outcome.reason });
  if (outcome.status !== "delivered") return;
  // Each conversation that shows the line keeps it once (T-232); every open CLI window of the project shares
  // one key. A line kept in the inbox is recorded when a window shows it.
  for (const key of new Set(outcome.landedKeys)) deps.recordOutOfBand.record(key, "notice", line);
}

/**
 * Connects the user-data store damage notices (T-1318) to the owner notice path. Wired after the channel adapters,
 * like `wireMissedRunNotice` (T-1009): what the stores reported during startup waits until now, so it reaches
 * the owner's Telegram chat instead of only the inbox.
 */
export function wireUserStoreDamageNotice(
  deps: Pick<Foundation, "logger"> &
    Pick<State, "userStoreDamage"> & { readonly deliverNotice: NoticeDelivery; readonly recordOutOfBand: OutOfBandRecorder },
): void {
  deps.userStoreDamage.connect((projectId, text) =>
    notifyOwnerEverywhere(deps, projectId, text, "user_store.damage_notice.notify_failed"),
  );
}

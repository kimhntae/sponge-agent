/**
 * adapters/gateway/handlers/session-init-handler.ts
 *
 * `session.init`: right after a CLI window connects, it attaches the window to its session and answers with what
 * the window needs to draw (store key, trust, bypass state, missed notices, Telegram binding, workspace folder,
 * running jobs, recent turns).
 *
 * (PM-14, PM-16) The requested key is normalized once, and that store key is used for the attach, the log, and
 * the reply. Session state is written only through the single `attachSession` call — no individual setters. A
 * session key owned by another channel is rejected without writing anything (warning log
 * `gateway.session.init.channel_owned_key`), and a rejected connection does not get the session recorded on it.
 *
 * The app-layer lookups (which project the CLI chat room is bound to, where a session's home folder is) are
 * injected by the Gateway assembly; this file only knows the RPC.
 *
 * An inbox item can keep the files its held result had (T-1914). A terminal cannot receive files, so each one becomes
 * a line with its path at the end of the item's text, and the `files` field is taken off before the answer: the wire
 * item has no such field, and the CLI drops the whole answer when one item does not fit (`parseSessionInitOk`).
 */
import { parseSessionInitParams } from "../../../contracts/gateway/params.js";
import type { SessionTrust } from "../../../contracts/projects/context.js";
import type { RegistryParseResult } from "../../../contracts/projects/registry.js";
import type { MissedNotifications } from "../../../contracts/gateway/missed-notifications.js";
import type { DeliverMissed } from "../../../contracts/projects/missed-delivery.js";
import type { InboxBatch } from "../../../contracts/projects/missed-inbox-file.js";
import type { SystemJobStatus } from "../../../contracts/gateway/payloads.js";
import type { CronJobSnapshot } from "../../../contracts/cron/activity.js";
import type { Locale } from "../../../contracts/config/locale.js";
import {
  storeSessionKey,
  CLI_MAIN_SESSION_REST,
  normalizeStoreSessionKey,
  type StoreSessionKey,
} from "../../../core/routing/session-key.js";
import { describeSessionKey } from "../../../core/routing/session-key-view.js";
import { ownerCommandText } from "../../../core/commands/owner-command-text.js";
import { resolveChannelPresence } from "../../../core/projects/channel-presence.js";
import { conversationKindOf } from "../../../core/sessions/conversation-kind.js";
import type { SeatEnterOptions } from "../../../contracts/sessions/store.js";
import { runningSystemJobsFor } from "../../../core/system-jobs/status.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { CHANNEL_DESCRIPTORS } from "../../channels/descriptors.js";
import type { MethodHandler } from "../handler-types.js";
import { handlerText } from "./handler-text.js";

/** The channel label a CLI window's turns carry (shown to other seats as `[cli]`). */
const CLI_CHANNEL = "cli";

export type SessionInitHandlerDeps = {
  readonly logger: StructuredLogger;
  readonly locale: Locale;
  /**
   * The project the CLI chat room is bound to (`lastProject`), creating `daily` on first use (D7·D18).
   * `unreadable`: the project registry could not be read, so nothing was created (T-1682).
   */
  readonly resolveCliProject: () => { ok: true; projectId: string } | { ok: false; reason: string; unreadable?: true };
  /** Records cwd, owner and trust in one step; refuses a key owned by another channel. */
  readonly attachSession: (
    sessionKey: StoreSessionKey,
    attach: { ownerVerified: boolean; cwd: string },
  ) => { ok: true; trust: SessionTrust } | { ok: false; reason: "channel_owned_key" };
  /**
   * Points the seat at a conversation (`SessionStore.enterSeat`): a new seat joins the owner's latest
   * conversation, and `follow` moves an existing one to it when it changed since the seat last looked.
   */
  readonly enterSeat: (sessionKey: StoreSessionKey, options: SeatEnterOptions) => void;
  /**
   * Delivers a project's missed-notification inbox (`createMissedDelivery`): taken, handed to the send this
   * handler gives (keeping it in the window's conversation), put back when that throws, and let go for good
   * once it is kept.
   */
  readonly deliverMissed: DeliverMissed;
  /** Keeps the inbox items a window is handed in that window's conversation (T-232). */
  readonly recordInbox: (sessionKey: string, missed: Pick<MissedNotifications, "items">) => void;
  readonly loadRegistry: () => RegistryParseResult;
  /** The session's home folder (project-fs-boundary D-A6). */
  readonly workspaceDir: (sessionKey: StoreSessionKey) => string;
  /** System job state, read at answer time. */
  readonly systemJobs: () => readonly SystemJobStatus[];
  /**
   * Whether `/bypass` is on for the store key (the in-memory bypass store). Read with the normalized key, the
   * one bypass is recorded under, so the window's status line shows the server's state (T-1213).
   */
  readonly bypassOn: (sessionKey: StoreSessionKey) => boolean;
  /** A project's user schedules; absent when the Gateway has no scheduler. */
  readonly cronJobsFor?: (projectId: string) => CronJobSnapshot[];
};

export function buildSessionInitHandler(deps: SessionInitHandlerDeps): Record<string, MethodHandler> {
  const { logger, locale, resolveCliProject, attachSession, deliverMissed, recordInbox, loadRegistry, workspaceDir } = deps;

  const sessionInit: MethodHandler = async (params, context) => {
    const parsed = parseSessionInitParams(params);
    if (!parsed.ok) return { ok: false, reason: parsed.reason };
    const { sessionKey: requested, cwd, wantsMissed, wantsRecent, channelKey: windowKey } = parsed.value;
    // Only the server-side verdict is trusted for owner (D16); the client's isOwner claim is ignored.
    const isOwner = context?.remoteTrusted ?? false;
    // One store key for the whole attach. A run looks its session up by the normalized key, so recording
    // the client's spelling would lose the owner record for that run. The CLI adopts the returned key, so
    // its later requests use the same spelling.
    let sessionKey: StoreSessionKey;
    if (requested) {
      sessionKey = normalizeStoreSessionKey(requested);
    } else {
      const resolved = resolveCliProject();
      // An unreadable registry is told in the `/project list` words, which the window shows on its first join.
      if (!resolved.ok) return { ok: false, reason: resolved.unreadable ? ownerCommandText(locale).project.unreadable : resolved.reason };
      sessionKey = storeSessionKey({ projectId: resolved.projectId, rest: CLI_MAIN_SESSION_REST });
    }
    // Records cwd, owner, and trust in one step. Trust uses the same computation as a run (in the executor).
    // A session key owned by another channel is rejected without writing anything. The client picks the key,
    // so applying the 1:1 WS assumption would record a Telegram session as owned 1:1 (spec PM-14, PM-16).
    const attached = attachSession(sessionKey, { ownerVerified: isOwner, cwd });
    if (!attached.ok) {
      logger.warn("gateway.session.init.channel_owned_key", { sessionKey });
      return { ok: false, reason: handlerText(locale).session.channelOwnedKey };
    }
    const trust = attached.trust;
    // Joins a conversation before anything reads the seat (the catch-up below shows its turns). Only opening
    // a window or switching project (`wantsRecent`) follows the owner's latest conversation; a reconnect keeps
    // the conversation the window is showing (design D7).
    deps.enterSeat(sessionKey, {
      kind: conversationKindOf(sessionKey, trust),
      channel: CLI_CHANNEL,
      pinned: false,
      follow: wantsRecent === true,
    });
    // The project this connection opens; out-of-band notices (cron results, security warnings) route by it.
    // A `project.use` switch also overwrites it here, because the CLI calls session.init again.
    // The session key goes on the connection too, so a run from any window of this session reaches this one (T-233).
    const projectId = describeSessionKey(sessionKey).projectId;
    context?.connection?.attachSession(sessionKey);
    // The window's own key, so its `project.*` requests are answered for the project it shows (T-422).
    if (windowKey !== undefined) context?.connection?.attachWindow(windowKey);
    // Hands over and empties the project inbox only for CLIs that show it (wantsMissed); old CLIs
    // are skipped. The window shows them in this conversation, so being kept there is their delivery (T-232,
    // T-1229): the inbox lets them go only after that. Every CLI window of the project shares this key, and the
    // inbox is emptied by the first one, so each item is kept once.
    let missed: MissedNotifications | undefined;
    if (wantsMissed === true) {
      const fileLine = handlerText(locale).session.missedFileTerminal;
      const delivery = await deliverMissed(projectId, (taken) => {
        recordInbox(sessionKey, forTerminal(taken, fileLine));
        return true;
      });
      if (delivery.kind === "delivered") missed = forTerminal(delivery.missed, fileLine);
      if (delivery.kind === "failed") {
        // What was taken went back to the inbox, so the next window gets it; this one opens without it.
        logger.warn("gateway.session.init.missed_deliver_failed", {
          sessionKey,
          error: delivery.error,
          restored: delivery.restored,
          ...(delivery.putBackError !== undefined ? { putBackError: delivery.putBackError } : {}),
        });
      }
    }
    const registryResult = loadRegistry();
    const telegramBound = registryResult.ok
      ? resolveChannelPresence(registryResult.value.lastProject, projectId, CHANNEL_DESCRIPTORS.telegram.isBindingKey)
      : undefined;
    logger.info("gateway.session.init", {
      sessionKey,
      cwd,
      isOwner,
      reach: trust.reach,
      trust: trust.trust,
      telegramBound,
      missedCount: missed?.items.length ?? 0,
    });
    return {
      ok: true,
      sessionKey,
      trust,
      // Always sent: the CLI shows the server's bypass state, never what it remembers typing.
      bypass: deps.bypassOn(sessionKey),
      ...(missed ? { missed } : {}),
      ...(telegramBound !== undefined ? { telegramBound } : {}),
      // Shows the session's home, not the directory where the CLI was started (project-fs-boundary D-A6).
      workspaceDir: workspaceDir(sessionKey),
      // Read at this moment, so a run that started before this CLI connected still shows (T-184).
      runningSystemJobs: runningSystemJobsFor(deps.systemJobs(), projectId),
      // This project's schedules, so a run or countdown that began before this CLI connected shows (T-185).
      ...(deps.cronJobsFor ? { cronJobs: deps.cronJobsFor(projectId) } : {}),
      // A new window starts from the session's recent turns and joins a run in progress (T-234).
      ...(wantsRecent === true ? context?.connection?.gateway.sessionCatchUp?.(sessionKey) : {}),
    };
  };

  return { "session.init": sessionInit };
}

/**
 * The batch as a terminal shows it: each kept file a line with its path at the end of its item. The fields only the
 * inbox file has (`files`, `format`) come off: a window drops an answer with a field it does not know.
 */
function forTerminal(batch: InboxBatch, fileLine: (path: string) => string): MissedNotifications {
  const items = batch.items.map(({ files, format: _format, ...item }) =>
    files === undefined ? item : { ...item, text: [item.text, ...files.map((file) => fileLine(file.path))].join("\n") },
  );
  return { ...batch, items };
}

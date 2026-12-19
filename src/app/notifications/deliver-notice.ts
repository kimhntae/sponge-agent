/**
 * app/notifications/deliver-notice.ts
 *
 * The one delivery of a notice that is not a run's answer (T-1227): cron results, security alerts, missed-run
 * notices, system job warnings and structure proposals. Two kinds of address (`NoticeAddress`), three endings
 * (`DeliveryOutcome`), and it **never rejects**. Before it there were two paths with their own failure handling —
 * three copies of "a failed send goes to the inbox" and one caller with none — so a notice was lost when it went
 * out before Telegram was attached, a system notice came twice (Telegram, and again from the inbox), and a failed
 * owner send was only logged. The inbox fallback, keeping a text at most once, and the loss log now live here.
 *
 *  - `origin`: the conversation that made it. How it is routed there (a room on another project, a topic, a
 *    deleted topic) is the transport's (`toOrigin`, assembled in `entrypoints/gateway/assembly/out-of-band.ts`
 *    from `out-of-band-router.ts`). The transport may already keep it in the inbox; then it is `held` and never
 *    kept again. When it throws or keeps it nowhere, the text goes to its project's inbox here.
 *  - `owner`: every surface attached now is tried (open CLI windows of the project, each channel's owner chat —
 *    a project topic in Telegram's topic mode). **If any surface takes it, it is not kept** — the owner already
 *    has it. Only when none does is it kept in the project's inbox, under the project's CLI main key. Surfaces
 *    named in `skipSurfaces` are not tried (a notice about a channel that stopped receiving — T-1550).
 *
 * Recording a delivered text in the conversations it landed in (T-229, T-232) stays with the callers: the lines
 * differ by kind (a cron result has its own header and run id). Channels are injected; this module knows none.
 *
 * A notice's `files` (a scheduled result's, T-1914) are put on the inbox item here, whichever of the two places keeps
 * it — the transport's `appendMissed` (wrapped per call) or `holdOrLose` — so the transports never learn about files.
 * Without files the item has no `files` field at all, the shape older builds read. The mark of a Markdown text (`format`,
 * T-2014) is put on the item in the same place, for the same reason.
 */
import type { OutgoingFile } from "../../contracts/channels/file-send.js";
import type { TextFormat } from "../../contracts/channels/text-format.js";
import type { DeliveryOutcome, NoticeDelivery, CronDeliveryTarget } from "../../contracts/cron/delivery.js";
import type { MissedNotificationKind } from "../../contracts/gateway/missed-notifications.js";
import type { HeldFile, InboxItem } from "../../contracts/projects/missed-inbox-file.js";
import { CLI_MAIN_SESSION_REST, projectIdOfSessionKey, storeSessionKey } from "../../core/routing/session-key.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import { errorMessage } from "../../contracts/errors.js";

/** Queues one item in a project's inbox; false when the project cannot keep one (`MissedInbox.append`). */
export type InboxAppender = (projectId: string, item: InboxItem) => boolean;

/** What a notice carries beyond its text, kept on the inbox item when the text is held. */
type Kept = { readonly files: readonly OutgoingFile[] | undefined; readonly format: TextFormat | undefined };

/** The item with what the notice carries kept on it; a field with nothing to say (no files, plain text) is left out. */
function withKept(plain: InboxItem, { files, format }: Kept): InboxItem {
  const item: InboxItem = format === "markdown" ? { ...plain, format } : plain;
  if (files === undefined || files.length === 0) return item;
  const held: HeldFile[] = files.map((file) => ({
    path: file.path,
    name: file.name,
    kind: file.kind,
    ...(file.caption !== undefined ? { caption: file.caption } : {}),
  }));
  return { ...item, files: held };
}

/**
 * One place the owner can be told right now. Resolves to the key of the conversation it landed in, `null` when it
 * landed without naming one, `undefined` when this surface has no one to tell now (no open window, no owner set).
 * Rejects when the send failed.
 */
export type OwnerSurface = {
  readonly name: string;
  send(projectId: string, text: string, kind: MissedNotificationKind): Promise<string | null | undefined>;
};

export type NoticeDeliveryDeps = {
  /**
   * Posts the text toward its origin conversation and resolves to the key it landed in, or `undefined` when no
   * conversation took it. It may keep the text in the inbox through the `appendMissed` it is given (the room then
   * gets a one-line held notice). Throws when the send failed.
   */
  toOrigin: (target: CronDeliveryTarget, text: string, kind: MissedNotificationKind, appendMissed: InboxAppender) => Promise<string | undefined>;
  /** The owner surfaces attached at delivery time (read on every call: channels attach after startup). */
  ownerSurfaces: () => readonly OwnerSurface[];
  appendMissed: InboxAppender;
  logger: StructuredLogger;
  now?: () => number;
};

export function createNoticeDelivery(deps: NoticeDeliveryDeps): NoticeDelivery {
  const { logger } = deps;
  const now = deps.now ?? Date.now;

  /** An inbox write that throws counts as not kept: the delivery still never rejects. */
  const append: InboxAppender = (projectId, item) => {
    try {
      return deps.appendMissed(projectId, item);
    } catch (error) {
      logger.warn("gateway.notice.hold_failed", { projectId, kind: item.kind, reason: errorMessage(error) });
      return false;
    }
  };

  /** The last place a text that reached no conversation can go. */
  const holdOrLose = (
    projectId: string,
    sessionKey: string,
    kind: MissedNotificationKind,
    text: string,
    why: string,
    kept: Kept,
  ): DeliveryOutcome => {
    if (append(projectId, withKept({ kind, sessionKey, text, ts: now() }, kept))) {
      // The same event a CLI notice queued for want of a window logs (`out-of-band-router.ts`): one meaning, one name.
      logger.info("gateway.oob.queued_missed", { projectId, kind, why });
      return { status: "held" };
    }
    logger.warn("gateway.notice.lost", { projectId, kind, reason: why });
    return { status: "lost", reason: why };
  };

  const toOrigin = async (
    target: CronDeliveryTarget,
    text: string,
    kind: MissedNotificationKind,
    kept: Kept,
  ): Promise<DeliveryOutcome> => {
    const projectId = projectIdOfSessionKey(target.sessionKey);
    let held = false;
    const appendForCall: InboxAppender = (p, item) => {
      const queued = append(p, withKept(item, kept));
      if (queued) held = true;
      return queued;
    };
    let landed: string | undefined;
    let failure: string | undefined;
    try {
      landed = await deps.toOrigin(target, text, kind, appendForCall);
    } catch (error) {
      failure = errorMessage(error);
    }
    if (landed !== undefined) return { status: "delivered", landedKeys: [landed] };
    // Already kept: a later failure can only be the one-line held notice — keeping it again would show it twice.
    if (held) {
      if (failure !== undefined) logger.warn("gateway.oob.held_notice_failed", { projectId, kind, reason: failure });
      return { status: "held" };
    }
    if (failure !== undefined) logger.warn("gateway.oob.delivery_failed", { projectId, kind, reason: failure });
    return holdOrLose(projectId, target.sessionKey, kind, text, failure ?? "no_receiver", kept);
  };

  const toOwner = async (
    projectId: string,
    text: string,
    kind: MissedNotificationKind,
    skip: readonly string[] | undefined,
    format: TextFormat | undefined,
  ): Promise<DeliveryOutcome> => {
    // A skipped surface is not tried, so it can never count as having taken the text.
    const surfaces = deps.ownerSurfaces().filter((surface) => !skip?.includes(surface.name));
    const results = await Promise.all(
      surfaces.map(async (surface) => {
        try {
          return { reached: true as const, key: await surface.send(projectId, text, kind) };
        } catch (error) {
          logger.warn("gateway.notify_owner.failed", { channel: surface.name, projectId, kind, error: errorMessage(error) });
          return { reached: false as const };
        }
      }),
    );
    const landedKeys = new Set<string>();
    let reached = false;
    for (const result of results) {
      if (!result.reached || result.key === undefined) continue;
      reached = true;
      if (result.key !== null) landedKeys.add(result.key);
    }
    if (reached) return { status: "delivered", landedKeys: [...landedKeys] };
    return holdOrLose(projectId, storeSessionKey({ projectId, rest: CLI_MAIN_SESSION_REST }), kind, text, "no_owner_surface", { files: undefined, format });
  };

  return async ({ address, text, kind, files, format }) => {
    try {
      // The owner address takes no files: no caller sends any there.
      return address.kind === "origin"
        ? await toOrigin(address.target, text, kind, { files, format })
        : await toOwner(address.projectId, text, kind, address.skipSurfaces, format);
    } catch (error) {
      // Nothing above should throw; this keeps the never-rejects contract if a dependency does.
      const reason = errorMessage(error);
      const projectId = address.kind === "owner" ? address.projectId : projectIdOfSessionKey(address.target.sessionKey);
      logger.warn("gateway.notice.lost", { projectId, kind, reason });
      return { status: "lost", reason };
    }
  };
}

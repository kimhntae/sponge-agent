/**
 * app/projects/daily-log-recorder.ts
 *
 * D17 [conversation] automatic logging — after_run hook subscriber.
 *
 * When a run ends (completed/error/aborted), the harness mechanically appends one line
 * to the daily log. It does not record tool calls or output (that is the transcript's role).
 * An answer written over several tool turns is cut from its last turn's text, so the line holds the conclusion and
 * not what was said before the tools (T-2002); the whole answer stays in the transcript.
 * Only sessions the owner is currently chatting in are recorded (consistent with D16 write
 * isolation — trust coordinates are looked up as the server determined them at run time).
 * An append failure does not affect the run, but it is always logged (no silent failures).
 */
import type { HookHandler } from "../../contracts/hooks/hook-types.js";
import type { ChannelDescriptor } from "../../contracts/channels/descriptor.js";
import { LOCAL_CHANNEL_TYPE } from "../../contracts/channels/local-channel.js";
import { NARROWEST_TRUST, type SessionTrust } from "../../contracts/projects/context.js";
import { trustCapabilities } from "../../core/security/trust-capabilities.js";
import { lastTextOf } from "../../core/text/last-turn-excerpt.js";
import { formatConversationEntry } from "../../core/projects/daily-log.js";
import {
  parseProjectSessionKey,
} from "../../core/routing/session-key-utils.js";
import { projectIdOfSessionKey } from "../../core/routing/session-key.js";
import type { PersonalLayerWriter } from "../../platform/projects/personal-layer-writer.js";
import type { ProjectStore } from "../../platform/projects/store.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import { errorMessage } from "../../contracts/errors.js";

/**
 * Human-readable channel label for a session: the label of the remote channel that owns the key (the same
 * verdict as channel ownership), otherwise the first segment of the sessionKey rest, otherwise the local channel
 * name (`cli`). The context assembly uses the same function to leave a session's own entries out of its prompt
 * (`withoutChannelEntries`).
 */
export function channelLabel(sessionKey: string, channels: readonly ChannelDescriptor[]): string {
  const owner = channels.find((descriptor) => descriptor.ownsSessionKey(sessionKey));
  if (owner) return owner.label;
  const rest = parseProjectSessionKey(sessionKey)?.rest ?? "";
  const first = rest.split(":")[0] ?? "";
  return first || LOCAL_CHANNEL_TYPE;
}

export function createDailyLogRecorder(options: {
  store: ProjectStore;
  /** Only the append capability: this recorder must not be able to replace memory.md. */
  writer: Pick<PersonalLayerWriter, "appendDailyLog">;
  getSessionTrust: (sessionKey: string) => SessionTrust | undefined;
  /** Every remote channel of the build; their sessions are labelled by channel name. */
  channels: readonly ChannelDescriptor[];
  logger: StructuredLogger;
  now?: () => Date;
}): HookHandler {
  const { store, writer, getSessionTrust, channels, logger } = options;

  return async (ctx) => {
    if (ctx.point !== "after_run") return;
    const payload = ctx.payload;
    const sessionKey = payload.sessionKey;

    // Records only the main session (no verdict = shared, fail-closed)
    if (!trustCapabilities((getSessionTrust(sessionKey) ?? NARROWEST_TRUST).trust).personalWrite) return;

    const projectId = projectIdOfSessionKey(sessionKey);
    if (!store.loadManifest(projectId).ok) return; // Unregistered project — do not create a file

    const at = options.now?.() ?? new Date();
    const entry = formatConversationEntry({
      at,
      channel: channelLabel(sessionKey, channels),
      request: payload.requestSummary ?? payload.message,
      response: payload.responseSummary !== undefined
        ? lastTextOf(payload.responseSummary, payload.lastTextStart)
        : `[${payload.status ?? "completed"}]`,
    });

    try {
      writer.appendDailyLog(projectId, at, entry);
    } catch (error) {
      // No effect on the run result, but it is never silent.
      logger.error("project.dailylog.append_failed", {
        projectId,
        sessionKey,
        message: errorMessage(error),
      });
    }
  };
}

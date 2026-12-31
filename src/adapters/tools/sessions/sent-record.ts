/**
 * adapters/tools/sessions/sent-record.ts
 *
 * Who may open what the user sent, for the tools that open it again: `picture_view` (T-2231) and `received_file` (T-2409).
 * Two of the three checks are here, each enough to stop a call on its own; the third, the project, is the store's, which
 * reads below the session key's own project:
 * 1. The session: only where the owner is typing right now. The trust clamp hides the tools elsewhere
 *    (`readsOwnerRecords`), and this asks again, as a returned refusal like the policy's own.
 * 2. The conversation: only what a user line of the current run's conversation refers to. The conversation comes from the
 *    run, never from the model. The store alone would open anything of the project whose id was guessed, another
 *    conversation's included.
 *
 * **An unread record is not an empty one** (T-2259). The transcript read never throws; it says `complete: false` when a
 * file could not be read or a line was left out. Then neither "nothing was sent" nor "no such id" can be said, so a tool
 * answers both as a failed read. What was read is still served, a list marked as possibly short: one torn line stays
 * in the file for good, and refusing everything over it would close the tool for that conversation.
 *
 * A failed read is logged with its cause and told without it: the message would carry a path of the sealed state folder.
 */
import { errorCode, errorMessage } from "../../../contracts/errors.js";
import { MODEL_COPY } from "../../../contracts/model-copy/catalog.js";
import type { SessionTrust } from "../../../contracts/projects/context.js";
import type { TranscriptEntryShape } from "../../../contracts/runtime.js";
import { normalizeStoreSessionKey, type StoreSessionKey } from "../../../core/routing/session-key.js";
import { isTrustRoot } from "../../../core/routing/session-trust.js";
import { fillTemplate } from "../../../core/text/template.js";
import { localClockParts } from "../../../core/time/local-clock.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import type { TranscriptWhole } from "../../../platform/transcript/writer.js";
import { toolFailure } from "../define-tool.js";
import type { ToolSessionConversation } from "../session-handle.js";

export type SentRecordDeps = {
  /** Every record of one conversation, oldest first, and whether it was read whole (`JsonlTranscriptWriter.loadWhole`). */
  readonly load: (sessionKey: string, sessionId: string) => Promise<TranscriptWhole>;
  /** The current run's conversation; undefined before this session's first run. */
  readonly getConversation: () => ToolSessionConversation | undefined;
  readonly getTrust: () => SessionTrust;
  readonly logger?: StructuredLogger;
};

/** One tool's own words, and the event its failed reads are logged as. */
export type SentRecordVoice = {
  readonly event: "picture_view.read_failed" | "received_file.read_failed";
  readonly ownerOnly: string;
  readonly noConversation: string;
  readonly readFailed: string;
  /** What the log keeps of a failed read: the message, or the code alone where the message would hold a file's name. */
  readonly logs: "message" | "code";
};

export type SentRecord =
  | { readonly kind: "refused"; readonly text: string }
  | {
      readonly kind: "open";
      /** The project the store reads from. */
      readonly storeKey: StoreSessionKey;
      readonly entries: readonly TranscriptEntryShape[];
      readonly complete: boolean;
    };

/** Runs one read; a failure is logged with its cause and told to the model without it. */
export async function readingSent<T>(
  what: string,
  read: () => Promise<T>,
  voice: SentRecordVoice,
  logger: StructuredLogger | undefined,
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    logger?.warn(voice.event, { what, error: voice.logs === "code" ? (errorCode(error) ?? "unknown") : errorMessage(error) });
    throw toolFailure(voice.readFailed);
  }
}

/** The current run's conversation record, or the refusal for a session the owner is not typing in. */
export async function openSentRecord(deps: SentRecordDeps, voice: SentRecordVoice): Promise<SentRecord> {
  if (!isTrustRoot(deps.getTrust().trust)) return { kind: "refused", text: voice.ownerOnly };
  const conversation = deps.getConversation();
  if (conversation === undefined) throw toolFailure(voice.noConversation);
  const { sessionKey, sessionId } = conversation;
  const { entries, complete } = await readingSent("record", () => deps.load(sessionKey, sessionId), voice, deps.logger);
  // The cause is in the read's own warning; this one says which answer of this tool it reached.
  if (!complete) deps.logger?.warn(voice.event, { what: "record", error: "record read incomplete" });
  return { kind: "open", storeKey: normalizeStoreSessionKey(sessionKey), entries, complete };
}

const copy = MODEL_COPY.results.pictureView;

/** Local date, weekday and time: left to convert UTC itself, the model answered one day off (T-187). */
export function whenSent(message: { readonly atMs: number | undefined }, timeZone: string): string {
  if (message.atMs === undefined) return copy.unknownTime;
  const at = localClockParts(message.atMs, timeZone);
  return `${at.year}-${at.month}-${at.day} (${at.weekday}) ${at.hour}:${at.minute}`;
}

export function saidWith(message: { readonly said: string | undefined }): string {
  return message.said === undefined ? "" : fillTemplate(copy.said, { text: message.said });
}

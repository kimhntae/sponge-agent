/**
 * adapters/tools/sessions/picture-view-tool.ts
 *
 * `picture_view` — shows the model again a picture the user sent in an earlier turn (T-2231). A picture reaches the
 * model only in the turn that carried it; later turns hold a mark and the user's words. Without an id the tool lists
 * the conversation's pictures. The ids are not written into the history: a compacted conversation and a continued
 * claudecode CLI session would not have them, while the record always does.
 *
 * **Who may open which picture** — three checks, each enough to stop a call on its own:
 * 1. The session: only where the owner is typing right now. The trust clamp hides the tool elsewhere
 *    (`readsOwnerRecords`), and the tool asks again itself, as a returned refusal like the policy's own.
 * 2. The conversation: only a picture that a user line of the current run's conversation refers to
 *    (`core/sessions/turn-picture-list.ts`). The conversation comes from the run, never from the model. The store
 *    alone would open any picture of the project whose id was guessed, another conversation's included.
 * 3. The project: the store reads below the session key's own project.
 *
 * An id that is not in the conversation gets one answer whatever the reason, so the answer never tells that a picture
 * exists elsewhere. One that is in the record but not on disk was removed by the retention job, and the answer says so.
 * A failed read is logged with its cause and told without it: the message would carry a path of the sealed state
 * folder.
 *
 * **An unread record is not an empty one** (T-2259). The transcript read never throws; it says `complete: false` when a
 * file could not be read or a line was left out. Then neither "no picture was sent" nor "no such id" can be said, so
 * both answer as a failed read. What was read is still served, the list marked as possibly short: one torn line stays
 * in the file for good, and refusing everything over it would close the tool for that conversation.
 */
import { MODEL_COPY } from "../../../contracts/model-copy/catalog.js";
import { errorMessage } from "../../../contracts/errors.js";
import type { SessionTrust } from "../../../contracts/projects/context.js";
import { normalizeStoreSessionKey } from "../../../core/routing/session-key.js";
import { PICTURE_VIEW_TOOL_NAME, PictureViewInputSchema } from "../../../contracts/sessions/picture-view.js";
import type { TurnPictureStore } from "../../../contracts/sessions/turn-picture.js";
import type { Tool } from "../../../contracts/tools/registry.js";
import { PictureToolResult } from "../../../contracts/tools/tool-picture.js";
import { isTrustRoot } from "../../../core/routing/session-trust.js";
import { findPictureMessage, pictureMessages, type PictureMessage } from "../../../core/sessions/turn-picture-list.js";
import { TURN_PICTURE_MAX_AGE_DAYS } from "../../../core/system-jobs/retention.js";
import { fillTemplate } from "../../../core/text/template.js";
import { localClockParts, utcOffset } from "../../../core/time/local-clock.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import type { TranscriptWhole } from "../../../platform/transcript/writer.js";
import { defineTool, implementTool, toolFailure } from "../define-tool.js";
import type { ToolSessionConversation } from "../session-handle.js";

export { PICTURE_VIEW_TOOL_NAME };

const days = TURN_PICTURE_MAX_AGE_DAYS;

export const PICTURE_VIEW_TOOL = defineTool(
  PICTURE_VIEW_TOOL_NAME,
  fillTemplate(MODEL_COPY.tools.picture_view, { days }),
  PictureViewInputSchema,
  {
    mutates: false,
    shapesLaterSessions: false,
    schedules: false,
    readsOwnerRecords: true,
    administersProjects: false,
    opensSites: false,
    ingestsExternal: false,
    declaresPaths: false,
    probeRunsReal: false,
    sendsFiles: false,
    onlyOnChannel: null,
  },
);

export type PictureViewToolDeps = {
  /** Every record of one conversation, oldest first, and whether it was read whole (`JsonlTranscriptWriter.loadWhole`). */
  readonly load: (sessionKey: string, sessionId: string) => Promise<TranscriptWhole>;
  readonly read: TurnPictureStore["read"];
  /** The current run's conversation; undefined before this session's first run. */
  readonly getConversation: () => ToolSessionConversation | undefined;
  readonly getTrust: () => SessionTrust;
  /** IANA zone the times are written in: the Gateway's own, passed in by the assembly code. */
  readonly timeZone: string;
  readonly now?: () => number;
  readonly logger?: StructuredLogger;
};

const copy = MODEL_COPY.results.pictureView;

export function createPictureViewTool(deps: PictureViewToolDeps): Tool {
  /** Runs one read; a failure is logged with its cause and told to the model without it. */
  async function reading<T>(what: "record" | "picture", read: () => Promise<T>): Promise<T> {
    try {
      return await read();
    } catch (error) {
      deps.logger?.warn("picture_view.read_failed", { what, error: errorMessage(error) });
      throw toolFailure(copy.readFailed);
    }
  }

  return implementTool(PICTURE_VIEW_TOOL, {
    async execute({ id }): Promise<unknown> {
      if (!isTrustRoot(deps.getTrust().trust)) return copy.ownerOnly;
      const conversation = deps.getConversation();
      if (conversation === undefined) throw toolFailure(copy.noConversation);
      const { sessionKey, sessionId } = conversation;

      const { entries, complete } = await reading("record", () => deps.load(sessionKey, sessionId));
      // The cause is in the read's own warning; this one says which answer of this tool it reached.
      if (!complete) deps.logger?.warn("picture_view.read_failed", { what: "record", error: "record read incomplete" });
      const messages = pictureMessages(entries);
      if (id === undefined) {
        if (!complete && messages.length === 0) throw toolFailure(copy.readFailed);
        return describeList(messages, (deps.now ?? Date.now)(), deps.timeZone, complete);
      }

      const message = findPictureMessage(messages, id);
      if (message === undefined) throw toolFailure(complete ? fillTemplate(copy.notFound, { id }) : copy.readFailed);
      const picture = await reading("picture", () => deps.read(normalizeStoreSessionKey(sessionKey), { id }));
      if (picture === undefined) throw toolFailure(fillTemplate(copy.removed, { id, days }));
      const text = fillTemplate(copy.shown, { id, when: whenOf(message, deps.timeZone), said: saidOf(message) });
      return new PictureToolResult(text, [picture], undefined, "user");
    },
  });
}

/** The list the model reads. Exported for the model copy baseline. */
export function describeList(
  messages: readonly PictureMessage[],
  nowMs: number,
  timeZone: string,
  complete = true,
): string {
  if (messages.length === 0) return copy.none;
  const lines = messages.map((message) =>
    fillTemplate(copy.listItem, {
      when: whenOf(message, timeZone),
      said: saidOf(message),
      ids: message.pictures.map((picture) => picture.id).join(", "),
    }),
  );
  const header = fillTemplate(copy.listHeader, { offset: utcOffset(nowMs, timeZone), days });
  return [header, ...(complete ? [] : [copy.listPartial]), ...lines].join("\n");
}

/** Local date, weekday and time: left to convert UTC itself, the model answered one day off (T-187). */
function whenOf(message: PictureMessage, timeZone: string): string {
  if (message.atMs === undefined) return copy.unknownTime;
  const at = localClockParts(message.atMs, timeZone);
  return `${at.year}-${at.month}-${at.day} (${at.weekday}) ${at.hour}:${at.minute}`;
}

function saidOf(message: PictureMessage): string {
  return message.said === undefined ? "" : fillTemplate(copy.said, { text: message.said });
}

/**
 * adapters/tools/sessions/picture-view-tool.ts
 *
 * `picture_view` — shows the model again a picture the user sent in an earlier turn (T-2231). A picture reaches the
 * model only in the turn that carried it; later turns hold a mark and the user's words. Without an id the tool lists
 * the conversation's pictures. The ids are not written into the history: a compacted conversation and a continued
 * claudecode CLI session would not have them, while the record always does.
 *
 * Who may open which picture is `sent-record.ts`, shared with `received_file`: the owner's own session, and only a picture
 * a user line of the current conversation refers to (`core/sessions/turn-picture-list.ts`).
 *
 * An id that is not in the conversation gets one answer whatever the reason, so the answer never tells that a picture
 * exists elsewhere. One that is in the record but not on disk was removed by the retention job, and the answer says so.
 */
import { MODEL_COPY } from "../../../contracts/model-copy/catalog.js";
import { PICTURE_VIEW_TOOL_NAME, PictureViewInputSchema } from "../../../contracts/sessions/picture-view.js";
import type { TurnPictureStore } from "../../../contracts/sessions/turn-picture.js";
import type { Tool } from "../../../contracts/tools/registry.js";
import { PictureToolResult } from "../../../contracts/tools/tool-picture.js";
import { findPictureMessage, pictureMessages, type PictureMessage } from "../../../core/sessions/turn-picture-list.js";
import { TURN_PICTURE_MAX_AGE_DAYS } from "../../../core/system-jobs/retention.js";
import { fillTemplate } from "../../../core/text/template.js";
import { utcOffset } from "../../../core/time/local-clock.js";
import { defineTool, implementTool, toolFailure } from "../define-tool.js";
import { openSentRecord, readingSent, saidWith, whenSent, type SentRecordDeps, type SentRecordVoice } from "./sent-record.js";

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

export type PictureViewToolDeps = SentRecordDeps & {
  readonly read: TurnPictureStore["read"];
  /** IANA zone the times are written in: the Gateway's own, passed in by the assembly code. */
  readonly timeZone: string;
  readonly now?: () => number;
};

const copy = MODEL_COPY.results.pictureView;
const VOICE: SentRecordVoice = { ...copy, event: "picture_view.read_failed", logs: "message" };

export function createPictureViewTool(deps: PictureViewToolDeps): Tool {
  return implementTool(PICTURE_VIEW_TOOL, {
    async execute({ id }): Promise<unknown> {
      const record = await openSentRecord(deps, VOICE);
      if (record.kind === "refused") return record.text;
      const { storeKey, entries, complete } = record;
      const messages = pictureMessages(entries);
      if (id === undefined) {
        if (!complete && messages.length === 0) throw toolFailure(copy.readFailed);
        return describeList(messages, (deps.now ?? Date.now)(), deps.timeZone, complete);
      }

      const message = findPictureMessage(messages, id);
      if (message === undefined) throw toolFailure(complete ? fillTemplate(copy.notFound, { id }) : copy.readFailed);
      const picture = await readingSent("picture", () => deps.read(storeKey, { id }), VOICE, deps.logger);
      if (picture === undefined) throw toolFailure(fillTemplate(copy.removed, { id, days }));
      const text = fillTemplate(copy.shown, { id, when: whenSent(message, deps.timeZone), said: saidWith(message) });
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
      when: whenSent(message, timeZone),
      said: saidWith(message),
      ids: message.pictures.map((picture) => picture.id).join(", "),
    }),
  );
  const header = fillTemplate(copy.listHeader, { offset: utcOffset(nowMs, timeZone), days });
  return [header, ...(complete ? [] : [copy.listPartial]), ...lines].join("\n");
}

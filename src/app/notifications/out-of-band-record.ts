/**
 * app/notifications/out-of-band-record.ts
 *
 * What a conversation keeps of an out-of-band message the user saw in it (T-232). A security alert, a
 * maintenance notice and an inbox item shown on return all reach the user outside the conversation flow,
 * so without a record the agent, asked about it, does not know it was ever there. Each one becomes one
 * assistant line in the conversation it landed in: a header naming its kind, then the text as shown.
 * Cron results keep their own header (`app/cron/run-delivery.ts`, T-229); this module covers the rest.
 *
 * Only what was shown is recorded: a one-line held notice is not the message, and an item put into the
 * inbox is recorded later, when a window or chat shows it — with the time it first happened.
 * Pure: the caller appends the line (`runtime.appendAfterSessionWork`) and picks the time zone.
 */
import { randomUUID } from "node:crypto";
import { MODEL_COPY } from "../../contracts/model-copy/catalog.js";
import type { MissedNotification } from "../../contracts/gateway/missed-notifications.js";
import { fillTemplate } from "../../core/text/template.js";
import { formatModelMoment } from "../../core/time/local-clock.js";
import { OUT_OF_BAND_RECORD_RUN_ID_PREFIX } from "../../core/sessions/recorded-line.js";

/** Run IDs of these lines start with this, apart from the cron result lines (owned by `core/sessions/recorded-line.ts`). */
export { OUT_OF_BAND_RECORD_RUN_ID_PREFIX };

/** The kinds shown live: a security alert, or a maintenance notice told to the owner from code. */
export type OutOfBandRecordKind = "securityAlert" | "notice";

const COPY = MODEL_COPY.messages.outOfBandRecord;

/** The line for a message shown live in the conversation. */
export function outOfBandRecordText(kind: OutOfBandRecordKind, text: string): string {
  return `${COPY[kind]}\n\n${text}`;
}

/** The line for one inbox item shown now. Its kind comes from what the inbox stored. */
export function inboxRecordText(item: Pick<MissedNotification, "kind" | "text" | "ts">, timeZone: string): string {
  const header = fillTemplate(COPY.inbox, { kind: COPY.inboxKinds[item.kind], time: formatModelMoment(item.ts, timeZone) });
  return `${header}\n\n${item.text}`;
}

/** A fresh run ID for one recorded line. Two alerts in the same millisecond must not share one. */
export function outOfBandRecordRunId(): string {
  return `${OUT_OF_BAND_RECORD_RUN_ID_PREFIX}${randomUUID()}`;
}

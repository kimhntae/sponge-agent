/**
 * core/sessions/continuation-notice.ts
 *
 * What a seat that does not redraw history (Telegram) has not seen: the user turns that piled up in
 * another channel since this channel's last user line. The answer comes from the conversation itself,
 * so it covers both cases the same way — the seat just attached to a conversation another channel wrote,
 * or the conversation went on elsewhere after this seat's last answer. A line without a channel (written
 * before the field existed) ends the count, so an old conversation never gets a wrong note.
 *
 * Only an answered line of this channel marks what the seat has seen. A run of this channel that ended without an
 * answer (failed, aborted, cut off by a stop — the assistant line is written only on completion) is skipped, not
 * counted: the model never answered with the note it carried, so the next run gets it again (T-1260). A line of
 * another channel counts whether or not it was answered — its run may still have done work there.
 *
 * The note is one line of preference handed to the answering model with the turn: recap what happened
 * there, then answer (the seat cannot show those turns itself).
 */

type NoticeEntry = { readonly role: string; readonly text?: string; readonly channel?: string; readonly runId: string };

export type UnseenTurns = {
  /** The channel of the most recent unseen user line. */
  readonly channel: string;
  /** User turns from other channels after this channel's last user line. */
  readonly turns: number;
  /** The run of the most recent unseen line — a seat is told about each stretch once. */
  readonly runId: string;
};

export function unseenTurns(entries: readonly NoticeEntry[], ownChannel: string): UnseenTurns | undefined {
  const answered = new Set(entries.filter((entry) => entry.role === "assistant").map((entry) => entry.runId));
  let found: { channel: string; runId: string } | undefined;
  let turns = 0;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry === undefined || entry.role !== "user") continue;
    if (entry.channel === undefined) break;
    if (entry.channel === ownChannel) {
      if (answered.has(entry.runId)) break;
      continue;
    }
    found ??= { channel: entry.channel, runId: entry.runId };
    turns += 1;
  }
  return found ? { ...found, turns } : undefined;
}

/** The preference line for the model (model-facing text, so English). */
export function catchUpLine(unseen: UnseenTurns): string {
  const what = unseen.turns === 1 ? "1 turn" : `${unseen.turns} turns`;
  return (
    `The user could not see the last ${what} of this conversation, held on ${unseen.channel}, in this window. ` +
    `Before your answer, briefly recap what was done there and the last decision, then answer.`
  );
}

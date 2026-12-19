/** Conversations as the `sessions.history` RPC returns them (what `/resume` offers). */
/**
 * The wire shape: times as ISO strings, like the other session timestamps. `closedAt` is the time the
 * conversation was closed, or its last turn when it is still open; `closed` says which. `channel` is the
 * channel of the seat that started it and `current` marks the conversation the asking seat shows.
 * The last three are absent in answers from builds before 2026-11-08.
 */
export type ClosedSessionSnapshot = {
  sessionId: string;
  closedAt: string;
  preview: string;
  channel?: string;
  current?: boolean;
  closed?: boolean;
};

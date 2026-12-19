import type { ChatEntry } from "./ChatLog.js";

/** Entries that can be passed to `<Static>`. Running tools are excluded because their shape still changes. */
export type SettledChatEntry = Exclude<ChatEntry, { type: "tool"; status: "running" }>;

function isRunningTool(entry: ChatEntry): entry is Exclude<ChatEntry, SettledChatEntry> {
  return entry.type === "tool" && entry.status === "running";
}

/**
 * Entries to print as settled output = **the prefix before the first running tool**.
 *
 * Ink `<Static>` renders only entries past the already-printed count, so the array must be append-only.
 * Previously only running tools were filtered out. While one ran, later entries (e.g. the `cron_create`
 * pre-check warning) printed first; when the tool finished, its line went **in front**, shifting the array.
 * The warning printed twice and the tool result line vanished (2026-09-28 F-13). Exporting only the prefix
 * makes later entries wait for the tool to finish, then print in order.
 *
 * If a run ends while a tool is still marked running, later entries stay blocked forever. The reducer's
 * `RUN_END` action marks such tools as finished.
 */
export function selectSettledEntries(entries: readonly ChatEntry[]): SettledChatEntry[] {
  const settled: SettledChatEntry[] = [];
  for (const entry of entries) {
    if (isRunningTool(entry)) break;
    settled.push(entry);
  }
  return settled;
}

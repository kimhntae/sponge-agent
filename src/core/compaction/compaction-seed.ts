/**
 * The compaction seed — where a compacted conversation restarts.
 *
 * Compaction happens in place on the same `sessionId`: the runtime empties the in-memory transcript and
 * appends a user→assistant pair (the summary) whose `runId` carries `COMPACTION_SEED_RUN_ID_PREFIX`.
 * The jsonl keeps the whole pre-compaction conversation followed by that pair, so a reload must start
 * from the last pair — otherwise a restart would bring back everything compaction removed.
 *
 * The pair, not the user line alone, is the boundary: a lone seed user line (a write that did not
 * finish) does not mark a completed compaction. The seed text is display wording and may change, so
 * the `runId` prefix is the only marker.
 *
 * The pair is not a conversation turn: the history window keeps it in front and does not count it
 * against the turn limit, so a long post-compaction conversation never pushes the summary out.
 */

export const COMPACTION_SEED_RUN_ID_PREFIX = "compact-";

/**
 * The user line that opens every compaction seed pair. The manual path (the transcript seed) and the
 * overflow-retry path (the in-memory retry context) share it, so both restart from the same shape.
 */
export const COMPACTION_SEED_USER_TEXT = "Continuing from the compact summary of the earlier conversation.";

export function isCompactionSeedRunId(runId: string | undefined): boolean {
  return typeof runId === "string" && runId.startsWith(COMPACTION_SEED_RUN_ID_PREFIX);
}

type SeedCandidate = { readonly role: string; readonly runId?: string };

function isSeedPair(user: SeedCandidate | undefined, assistant: SeedCandidate | undefined): boolean {
  return (
    user !== undefined &&
    assistant !== undefined &&
    user.role === "user" &&
    assistant.role === "assistant" &&
    isCompactionSeedRunId(user.runId) &&
    assistant.runId === user.runId
  );
}

/** Length of the complete seed pair at the very start of `entries`: 2 when present, 0 otherwise. */
export function leadingCompactionSeedLength(entries: readonly SeedCandidate[]): 0 | 2 {
  return isSeedPair(entries[0], entries[1]) ? 2 : 0;
}

function lastCompactionSeedIndex(entries: readonly SeedCandidate[]): number {
  for (let index = entries.length - 2; index >= 0; index -= 1) {
    if (isSeedPair(entries[index], entries[index + 1])) return index;
  }
  return -1;
}

/**
 * Whether `entries` hold a complete compaction seed pair anywhere. A transcript reload reads rotated backups
 * back until this is true, so the record it slices reaches the last seed even when that seed was rotated out.
 */
export function hasCompactionSeed(entries: readonly SeedCandidate[]): boolean {
  return lastCompactionSeedIndex(entries) >= 0;
}

/** Entries from the last complete compaction seed pair onward; the input unchanged when there is none. */
export function sliceFromLastCompactionSeed<T extends SeedCandidate>(entries: readonly T[]): T[] {
  const index = lastCompactionSeedIndex(entries);
  return index >= 0 ? entries.slice(index) : entries.slice();
}

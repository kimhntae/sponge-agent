/**
 * adapters/channels/cli/restore-entries.ts
 *
 * Turns the conversation lines `sessions.resume` returns into chat-screen entries (`/resume`, T-021).
 *
 * User and assistant lines keep their text. A tool line becomes a finished tool block **without output**:
 * the stored result can be long and was already read when the conversation happened, so the restored
 * screen shows one header line per tool (`name(input)`), not its result tail. A tool line cut off before its tool
 * reported a result (`cutOff`, T-1275) is the exception: it becomes a failed block whose one output line says so and
 * why — the same shape the live screen gives a tool whose result never came — so it is not read as a finished tool.
 * The line comes from `toolCutOff`, the CLI copy of the process's language (`cliText().restoredToolCutOff`).
 *
 * A tool line an earlier attempt of its run wrote — its `attempt` is below the highest `attempt` among that run's lines —
 * is marked `earlierAttempt`, as the live screen marks it when a failover starts the next attempt (T-1350). Only lines
 * that carry `attempt` take part: lines written before the field existed are drawn as before. A run whose later
 * attempts wrote no line at all (every attempt failed, the last one before any tool) leaves its tools unmarked —
 * nothing on the lines says a later attempt ran.
 *
 * A user or assistant line written from another channel carries a `[<channel>]` mark in front (a line without
 * a channel, written before the field existed, and a CLI line carry none), so a conversation continued from
 * Telegram reads as such.
 *
 * The first-run message of a new project (`core/projects/kickoff.ts`) is recorded as a user line but is sponge's, and
 * the screen that sent it never showed it, so it is not drawn here either (T-2181). Its answer is.
 *
 * The user line that opens a compacted conversation (`core/compaction/compaction-seed.ts`) is sponge's too — it is
 * there for the model — so it is not drawn, and the summary under it is (T-2295). It is told by its `runId`, never by
 * its text: the same sentence typed by the user stays on the screen.
 *
 * Ids are derived from the position, not random: the same answer always yields the same entries. They
 * cannot collide with an earlier restore's: every restore but the first join clears the screen and remounts the
 * `<Static>` list that prints them, and the join, which prints below what is there (T-2190), is a window's first. A line that is not drawn leaves its position unused.
 */
import type { TranscriptLine } from "../../../contracts/gateway/transcript-line.js";
import { isCompactionSeedRunId } from "../../../core/compaction/compaction-seed.js";
import { isProjectKickoff } from "../../../core/projects/kickoff.js";
import type { ChatEntry } from "./components/ChatLog.js";

/** The channel lines are not marked for: the CLI's own. */
const OWN_CHANNEL = "cli";

/**
 * The text of a user or assistant line from `channel`, with the `[<channel>]` mark in front when it is another
 * channel's. Shared with the live drawing of another seat's run (T-950), so a turn reads the same whether it
 * was watched or redrawn. No channel, an empty one, and the CLI's own carry no mark.
 */
export function marked(text: string, channel: string | undefined): string {
  return channel === undefined || channel === "" || channel === OWN_CHANNEL ? text : `[${channel}] ${text}`;
}

/** The highest `attempt` among each run's lines, for the runs whose lines carry one. */
function lastAttemptByRun(messages: readonly TranscriptLine[]): Map<string, number> {
  const last = new Map<string, number>();
  for (const message of messages) {
    if (message.role === "user" || message.attempt === undefined) continue;
    last.set(message.runId, Math.max(last.get(message.runId) ?? 0, message.attempt));
  }
  return last;
}

export function restoreEntries(
  messages: readonly TranscriptLine[],
  toolCutOff: (why: string) => string,
): ChatEntry[] {
  const lastAttempt = lastAttemptByRun(messages);
  return messages.flatMap((message, index): ChatEntry[] => {
    const id = `restored-${index}`;
    switch (message.role) {
      case "user":
        if (isProjectKickoff(message.text) || isCompactionSeedRunId(message.runId)) return [];
        return [{ id, type: "user", text: marked(message.text, message.channel) }];
      case "assistant":
        return [{ id, type: "assistant", text: marked(message.text, message.channel) }];
      case "tool":
        return [{
          id,
          type: "tool",
          toolUseId: id,
          toolName: message.toolName,
          ...(message.input !== undefined ? { input: message.input } : {}),
          ...(message.cutOff !== undefined
            ? { status: "error", output: toolCutOff(message.cutOff) }
            : { status: "done" }),
          ...(message.attempt !== undefined && message.attempt < (lastAttempt.get(message.runId) ?? 0)
            ? { earlierAttempt: true }
            : {}),
        }];
    }
  });
}

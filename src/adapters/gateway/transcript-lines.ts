/**
 * adapters/gateway/transcript-lines.ts
 *
 * Copies stored conversation lines into the wire line (`contracts/gateway/transcript-line.ts`) before they leave
 * the gateway — `session.init` recent turns, the `sessions.resume` answer and the `sessionSwitched` event (T-240).
 *
 * Field by field, not by passing the stored object along: the two shapes are the same today, but a field added to
 * the stored line, or one an older or newer build left in the jsonl, must not reach clients unless the wire line
 * declares it — that declaration is what the wire fingerprint watches. An optional field without a value is left
 * out, not sent as an absent key.
 */
import type { TranscriptEntryShape } from "../../contracts/runtime.js";
import type { TranscriptLine } from "../../contracts/gateway/transcript-line.js";

function toTranscriptLine(entry: TranscriptEntryShape): TranscriptLine {
  const common = {
    runId: entry.runId,
    ...(entry.at !== undefined ? { at: entry.at } : {}),
  };
  switch (entry.role) {
    case "user":
      return {
        role: "user",
        text: entry.text,
        ...common,
        ...(entry.channel !== undefined ? { channel: entry.channel } : {}),
      };
    case "assistant":
      return {
        role: "assistant",
        text: entry.text,
        ...common,
        ...(entry.model !== undefined ? { model: entry.model } : {}),
        ...(entry.attempt !== undefined ? { attempt: entry.attempt } : {}),
        ...(entry.channel !== undefined ? { channel: entry.channel } : {}),
        ...(entry.cutOff !== undefined ? { cutOff: entry.cutOff } : {}),
      };
    case "tool":
      return {
        role: "tool",
        toolName: entry.toolName,
        ...common,
        ...(entry.input !== undefined ? { input: entry.input } : {}),
        ...(entry.result !== undefined ? { result: entry.result } : {}),
        ...(entry.callNo !== undefined ? { callNo: entry.callNo } : {}),
        ...(entry.model !== undefined ? { model: entry.model } : {}),
        ...(entry.attempt !== undefined ? { attempt: entry.attempt } : {}),
        ...(entry.cutOff !== undefined ? { cutOff: entry.cutOff } : {}),
      };
  }
}

export function toTranscriptLines(entries: readonly TranscriptEntryShape[]): TranscriptLine[] {
  return entries.map(toTranscriptLine);
}

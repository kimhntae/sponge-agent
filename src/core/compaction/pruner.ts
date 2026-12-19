// ---------------------------------------------------------------------------
// Context pruner — in-memory soft-trim and hard-clear
//
// Pruning does NOT call the LLM; it works purely on character/token counts
// by trimming large tool-result blocks or removing old assistant turns.
//
// Strategy:
//   1. Soft-trim: truncate oversized tool-result blocks (head + "…" + tail)
//   2. Hard-clear: drop entries beyond the protectLastAssistants window, keeping the compaction seed
// ---------------------------------------------------------------------------

import type {
  ContextContentBlock,
  ContextEntry,
  ContextTextBlock,
  ContextToolResultBlock,
  PruningSettings,
} from "./types.js";
import { estimateTokensForContent } from "./token-estimate.js";

export type PruneResult = {
  entries: ContextEntry[];
  entriesRemoved: number;
  tokensBefore: number;
  tokensAfter: number;
};

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export function pruneContextMessages(
  entries: ContextEntry[],
  charWindow: number,
  settings: PruningSettings,
): PruneResult {
  const tokensBefore = totalTokens(entries);

  let result = entries;
  let entriesRemoved = 0;

  const usageRatio = charWindow > 0 ? totalChars(entries) / charWindow : 0;

  if (usageRatio >= settings.dropAtRatio) {
    const pruned = hardClear(result, settings.protectLastAssistants);
    entriesRemoved += result.length - pruned.length;
    result = pruned;
  } else if (usageRatio >= settings.trimAtRatio) {
    result = softTrim(result, settings);
  }

  const tokensAfter = totalTokens(result);
  return { entries: result, entriesRemoved, tokensBefore, tokensAfter };
}

/**
 * The char window that makes `pruneContextMessages` measure this conversation against a model window given in
 * tokens: `windowTokens × chars/estimatedTokens`, so the ratio it computes is exactly
 * `estimatedTokens / windowTokens`. Overflow is a token limit, and how many chars make a token depends on the
 * text — one flat chars-per-token figure leaves a Korean conversation (several times more tokens per char than
 * English) a fraction of its real size, and the prune never fires. The estimate is the one the `/context` table
 * uses; auto-compaction does not estimate, it reads the occupancy the provider reported.
 * A conversation with no estimated tokens gets the window as is (the ratio is then 0 either way).
 */
export function charWindowForTokens(entries: ContextEntry[], windowTokens: number): number {
  const tokens = totalTokens(entries);
  if (tokens === 0) return windowTokens;
  return (windowTokens * totalChars(entries)) / tokens;
}

// ---------------------------------------------------------------------------
// Soft-trim: truncate large tool_result blocks
// ---------------------------------------------------------------------------

function softTrim(entries: ContextEntry[], settings: PruningSettings): ContextEntry[] {
  return entries.map((entry) => {
    if (typeof entry.content === "string") return entry;
    const trimmedContent = entry.content.map((block) => trimBlock(block, settings));
    return { ...entry, content: trimmedContent };
  });
}

function trimBlock(block: ContextContentBlock, settings: PruningSettings): ContextContentBlock {
  if (block.type !== "tool_result") return block;
  return trimToolResult(block, settings);
}

function trimToolResult(
  block: ContextToolResultBlock,
  settings: PruningSettings,
): ContextToolResultBlock {
  const { thresholdChars, leadChars, trailChars } = settings.toolResultTrim;

  if (typeof block.content === "string") {
    if (block.content.length <= thresholdChars) return block;
    return { ...block, content: truncateString(block.content, leadChars, trailChars) };
  }

  // Array of text blocks
  const totalLen = block.content.reduce(
    (sum, b) => sum + (b.type === "text" ? b.text.length : 0),
    0,
  );
  if (totalLen <= thresholdChars) return block;

  // Flatten to single text, truncate, rewrap
  const joined = block.content
    .filter((b): b is ContextTextBlock => b.type === "text")
    .map((b) => b.text)
    .join("");
  const truncated = truncateString(joined, leadChars, trailChars);
  return { ...block, content: [{ type: "text", text: truncated }] };
}

function truncateString(s: string, headChars: number, tailChars: number): string {
  if (s.length <= headChars + tailChars) return s;
  const head = s.slice(0, headChars);
  const tail = s.slice(s.length - tailChars);
  const omitted = s.length - headChars - tailChars;
  return `${head}\n… [${omitted} chars omitted] …\n${tail}`;
}

// ---------------------------------------------------------------------------
// Hard-clear: drop old turns except the compaction seed, keep last N assistant messages
// ---------------------------------------------------------------------------

function hardClear(entries: ContextEntry[], protectLastAssistants: number): ContextEntry[] {
  const seed = entries.filter((e) => e.isCompactionSeed);

  const rest = entries.filter((e) => !e.isCompactionSeed);

  // Find the index of the protectLastAssistants-th assistant message from the end. With fewer
  // assistants than that, everything is kept — the window covers the whole conversation.
  let assistantCount = 0;
  let cutIndex = 0;
  for (let i = rest.length - 1; i >= 0; i--) {
    if (rest[i]!.role === "assistant") {
      assistantCount++;
      if (assistantCount === protectLastAssistants) {
        cutIndex = i;
        break;
      }
    }
  }

  // Start the kept window at the user message that opened that turn. Cutting at the assistant
  // itself would leave the window starting with an assistant — right after the seed's assistant
  // summary that is two assistants in a row, which the provider adapters pass through unmerged.
  // With no earlier user message, the window starts at the assistant as before.
  for (let i = cutIndex - 1; i >= 0; i--) {
    if (rest[i]!.role === "user") {
      cutIndex = i;
      break;
    }
  }

  const kept = rest.slice(cutIndex);
  return [...seed, ...kept];
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function totalChars(entries: ContextEntry[]): number {
  let total = 0;
  for (const e of entries) {
    if (typeof e.content === "string") {
      total += e.content.length;
    } else {
      for (const block of e.content) {
        if (block.type === "text") total += block.text.length;
        else if (block.type === "tool_result") {
          if (typeof block.content === "string") total += block.content.length;
          else for (const b of block.content) total += b.text.length;
        }
      }
    }
  }
  return total;
}

function totalTokens(entries: ContextEntry[]): number {
  return entries.reduce((sum, e) => sum + estimateTokensForContent(e.content), 0);
}

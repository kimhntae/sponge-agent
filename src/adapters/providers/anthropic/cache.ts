import type Anthropic from "@anthropic-ai/sdk";

/**
 * Anthropic prompt caching: helpers that attach cache_control breakpoints.
 *
 * Anthropic allows at most 4 cache breakpoints per request. The prefix order is
 * tools → system → messages, and each breakpoint caches the prefix up to that point as
 * ephemeral (5 minutes by default). This module provides only pure functions. It copies the input
 * without IO or side effects and returns a new object with cache_control attached; the original
 * is not mutated.
 *
 * Breakpoint allocation:
 *   1. last tools entry         (invariant within a run)
 *   2. the system block         (stable only — the variable part rides on this turn's user message,
 *                                `_common/project-context-turn.ts`, so it never breaks the history's prefix)
 *   3. last non-empty history block (any role — the end of what earlier runs sent; the next run reads up to it;
 *                                empty trailing lines, e.g. after a refusal, are skipped)
 *   4. this run's last tool_result user message (rolling within the tool loop)
 * Breakpoints attach only to targets that exist, so the total is always ≤ MAX_CACHE_BREAKPOINTS.
 */

export const MAX_CACHE_BREAKPOINTS = 4;

/** Breakpoints allowed in the messages (remaining budget: 4 - tools - system). */
export const CONVERSATION_BREAKPOINTS = 2;

type CacheControl = Anthropic.Messages.CacheControlEphemeral;

const ephemeral = (): CacheControl => ({ type: "ephemeral" });

/**
 * Converts the stable system context into one cached block. The variable part is not here: the messages come
 * after the system prompt, so a variable that changed between turns would make the whole history miss the cache
 * (T-1366). An empty value returns undefined.
 */
export function buildCachedSystem(stable?: string): Anthropic.Messages.TextBlockParam[] | undefined {
  if (!stable) return undefined;
  return [{ type: "text", text: stable, cache_control: ephemeral() }];
}

/**
 * Returns a new array with cache_control attached only to the last item of the tools array.
 * Anthropic treats tools as a single prefix, so attaching it to the last item caches the whole
 * tool definition set. An empty array is returned as is. The original is not modified.
 */
export function applyToolCacheControl(
  tools: Anthropic.Messages.Tool[],
): Anthropic.Messages.Tool[] {
  const last = tools[tools.length - 1];
  if (!last) return tools;
  const result = tools.slice();
  // The SDK Tool is a union, so spreading widens its discriminant. Corrected at the adapters boundary.
  result[result.length - 1] = { ...last, cache_control: ephemeral() } as Anthropic.Messages.Tool;
  return result;
}

/**
 * Returns a new array with cache_control on at most two messages:
 *   - the last history message (`historyLength - 1`, any role): the prefix that is the same in the next run, so the
 *     next run reads the whole earlier conversation from the cache;
 *   - this run's last user message after this turn (a tool_result): rolling reads inside the tool loop.
 * This turn's own message gets none: it carries the variable context (`_common/project-context-turn.ts`), which the
 * history does not replay, so a prefix ending in it never matches again — a breakpoint there would only write
 * (measured, T-1366 run: a breakpoint on the last two user messages wrote two turns each run instead of one).
 * If content is a string, it is converted to a text block array. The original messages and array stay unchanged.
 */
export function applyConversationCacheControl(
  messages: Anthropic.Messages.MessageParam[],
  historyLength: number,
): Anthropic.Messages.MessageParam[] {
  const targets: number[] = [];
  if (historyLength > 0 && historyLength <= messages.length) {
    // Walk back from the end of history to the first message that has a block the API accepts a marker on.
    // A run cut off by a safety refusal leaves an empty assistant line at the end, and a marker on an empty
    // text block is a 400 (T-1834).
    for (let i = historyLength - 1; i >= 0; i--) {
      if (markableBlockIndex(messages[i]) >= 0) {
        targets.push(i);
        break;
      }
    }
  }
  for (let i = messages.length - 1; i > historyLength; i--) {
    if (messages[i]?.role === "user") {
      targets.push(i);
      break;
    }
  }
  const result = messages.slice();
  for (const idx of targets) {
    const msg = result[idx];
    if (msg) result[idx] = withCacheControl(msg);
  }
  return result;
}

/**
 * A text block with no non-whitespace text cannot carry cache_control. Thinking blocks cannot either, and they are
 * not filtered here: a marker only goes on the history (plain strings) or on a user message, neither of which
 * holds them.
 */
function isMarkable(block: Anthropic.Messages.ContentBlockParam): boolean {
  return block.type !== "text" || block.text.trim() !== "";
}

/** Index of the block that would carry the marker (the last markable block), or -1 when the message has none. */
function markableBlockIndex(message: Anthropic.Messages.MessageParam | undefined): number {
  if (!message) return -1;
  const { content } = message;
  if (typeof content === "string") return content.trim() === "" ? -1 : 0;
  for (let i = content.length - 1; i >= 0; i--) {
    const block = content[i];
    if (block && isMarkable(block)) return i;
  }
  return -1;
}

/** Makes a copy of a message with cache_control attached to its last markable content block. */
function withCacheControl(
  message: Anthropic.Messages.MessageParam,
): Anthropic.Messages.MessageParam {
  const idx = markableBlockIndex(message);
  if (idx < 0) return { ...message };
  const { content } = message;
  if (typeof content === "string") {
    return {
      ...message,
      content: [{ type: "text", text: content, cache_control: ephemeral() }],
    };
  }
  const blocks = content.slice();
  // ContentBlockParam is also a union, so spreading widens its discriminant. Corrected at the boundary.
  blocks[idx] = { ...blocks[idx]!, cache_control: ephemeral() } as Anthropic.Messages.ContentBlockParam;
  return { ...message, content: blocks };
}

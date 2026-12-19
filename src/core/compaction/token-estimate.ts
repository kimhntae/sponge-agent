// ---------------------------------------------------------------------------
// Token estimation — lightweight heuristic (no external dependencies)
//
// Two character classes, counted in one pass over the UTF-16 code units:
//   - ASCII (code < 128): 2.5 chars per token (0.4 tokens per char).
//   - everything else: 2 tokens per code unit. A Hangul syllable or a CJK ideograph often takes
//     more than one token, and a surrogate pair (an emoji) counts as two units.
//
// The figures are measured, not a rule of thumb. 381 real claudecode (sonnet) calls put the
// reported input tokens at 1.59× (median; 1.38× – 1.76×) the earlier estimate of 4 ASCII chars
// and 1 unit per token, and a least-squares fit gave 0.35 tokens per ASCII char and 1.76 per
// other unit (the T-1931 measurement, fixed in T-1932). The coefficients here sit
// about 1.14× above that fit, which covers the per-call spread (max / median ≈ 1.11), so the
// estimate stays at or above what that sample cost.
//
// Being wrong on the high side is the intent: these numbers feed the `/context` table and the
// pruning after an overflow, and a figure that says "fuller than it is" is the safe error there.
// The API paths (anthropic, openai, gemini) were not measured; anthropic shares the Claude
// tokenizer, and the others are assumed to split text into no more tokens than it does, so one
// set of coefficients serves every provider. No tokenizer is consulted — every model has its own,
// and the estimate only has to be in the right range.
// ---------------------------------------------------------------------------

const ASCII_CHARS_PER_TOKEN = 2.5;
const TOKENS_PER_OTHER_UNIT = 2;

export function estimateTokens(text: string): number {
  let ascii = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) < 128) ascii++;
    else other++;
  }
  return Math.ceil(ascii / ASCII_CHARS_PER_TOKEN) + other * TOKENS_PER_OTHER_UNIT;
}

export function estimateTokensForContent(
  content: string | Array<{ type: string; text?: string; content?: unknown }>,
): number {
  if (typeof content === "string") return estimateTokens(content);

  let total = 0;
  for (const block of content) {
    if (block.type === "text" && typeof block.text === "string") {
      total += estimateTokens(block.text);
    } else if (block.type === "tool_result") {
      const inner = block.content;
      if (typeof inner === "string") {
        total += estimateTokens(inner);
      } else if (Array.isArray(inner)) {
        for (const b of inner) {
          if (typeof b !== "object" || b === null) continue;
          if ("type" in b && b.type === "text" && "text" in b && typeof b.text === "string") {
            total += estimateTokens(b.text);
          }
        }
      }
    }
  }
  return total;
}

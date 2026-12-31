/**
 * core/tools/picture-tokens.ts
 *
 * How much one tool result with pictures may carry, shared by every tool that returns several of them.
 *
 * The claude CLI counts a tool result with pictures and drops some of the pictures above 25,000 tokens: those at the end
 * (measured 2026-12-13, claude 2.1.346: 24 sent, 16 left, and the model still answered that it got them all), or those in
 * the middle (2026-12-29, 2.1.358). So a tool stops by itself below that and its result says where. The same limit holds
 * for every provider, so what a tool returns does not depend on the model that called it.
 *
 * The counts are the CLI's own as far as measured, not what the text costs the model (`core/compaction/token-estimate.ts`):
 * a picture is one token per started 28×28 block, and text one token per four characters, Hangul included.
 */

const PICTURE_BLOCK_PX = 28;
/** The notice that goes before each picture, rounded up. */
const PICTURE_NOTICE_TOKENS = 60;
const TEXT_CHARS_PER_TOKEN = 4;
/** The most one result may cost; the rest of the 25,000 is for the lines a tool adds around its content. */
export const PICTURE_TOKEN_BUDGET = 24_000;

/** What one picture of this pixel size costs the model, its notice included. */
export function pictureTokens(width: number, height: number): number {
  return Math.ceil(width / PICTURE_BLOCK_PX) * Math.ceil(height / PICTURE_BLOCK_PX) + PICTURE_NOTICE_TOKENS;
}

/** What `chars` characters of text cost in a result that carries pictures. */
export function resultTextTokens(chars: number): number {
  return Math.ceil(chars / TEXT_CHARS_PER_TOKEN);
}

/** Whether something costing `next` still fits after `spent`. */
export function fitsBudget(spent: number, next: number): boolean {
  return spent + next <= PICTURE_TOKEN_BUDGET;
}

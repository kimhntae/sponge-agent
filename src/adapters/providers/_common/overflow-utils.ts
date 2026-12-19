import { isContextOverflowError } from "../../../core/compaction/overflow.js";
import { ContextOverflowError } from "../../../contracts/compaction/context-overflow.js";

export const ANTHROPIC_OVERFLOW_PATTERNS = [
  "context_window_exceeded",
  "prompt is too long",
];

export const OPENAI_OVERFLOW_PATTERNS = [
  "context_length_exceeded",
  "maximum context length",
];

export const GEMINI_OVERFLOW_PATTERNS = [
  "exceeds the maximum number of tokens",
  "input token count",
];

/**
 * Turns a provider error that says the context window overflowed into `ContextOverflowError`, the one
 * type compaction reacts to. Any other error is left for the caller to rethrow as is.
 */
export function throwIfContextOverflow(error: unknown, patterns: string[]): void {
  if (error instanceof Error && isContextOverflowError(error, patterns)) {
    throw new ContextOverflowError(error.message);
  }
}

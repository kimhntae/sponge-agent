/**
 * providers/_common/picture-refusal.ts
 *
 * Models that refused a request because it carried pictures (T-1870), and how such a refusal is told apart.
 *
 * **How a refusal is told apart.** There is no shared error code for "this model cannot take pictures": an
 * OpenAI-compatible server, a local model server and Gemini each word it their own way, and a list of wordings would
 * be one more hand-kept model list (rejected in the spec). So the run loop reads only the number: a request that
 * carried pictures ended in HTTP 400 (`isBadRequest` — all three SDKs put the status on the thrown error). It then
 * sends the same step again with the pictures replaced by text, and only when that passes was the picture the cause:
 * the model is remembered. A 400 that comes back again had another cause, so the first error is thrown as it was and
 * nothing is remembered. Decided by the user on 2026-12-04 (design run 20261204_t1870-vision-reject-memory, D1).
 *
 * **Who holds the memory.** The Gateway assembly makes one `PictureRefusalMemory` and hands it to every API executor
 * (no module state — architecture rule 7). It lives as long as the Gateway: a model whose server later learns to take
 * pictures gets them again after a restart.
 */

/** Whether a thrown SDK or fetch error is an HTTP 400. Only the numeric `status` is read, never the message. */
export function isBadRequest(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  return (error as { status?: unknown }).status === 400;
}

/** Provider and model pairs that refused pictures in this Gateway's lifetime. */
export class PictureRefusalMemory {
  private readonly refused = new Set<string>();

  /** Whether this provider's model refused a request with pictures earlier. */
  refuses(provider: string, model: string): boolean {
    return this.refused.has(keyOf(provider, model));
  }

  /** Remembers that this provider's model cannot take pictures. */
  remember(provider: string, model: string): void {
    this.refused.add(keyOf(provider, model));
  }
}

/** A key two different pairs cannot share: the provider id never contains a newline. */
function keyOf(provider: string, model: string): string {
  return `${provider}\n${model}`;
}

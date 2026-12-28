/**
 * platform/process/pipeless-child.ts
 *
 * Out of file descriptors (EMFILE, ENFILE), Node's `spawn` does not throw: it returns a child without any streams —
 * `undefined`, although Node types them as always there — and without a process, and says why only in its `error` event
 * on the next tick (measured on macOS, Node 24, T-2352). Reading a stream of such a child throws a `TypeError` in place
 * of the reason, and an `error` nobody listens to yet ends the Gateway (T-2355). So whoever reads a child's streams
 * asks here first.
 *
 * It is not retried anywhere: the limit is still there a moment later. The bubblewrap start has its own copy of this
 * check (`pipelessReason` in `platform/sandbox/spawn-sandboxed.ts`).
 */
import type { ChildProcess } from "node:child_process";

/**
 * The error `child` failed with, when Node returned it without streams — or `null` for a child that has them (`null`
 * streams, from `"ignore"`, count as having them). Call it in the same step as the spawn, before `error` can come.
 */
export function pipelessError(child: ChildProcess): Promise<Error> | null {
  const stdout: ChildProcess["stdout"] | undefined = child.stdout;
  if (stdout !== undefined) return null;
  return new Promise((resolve) => child.once("error", resolve));
}

/**
 * platform/observability/write-failure-count.ts
 *
 * How many writes of one store never reached the disk since this process started — the one shape every
 * fail-soft store counts with. A store that swallows a write failure (so a run never waits on it) would otherwise
 * fail silently; the count is what the Gateway's status board shows, and the first failure is what it tells the
 * owner about.
 *
 * Assembly makes one per store and hands the same object to the store (which records) and to the status board
 * (which reads it and listens for the first failure). A store made without one makes its own, so a store used
 * outside the Gateway still counts.
 */
export class WriteFailureCount {
  private failures = 0;
  private readonly firstListeners: (() => void)[] = [];

  /**
   * One write that did not reach the disk. Never throws: it runs in the store's fail-soft path, so a listener
   * that throws is not allowed to turn the swallowed failure into a thrown one.
   */
  record(): void {
    this.failures += 1;
    if (this.failures !== 1) return;
    for (const listener of this.firstListeners) {
      try {
        listener();
      } catch (error: unknown) {
        // A first-failure listener must not fail the store's write path; the count above already went up.
        void error;
      }
    }
  }

  count(): number {
    return this.failures;
  }

  /** Called once, at the failure that takes the count from 0 to 1. Registered after that, it is never called. */
  onFirst(listener: () => void): void {
    this.firstListeners.push(listener);
  }
}

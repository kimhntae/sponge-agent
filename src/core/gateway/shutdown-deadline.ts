/**
 * core/gateway/shutdown-deadline.ts
 *
 * How long the Gateway gives itself to shut down. The Gateway enforces it (`createShutdown`), and the CLI
 * derives how long it waits for the process to exit from the same value.
 */

/**
 * Upper bound for the whole shutdown procedure. Even if a step hangs, the process ends instead of
 * staying half-shut (F-9).
 */
export const SHUTDOWN_DEADLINE_MS = 5_000;

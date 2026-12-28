/**
 * core/browser/chrome-start.ts
 *
 * How long a Chrome just launched is waited for (T-2189, T-2213). The gateway asks a living Chrome for its control port
 * `CHROME_PORT_QUESTIONS` times, `CHROME_PORT_QUESTION_MS` each (`platform/browser/fleet.ts`, `fleet-node.ts`), and the
 * CLI waits longer than the whole of it for the answer to `/browser login` (`adapters/channels/cli/ws-repl-client.ts`).
 * Both read it here, so a longer start never leaves the CLI reporting a failure while the window is still coming.
 */

/** How long one question for the control port waits, in awake time. */
export const CHROME_PORT_QUESTION_MS = 15_000;

/** How many times a living Chrome is asked before its start is given up. */
export const CHROME_PORT_QUESTIONS = 4;

/** The longest a start is waited for. */
export const CHROME_START_WAIT_MS = CHROME_PORT_QUESTION_MS * CHROME_PORT_QUESTIONS;

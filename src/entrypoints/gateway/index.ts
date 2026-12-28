#!/usr/bin/env node

/**
 * entrypoints/gateway/index.ts
 *
 * The entry point of the Gateway process. Assembly is done by `start.ts`; this file only touches
 * process-wide concerns: it passes exit and stderr, attaches the signal handlers before assembly starts,
 * and attaches the last-resort handlers after it finishes (they need the assembled logger).
 *
 * This file's path is the marker of the Gateway: `sponge gateway` and the wrapper a service definition
 * calls (`bin/sponge.js gateway run`) start this path, and process identification
 * (`platform/gateway/control.ts`) finds it in the command line. Do not move it.
 */
import { createCrashHandlers } from "./crash-notice.js";
import { startGateway, type RunningGateway } from "./start.js";
import { launcherPidFromEnv } from "../../core/gateway/first-client-limit.js";

// Attached before assembly starts (T-2206): a signal with no handler kills the process, and the service manager
// revives a Gateway that did not exit with 0, so a stop that lands during startup would not hold. Until assembly is
// done there is no shutdown procedure to run, so the process just ends with 0; a pid file already written is cleaned
// up by the next start.
let running: RunningGateway | undefined;
const onSignal = (signal: "SIGTERM" | "SIGINT"): void => {
  if (running === undefined) process.exit(0);
  void running.shutdown({ reason: "signal", signal });
};
process.on("SIGTERM", () => onSignal("SIGTERM"));
process.on("SIGINT", () => onSignal("SIGINT"));

// The process that launched this Gateway, named by a session-mode start (T-2083) — read here, the process's edge.
const launcherPid = launcherPidFromEnv(process.env);
running = await startGateway({
  exit: (code) => process.exit(code),
  stderr: (text) => void process.stderr.write(text),
  ...(launcherPid !== undefined ? { launcherPid } : {}),
});
const { logger, notifyOwner, locale } = running;

// Last-resort handlers (WARN-R2) — what they do is in `crash-notice.ts`.
const crash = createCrashHandlers({ logger, notifyOwner, locale });
process.on("unhandledRejection", crash.unhandledRejection);
process.on("uncaughtException", crash.uncaughtException);

#!/usr/bin/env node

/**
 * entrypoints/gateway/index.ts
 *
 * The entry point of the Gateway process. Assembly is done by `start.ts`; this file only touches
 * process-wide concerns: it passes exit and stderr, and after assembly finishes it attaches signal
 * handlers and the last-resort handlers.
 *
 * This file's path is the marker of the Gateway: `sponge gateway` and the service definition run
 * this path, and process identification (`platform/gateway/control.ts`) finds this path in the
 * command line. Do not move it.
 */
import { createCrashHandlers } from "./crash-notice.js";
import { startGateway } from "./start.js";
import { launcherPidFromEnv } from "../../core/gateway/first-client-limit.js";

// The process that launched this Gateway, named by a session-mode start (T-2083) — read here, the process's edge.
const launcherPid = launcherPidFromEnv(process.env);
const { logger, notifyOwner, shutdown, locale } = await startGateway({
  exit: (code) => process.exit(code),
  stderr: (text) => void process.stderr.write(text),
  ...(launcherPid !== undefined ? { launcherPid } : {}),
});

process.on("SIGTERM", () => { void shutdown({ reason: "signal", signal: "SIGTERM" }); });
process.on("SIGINT", () => { void shutdown({ reason: "signal", signal: "SIGINT" }); });

// Last-resort handlers (WARN-R2) — what they do is in `crash-notice.ts`.
const crash = createCrashHandlers({ logger, notifyOwner, locale });
process.on("unhandledRejection", crash.unhandledRejection);
process.on("uncaughtException", crash.uncaughtException);

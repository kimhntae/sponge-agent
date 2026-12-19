#!/usr/bin/env node

/**
 * CLI REPL entrypoint — connects to the gateway as a WS client.
 *
 * The gateway must already be running. `sponge chat` starts the gateway automatically;
 * to run it separately during development, use `pnpm gateway`.
 * The port is set by the PORT environment variable (default: 3000).
 *
 * This file boots the process only; the window's wiring is `assembleCliRepl` (`repl-assembly.ts`).
 */

import os from "node:os";
import { loadEnv } from "../../platform/config/env.js";
import { SinkStructuredLogger } from "../../platform/observability/structured-logger.js";
import { FileLogSink } from "../../platform/observability/file-log-sink.js";
import { WsReplClient } from "../../adapters/channels/cli/ws-repl-client.js";
import { SPONGE_VERSION } from "../../contracts/gateway/client-hello.js";
import { createCliRenderer, type SelectedCliRenderer } from "../../adapters/channels/cli/ink-renderer.js";
import { loadDefaultModel } from "../../platform/config/model-config.js";
import { getDefaultCliLogPath, getDefaultConfigPath } from "../../platform/config/default-paths.js";
import { loadLocale } from "../../platform/locale/os-locale.js";
import { cliText } from "../../adapters/channels/cli/cli-text.js";
import { createLogWriteFailureNotice } from "../../adapters/channels/cli/log-write-failure-notice.js";
import { commandText } from "./command-text.js";
import { errorMessage } from "../../contracts/errors.js";
import { sendFirstMessage } from "./first-message.js";
import { createConnectNoticesFallback, takeConnectNotices } from "./connect-notices.js";
import { takeFirstChat } from "./first-chat.js";
import { ownerCommandText } from "../../core/commands/owner-command-text.js";
import { assembleCliRepl, createWindowKey, type CliRendererHandlers } from "./repl-assembly.js";
import { probeKittyKeyboard } from "../../adapters/channels/cli/kitty-keyboard-probe.js";

const env = await loadEnv();
const windowKey = createWindowKey();
// Every window appends to the one cli.log next to gateway.log. The window key tells their lines apart
// and is the same value the gateway logs as this window's channelKey.
const cliLogPath = getDefaultCliLogPath();
// The CLI has no `status` RPC, so this window's screen is the only place a failed log can show (T-525).
// `repl` and `locale` are read only when the notice is shown, which is after `screenReady()` below.
const logWriteFailureNotice = createLogWriteFailureNotice({
  show: (message, severity) => repl.renderer.showSystemMessage?.(message, severity),
  text: () => cliText(locale).logWriteFailed(cliLogPath),
});
const logger = new SinkStructuredLogger({
  sink: new FileLogSink({ path: cliLogPath, onFirstWriteError: () => logWriteFailureNotice.onFirstWriteError() }),
}).child({ windowKey });
const wsUrl = `ws://localhost:${env.port}`;
const savedModel = await loadDefaultModel(getDefaultConfigPath(), { logger });
// The display language is settled once here, by the same rule the gateway uses (config, then OS locale).
// It never throws: a missing or broken config falls back to the OS locale.
const { locale } = await loadLocale(getDefaultConfigPath(), { logger });
const text = commandText(locale);

const client = new WsReplClient({ locale, windowKey });

// The connection lines `sponge chat` handed to this window's screen (T-1846); taken out of the env so a `!command`
// never inherits them. `sponge chat` does not print them (T-1849): when the screen never draws them — the window
// ends before it comes up, or there is no screen — they go to stderr from here, once.
const connectNotices = takeConnectNotices(process.env, (message) => logger.warn("cli.connect_notices.unreadable", { message }));
const connectNoticesFallback = createConnectNoticesFallback(connectNotices, (text) => process.stderr.write(text));
// Whether `sponge chat` found no project when it started (T-2097); taken out of the env for the same reason.
const firstChat = takeFirstChat(process.env);

// Asked before the screen exists, while nothing else reads stdin, so keys typed during startup reach the input
// line once (T-1952). A terminal that stays silent delays the screen by at most this timeout.
const kittyKeyboard = await probeKittyKeyboard({ stdin: process.stdin, stdout: process.stdout, timeoutMs: 200 });

const createRenderer = (handlers: CliRendererHandlers): SelectedCliRenderer => createCliRenderer({
  ...handlers,
  kittyKeyboard,
  model: savedModel,
  version: SPONGE_VERSION,
  connectNotices,
  firstChat,
  onConnectNotices: (outcome) => {
    if (outcome === "drawn") connectNoticesFallback.drawn();
    else connectNoticesFallback.printIfNotDrawn();
  },
  locale,
});

const repl = assembleCliRepl({
  client,
  createRenderer,
  locale,
  logger,
  cwd: () => process.cwd(),
  homeDir: os.homedir(),
  platform: process.platform,
  columns: () => process.stdout.columns ?? 80,
  exit: (code) => process.exit(code),
});
const { applySessionInit } = repl;

try {
  await client.connect({ url: wsUrl, logger, callbacks: repl.callbacks });
} catch (err) {
  connectNoticesFallback.printIfNotDrawn();
  process.stderr.write(text.connectFailed(wsUrl, errorMessage(err)));
  process.exit(1);
}

// Without a session there is nothing to chat in; the screen does not exist yet, so a refusal or a missing answer
// ends the window with a notice rather than an unhandled rejection. The gateway was reached, so the notice does not
// say the connection failed; the gateway's reason (already in the display language) follows it (T-1851).
// Only this first call asks for the recent turns: a reconnect or `/project` switch keeps its screen (T-234).
try {
  applySessionInit(await client.sessionInit(process.cwd(), undefined, { wantsRecent: true }));
} catch (err) {
  connectNoticesFallback.printIfNotDrawn();
  process.stderr.write(text.sessionInitFailed(errorMessage(err)));
  client.close();
  process.exit(1);
}

// The screen has been up since session.init answered; a log failure held until now shows here.
logWriteFailureNotice.screenReady();

// The "proper" first-project path hands over the new project's first-run message (T-1465).
sendFirstMessage({
  env: process.env,
  show: repl.showSystem,
  send: (message) => client.sendMessage(message, client.currentSessionKey() ?? ""),
  drafting: ownerCommandText(locale).project.drafting,
});

process.on("SIGTERM", () => { void repl.shutdown(); });
process.on("SIGINT", () => { void repl.shutdown(); });

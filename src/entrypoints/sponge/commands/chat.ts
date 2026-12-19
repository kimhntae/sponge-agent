/**
 * The Gateway connection flow for `sponge chat` — brings the Gateway up so it answers, launches the
 * CLI, and when the CLI exits reports in one line whether the Gateway was stopped or is still running.
 * Startup takes the same path as `gateway start` (`ensureCompatibleGateway` inside
 * `startGatewayWithNotices`): an idle Gateway of another build is replaced, a busy one is reported and the
 * CLI is not launched.
 * The connection line and the warnings are not printed here: they are handed to the CLI (`runCli`), whose screen
 * draws them — one place, which survives the screen's redraws (T-1846, T-1849). The CLI writes them to stderr
 * itself when its screen never draws them. Startup progress, failures and the exit line still go to stderr.
 * `sponge/index.ts` injects the process assembly.
 */
import type { ChatConnectNotice } from "../../../contracts/channels/chat-connect-notices.js";
import { GatewayPidFileUnreadableError } from "../../../platform/gateway/pid-file.js";
import {
  ensureCompatibleGateway,
  formatChatExitLine,
  formatIncompatibleRestart,
  formatServiceDelay,
  formatChannelPollingWarnings,
  formatProjectRegistryWarning,
  formatNewerFormatWarning,
  formatStoreWriteErrorWarnings,
  formatStatusNotices,
  formatChatStartLine,
  formatUnobservable,
  resolveRunMode,
  startGatewayWithNotices,
  type GatewayCommandDeps,
} from "./gateway.js";

export interface ChatFlowDeps {
  readonly gateway: GatewayCommandDeps;
  /**
   * Launches the CLI child process and returns its exit code. `notices` are the connection line and the warnings,
   * for the CLI screen to draw (this flow does not print them).
   */
  readonly runCli: (notices: readonly ChatConnectNotice[]) => Promise<number>;
  readonly stderr: (text: string) => void;
  /**
   * Lines printed before this flow (the first-project questions), handed to the CLI ahead of this flow's own. They
   * are already on stderr, so they come marked `printed`.
   */
  readonly earlierNotices?: readonly ChatConnectNotice[];
}

/**
 * @returns The process exit code — the CLI child's code is passed through unchanged.
 * Returns 1 if the Gateway cannot be reached.
 */
export async function runChatFlow(deps: ChatFlowDeps): Promise<number> {
  const text = deps.gateway.text;
  const { mode } = await resolveRunMode(deps.gateway);
  let reachable: Awaited<ReturnType<typeof startGatewayWithNotices>>;
  try {
    reachable = await startGatewayWithNotices(deps.gateway, { stderr: deps.stderr }, () =>
      ensureCompatibleGateway(deps.gateway, {
        onLaunch: (launchMode) => {
          if (launchMode === "session") deps.stderr(text.chat.starting);
        },
        onRestart: (pid) => deps.stderr(formatIncompatibleRestart(text.gateway, pid)),
        onServiceDelay: (delayMs) => deps.stderr(formatServiceDelay(text.gateway, delayMs)),
      }),
    );
  } catch (error) {
    // A pid file this process may not read (a conversation's sealed shell): the Gateway cannot be observed from
    // here, so say that — the same notice as `gateway status` (T-1949) — instead of dying on a stack trace.
    if (!(error instanceof GatewayPidFileUnreadableError)) throw error;
    deps.stderr(formatUnobservable(text.gateway, error));
    return 1;
  }
  if (reachable === undefined) return 1;
  const notices: ChatConnectNotice[] = [...(deps.earlierNotices ?? [])];
  // The connection line and the warnings go only to the CLI screen; the CLI owns their stderr fallback.
  const say = (line: string, severity: ChatConnectNotice["severity"]): void => {
    notices.push({ text: line.trimEnd(), severity });
  };
  say(
    reachable.status === "started"
      ? formatChatStartLine(text.gateway, reachable.mode === "service" ? "service-started" : "session-started", reachable.mode)
      : formatChatStartLine(text.gateway, "connected", mode),
    "info",
  );

  // A channel whose polling stopped and the Gateway's health notices (T-1824) are invisible from inside the chat;
  // say so as it opens. A Gateway older than `notices` is read field by field, as before.
  const attached = await deps.gateway.queryStatus();
  if (attached.kind === "ok") {
    for (const line of formatChannelPollingWarnings(text.gateway, attached.status.channels, deps.gateway.gatewayLogPath)) {
      say(`${line}\n`, "warning");
    }
    const health = formatStatusNotices(attached.status) ?? [
      ...formatProjectRegistryWarning(text.gateway, attached.status, deps.gateway),
      ...formatNewerFormatWarning(text.gateway, attached.status),
      ...formatStoreWriteErrorWarnings(text.gateway, attached.status, deps.gateway.gatewayLogPath),
    ];
    for (const line of health) say(`${line}\n`, "warning");
  }

  const code = await deps.runCli(notices);
  deps.stderr(formatChatExitLine(text.gateway, await deps.gateway.queryStatus()));
  return code;
}

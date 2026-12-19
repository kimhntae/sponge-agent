/**
 * entrypoints/gateway/assembly/listen.ts
 *
 * Assembly step 11 — creates the WS server · **port claim gate** · pid file · non-loopback warning ·
 * `gateway.started`. Maintenance and Telegram start **only after this gate**. If the port cannot be claimed,
 * the cause is logged and the process ends via `host.exit` (`claimPortOrExit`).
 * Awaited cells: none · Filled cells: `wsServer` (right after creation; the shutdown `release` closes it).
 *
 * The pid file must name the process that holds this port now, so it is written **after** the port claim and
 * **before** Telegram starts (in start.ts this piece must be called before telegram). If the gate fails, this
 * throws to halt assembly even when `host.exit` returns (a stub). Without the port, maintenance and Telegram
 * are not registered. The real `process.exit` never returns, so production never reaches this throw.
 */
import { WsServerAdapter } from "../../../adapters/gateway/ws-server.js";
import { writeGatewayPidFile } from "../../../platform/gateway/pid-file.js";
import { claimPortOrExit } from "../listen-guard.js";
import { gatewayText } from "../gateway-text.js";
import { isLoopbackHost } from "../../../core/security/loopback.js";
import type { Locale } from "../../../contracts/config/locale.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import type { Foundation } from "./foundation.js";
import type { GatewayCore } from "./gateway-core.js";
import type { GatewayCells } from "./cells.js";

export async function assembleListen(
  deps: Pick<Foundation, "env" | "logger" | "gatewayPidPath" | "locale"> &
    Pick<GatewayCore, "gateway"> & {
      readonly stderr: (text: string) => void;
      readonly exit: (code: number) => void;
      /** The build identity `status` reports; undefined when it could not be read. */
      readonly buildIdentity?: string;
    },
  cells: Pick<GatewayCells, "wsServer">,
) {
  const { env, logger, gatewayPidPath, locale, gateway, stderr, exit, buildIdentity } = deps;

  const wsServer = new WsServerAdapter({
    gateway,
    logger,
    port: env.port,
    ...(env.host !== undefined ? { host: env.host } : {}),
  });
  // The shutdown procedure (`release`) closes this server — gateway-core reads it with `require` at shutdown.
  cells.wsServer.set(wsServer);

  // Writes the pid file after the port claim, then starts the rest (Telegram, maintenance); failure ends
  // here. The pid file must name this port's holder: the decision compares it with the pid the CLI
  // responded with.
  const claimed = await claimPortOrExit({
    port: env.port,
    locale,
    whenListening: () => wsServer.whenListening(),
    writePidFile: () => writeGatewayPidFile(gatewayPidPath, process.pid),
    logger,
    stderr,
    exit,
  });
  if (!claimed) throw new Error("Port gate failed — host.exit returned, so Gateway assembly stops here");

  warnIfExposedWithoutToken({ env, locale, logger });

  // `build` records which code this process runs.
  logger.info("gateway.started", {
    port: env.port,
    ...(buildIdentity !== undefined ? { build: buildIdentity } : {}),
  });

  return { wsServer };
}

/**
 * Non-loopback exposure without a token: remote connections complete the handshake, but every method is
 * rejected with FORBIDDEN. Warns the user about a state left open unintentionally. "Loopback" is the same
 * judgment connection trust uses (`core/security/loopback.ts`), so `127.0.0.2` is local here too (T-1521);
 * `0.0.0.0` and `::` bind every interface and are exposure.
 */
export function warnIfExposedWithoutToken(deps: {
  readonly env: { readonly host?: string | undefined; readonly gatewayAuthToken?: string | undefined };
  readonly locale: Locale;
  readonly logger: Pick<StructuredLogger, "warn">;
}): void {
  const boundHost = deps.env.host ?? "127.0.0.1";
  if (isLoopbackHost(boundHost) || deps.env.gatewayAuthToken !== undefined) return;
  deps.logger.warn("gateway.exposed-without-token", {
    host: boundHost,
    detail: gatewayText(deps.locale).exposedWithoutToken,
  });
}

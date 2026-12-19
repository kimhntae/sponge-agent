/**
 * platform/config/gateway-port.ts — How the `PORT` env var becomes the Gateway port.
 *
 * One rule for every reader: the Gateway itself (`loadEnv`), the `sponge` commands that find or start
 * it, and the security audit. They once each parsed `PORT` their own way, so an empty or half-numeric
 * value put the CLI on a different port from the Gateway it was looking for (T-549).
 *
 * Unset or blank is "not set", like the service definition's env filter (`pickDaemonEnv`). A value that
 * is not a plain port number does not stop anything: the default is used and the caller reports the
 * raw value, the same "default plus warning" rule as the `providers.<id>` settings.
 */

export const DEFAULT_GATEWAY_PORT = 3000;

const MAX_PORT = 65535;

export type GatewayPortParse = {
  readonly port: number;
  /** The raw value when it was set but not a usable port; the default was used instead. */
  readonly invalid?: string;
};

export function parseGatewayPort(raw: string | undefined): GatewayPortParse {
  const trimmed = raw?.trim() ?? "";
  if (trimmed === "") return { port: DEFAULT_GATEWAY_PORT };
  // Digits only: `Number` would accept "1e3" or "+80", and `parseInt` would read "8080x" as 8080.
  if (/^\d+$/.test(trimmed)) {
    const port = Number(trimmed);
    if (port >= 1 && port <= MAX_PORT) return { port };
  }
  return { port: DEFAULT_GATEWAY_PORT, invalid: raw ?? "" };
}

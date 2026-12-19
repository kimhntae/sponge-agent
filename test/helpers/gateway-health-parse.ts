/**
 * Test-only reader of the `health` wire (docs `gateway-rpc.md`). No sponge process calls `health` and parses
 * the answer, so the reader lives here, not in `src/`: handler and e2e tests run the real response through it,
 * which also checks what the TypeScript type cannot say (integers, lower bounds). Returns `undefined` on
 * validation failure; never throws. Unknown fields are dropped (the schema allows them for forward compatibility).
 */
import { parserFor } from "../../src/contracts/parse.js";
import { GatewayHealthSchema, type GatewayHealthPayload } from "../../src/contracts/gateway/payloads.js";
import type { ChannelHealth } from "../../src/contracts/channels/adapter.js";

const parseHealth = parserFor(GatewayHealthSchema);

export function parseGatewayHealth(raw: unknown): GatewayHealthPayload | undefined {
  const result = parseHealth(raw);
  if (!result.ok) return undefined;
  const { uptime, nodeVersion, memoryMb, activeSessions, registeredProviders, lanes, logWriteErrors, channels } = result.value;
  return {
    uptime,
    nodeVersion,
    memoryMb,
    activeSessions,
    registeredProviders: [...registeredProviders],
    ...(lanes !== undefined ? { lanes: { running: lanes.running, queued: lanes.queued, maxQueued: lanes.maxQueued } } : {}),
    ...(logWriteErrors !== undefined ? { logWriteErrors } : {}),
    ...(channels !== undefined ? { channels: copyChannelHealth(channels) } : {}),
  };
}

function copyChannelHealth(channels: Record<string, ChannelHealth>): Record<string, ChannelHealth> {
  return Object.fromEntries(
    Object.entries(channels).map(([name, { polling, restarts, lastError }]) => [
      name,
      { polling, restarts, ...(lastError !== undefined ? { lastError } : {}) },
    ]),
  );
}

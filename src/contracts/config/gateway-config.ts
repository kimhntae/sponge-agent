/**
 * contracts/config/gateway-config.ts
 *
 * The `gateway` section of `sponge.config.json`, as far as the gateway's access settings go: the bind
 * host and the auth token. The global config has no schema (each reader takes what it needs), so this
 * is the one place that says what those two fields look like.
 *
 * Lenient on purpose: it is called on the gateway startup path and by the security audit, and a
 * malformed value must not kill either. A field that is not a string is left out, never thrown on.
 */

import { isRecord } from "../parse.js";

export type GatewayAccessConfig = { host?: string; authToken?: string };

/** Reads `host` and `authToken` out of the whole config (`spongeConfig`). Never throws, whatever the input. */
export function parseGatewayAccessConfig(rawConfig: unknown): GatewayAccessConfig {
  if (!isRecord(rawConfig)) return {};
  const section = rawConfig["gateway"];
  if (!isRecord(section)) return {};
  const host = section["host"];
  const authToken = section["authToken"];
  return {
    ...(typeof host === "string" ? { host } : {}),
    ...(typeof authToken === "string" ? { authToken } : {}),
  };
}

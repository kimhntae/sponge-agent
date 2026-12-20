/**
 * contracts/gateway/client-hello.ts
 *
 * How a sponge client introduces itself in the `connect` handshake — one place, because the CLI REPL,
 * the one-shot RPC, and the in-memory test client used to each spell out the frame and the version.
 *
 * `SPONGE_VERSION` is also the version the CLI banner and the setup wizard logo show. It must equal
 * `package.json`'s `version` (a test checks it); it is a constant, not a runtime read of `package.json`,
 * so no IO and no dependence on where the files sit in a release.
 */
import { DEFAULT_PROTOCOL_VERSION } from "./frames.js";

export const SPONGE_VERSION = "0.1.1";

/** The `client` field of `connect` params (the shape `parseConnectParams` checks). */
export interface ConnectClient {
  readonly id: string;
  readonly version: string;
  readonly platform: string;
  readonly mode: string;
}

export interface ConnectParams {
  readonly minProtocol: number;
  readonly maxProtocol: number;
  readonly client: ConnectClient;
}

/**
 * `connect` params for a sponge client: this build's protocol and version, on Node. Only who connects
 * (`id`) and how (`mode`) differ between callers; the rest may be overridden by a test client.
 */
export function buildConnectParams(
  client: Pick<ConnectClient, "id" | "mode"> & Partial<ConnectClient>,
): ConnectParams {
  return {
    minProtocol: DEFAULT_PROTOCOL_VERSION,
    maxProtocol: DEFAULT_PROTOCOL_VERSION,
    client: { version: SPONGE_VERSION, platform: "node", ...client },
  };
}

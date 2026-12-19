/**
 * adapters/channels/cli/gateway-rpc.ts
 *
 * Minimal client that sends a one-shot RPC to a running Gateway (WARN-01·02).
 *
 * `sponge project new` runs as a separate process. Writing the registry file directly would race
 * with the Gateway in a read-modify-write. So when the Gateway is up, this helper sends an RPC
 * instead, keeping the Gateway as the registry's only writer (the new project also joins the
 * system job queue at once). WsReplClient is coupled to the REPL stream callbacks,
 * so it is not reused.
 */
import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import { CLIENT_MODE_PROBE } from "../../../contracts/gateway/params.js";
import { buildConnectParams } from "../../../contracts/gateway/client-hello.js";
import { parseProtocolMismatch, type GatewayActivity } from "../../../contracts/gateway/protocol-mismatch.js";
import { readRpcErrorMessage } from "../../../contracts/gateway/command-responses.js";
import { isRecord, parseJsonRecord } from "../../../contracts/parse.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";

const ONESHOT_TIMEOUT_MS = 10_000;

/**
 * The Gateway did not answer a one-shot request in time. A type rather than a message, so a caller
 * that shows the failure can word it in the display language; the message itself is fixed English
 * like this helper's other errors.
 */
export class GatewayRpcTimeoutError extends Error {
  constructor(readonly method: string) {
    super(`gateway RPC timed out: ${method}`);
    this.name = "GatewayRpcTimeoutError";
  }
}

/**
 * The Gateway refused the handshake because it speaks another protocol (a different build is running).
 * `activity` is what it reported as in progress; undefined when it is a build that does not report it.
 */
export class GatewayProtocolMismatchError extends Error {
  constructor(
    readonly gatewayProtocol: number,
    readonly activity: GatewayActivity | undefined,
  ) {
    super(`gateway protocol mismatch: gateway speaks ${gatewayProtocol}`);
    this.name = "GatewayProtocolMismatchError";
  }
}

/**
 * Sends a single req after the handshake and returns the res payload. Failures are thrown.
 * With `probe: true` it connects as a one-shot probe. The Gateway does not read a disconnect of
 * this connection as the CLI leaving, so it makes no idle judgment.
 * `logger` records frames dropped because they are not a JSON record; without it they are still dropped.
 */
export async function gatewayOneShotRequest(
  url: string,
  method: string,
  params: Record<string, unknown>,
  options: { timeoutMs?: number; probe?: boolean; logger?: StructuredLogger } = {},
): Promise<Record<string, unknown>> {
  const timeoutMs = options.timeoutMs ?? ONESHOT_TIMEOUT_MS;
  const ws = new WebSocket(url);
  const connectId = randomUUID();
  const requestId = randomUUID();

  try {
    return await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new GatewayRpcTimeoutError(method));
      }, timeoutMs);
      const fail = (err: Error): void => {
        clearTimeout(timeout);
        reject(err);
      };

      ws.on("error", (err) => fail(err instanceof Error ? err : new Error(String(err))));
      ws.on("open", () => {
        ws.send(
          JSON.stringify({
            type: "req",
            id: connectId,
            method: "connect",
            params: buildConnectParams({ id: "sponge-cli-oneshot", mode: options.probe ? CLIENT_MODE_PROBE : "cli" }),
          }),
        );
      });
      ws.on("message", (data) => {
        // A frame that is not a JSON record is dropped with a warning; the request keeps waiting (T-712).
        // Only reason and length are logged, never the frame itself.
        const text = data.toString();
        const parsed = parseJsonRecord(text);
        if (!parsed.ok) {
          options.logger?.warn("cli.rpc_oneshot.frame_rejected", { reason: parsed.reason, length: text.length });
          return;
        }
        const frame = parsed.value;
        if (frame["type"] !== "res") return;
        if (frame["id"] === connectId) {
          if (frame["ok"] !== true) {
            const mismatch = parseProtocolMismatch(frame["error"]);
            fail(
              mismatch
                ? new GatewayProtocolMismatchError(mismatch.expectedProtocol, mismatch.activity)
                : new Error(`gateway handshake failed: ${JSON.stringify(frame["error"])}`),
            );
            return;
          }
          ws.send(JSON.stringify({ type: "req", id: requestId, method, params }));
          return;
        }
        if (frame["id"] === requestId) {
          clearTimeout(timeout);
          if (frame["ok"] === true) {
            const payload = frame["payload"];
            resolve(isRecord(payload) ? payload : {});
          } else {
            // The reader reads a missing error as none, but this answer already failed: it still needs the fallback.
            const fallback = `${method} failed`;
            fail(new Error(readRpcErrorMessage(frame, fallback) ?? fallback));
          }
        }
      });
    });
  } finally {
    ws.close();
  }
}

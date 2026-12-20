/**
 * adapters/gateway/handlers/owner-command-result.ts
 *
 * What the owner command RPCs (`grants.*`, `bypass.*`, `structure.*`, `project.*`, `browser.*`) share: who the caller
 * is, and how a service result becomes an RPC answer. The service (`contracts/commands/owner-commands.ts`)
 * decides and words everything; these handlers only validate parameters and translate.
 *
 * A refusal stays an error, as before the service existed: `forbidden` → `FORBIDDEN`, anything else →
 * `INVALID_REQUEST`, with the service's sentence as the message. A failure that carries the fixed English
 * reason behind that sentence (`/project`) adds it as `details.reason`. A success is the service's
 * structured fields plus `text`.
 */
import type { OwnerCommandCaller, OwnerCommandResult } from "../../../contracts/commands/owner-commands.js";
import { ErrorCodes } from "../../../contracts/gateway/frames.js";
import { gatewayError } from "./gateway-error.js";
import type { MethodContext } from "../handler-types.js";

/**
 * A request that reached a handler came over a connection that passed the gateway's connection gate
 * (`ws-connection.ts`); the agent cannot reach the gateway port because of the sandbox.
 */
export const GATEWAY_CALLER: OwnerCommandCaller = { source: "gateway-connection" };

/** The gateway caller naming the connection that asked, so a deletion can tell its window from the others. */
export function connectionCaller(context: MethodContext | undefined): OwnerCommandCaller {
  const connId = context?.connection?.connId;
  return connId !== undefined ? { source: "gateway-connection", connectionId: connId } : GATEWAY_CALLER;
}

/** The success fields without `ok`; throws the refusal as a gateway error. */
export function answer<T extends object>(result: OwnerCommandResult<T>): Omit<Extract<OwnerCommandResult<T>, { ok: true }>, "ok"> {
  if (!result.ok) {
    const code = result.kind === "forbidden" ? ErrorCodes.FORBIDDEN : ErrorCodes.INVALID_REQUEST;
    throw gatewayError(code, result.text, result.reason !== undefined ? { reason: result.reason } : undefined);
  }
  const { ok: _ok, ...fields } = result;
  return fields;
}

/**
 * adapters/gateway/handlers/gateway-error.ts
 *
 * The one way a handler fails with a gateway error frame: an `Error` carrying the built frame as
 * `gatewayError`, which the dispatcher sends back as the response's `error`. Every handler that rejects
 * a request goes through here so the frame shape cannot drift between handler files (T-554 D6).
 */
import { ErrorCodes, buildError } from "../../../contracts/gateway/frames.js";

export type HandlerError = Error & { gatewayError: ReturnType<typeof buildError> };

export function gatewayError(code: string, message: string, details?: unknown): HandlerError {
  const built = buildError(code, message, details);
  return Object.assign(new Error(built.message), { gatewayError: built });
}

/**
 * Whether a thrown value carries a gateway error frame. Only a truthy `gatewayError` is checked, not
 * `instanceof Error`: the dispatcher has always forwarded any object carrying one. The frame shape is
 * trusted because it is built here, inside the process — a thrown value is not external input.
 */
function carriesGatewayError(error: unknown): error is Pick<HandlerError, "gatewayError"> {
  return typeof error === "object" && error !== null && "gatewayError" in error && Boolean(error.gatewayError);
}

/** The frame a handler threw through `gatewayError`, sent back as the response's `error`; undefined for any other throw. */
export function gatewayErrorOf(error: unknown): HandlerError["gatewayError"] | undefined {
  return carriesGatewayError(error) ? error.gatewayError : undefined;
}

/**
 * The config file refused the write (newer sponge's file, broken file) — `CONFIG_WRITE_REFUSED`. `message` is the
 * reason sentence shown to the user; `cause` keeps the underlying config error for logs and callers.
 */
export function configWriteRefused(message: string, cause: unknown): HandlerError {
  const error = gatewayError(ErrorCodes.CONFIG_WRITE_REFUSED, message);
  error.cause = cause;
  return error;
}

/** The request itself is wrong (bad params, unknown id) — `INVALID_REQUEST`. */
export function invalidRequest(message: string, details?: unknown): HandlerError {
  return gatewayError(ErrorCodes.INVALID_REQUEST, message, details);
}

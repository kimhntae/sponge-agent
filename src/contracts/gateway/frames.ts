/**
 * contracts/gateway/frames.ts
 *
 * Gateway WS frame contract: frame schemas, error payloads, and frame validation.
 * (Per-method RPC parameter validation is in params.ts; response payloads are in payloads.ts)
 */
import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

/**
 * The wire contract's name. Raised only for a breaking change — a field removed, a meaning changed, a required field
 * added — never for an added optional field. Whether a running Gateway is the same build as the CLI is a separate
 * question, answered by the build identity in `status` (`core/gateway/build-identity.ts`, T-1734).
 */
export const DEFAULT_PROTOCOL_VERSION = 47;

export const ErrorCodes = {
  INVALID_REQUEST: "INVALID_REQUEST",
  UNAVAILABLE: "UNAVAILABLE",
  /** Method calls are rejected when the connection is not authenticated (non-loopback + token mismatch). */
  FORBIDDEN: "FORBIDDEN",
  /**
   * A write to the config file was refused because of the file itself (written by a newer sponge, or broken).
   * The message is the reason sentence in the display language, meant for the screen — unlike other codes,
   * whose message is internal detail for the log.
   */
  CONFIG_WRITE_REFUSED: "CONFIG_WRITE_REFUSED",
} as const;

const GatewayErrorSchema = Type.Object({
  code: Type.String(),
  message: Type.String(),
  details: Type.Optional(Type.Unknown()),
});

const RequestFrameSchema = Type.Object({
  type: Type.Literal("req"),
  id: Type.String({ minLength: 1 }),
  method: Type.String({ minLength: 1 }),
  params: Type.Optional(Type.Unknown()),
});

export type GatewayError = Static<typeof GatewayErrorSchema>;
export type RequestFrame = Static<typeof RequestFrameSchema>;

/**
 * Result of reading an RPC request's params at the boundary: the values read, typed, or the reason the
 * request is refused. Handlers use only `value`, so the fields checked and the fields read cannot drift apart.
 */
export type ParsedParams<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: string };

export function buildError(code: string, message: string, details?: unknown): GatewayError {
  const error: GatewayError = { code, message };
  if (details !== undefined) {
    error.details = details;
  }
  return error;
}

export function validateRequestFrame(frame: unknown): frame is RequestFrame {
  return Value.Check(RequestFrameSchema, frame);
}

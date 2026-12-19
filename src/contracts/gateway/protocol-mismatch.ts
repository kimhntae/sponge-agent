/**
 * contracts/gateway/protocol-mismatch.ts
 *
 * The error a Gateway returns when a `connect` asks for a protocol it does not speak. It is the only frame
 * an old and a new build must always read from each other, so its shape is fixed independently of the
 * protocol number: a shape test (`test/contracts/gateway/protocol-mismatch.test.ts`) pins it, while the wire
 * fingerprint test pins everything else to the number. Only optional fields may be added.
 *
 * `activity` is what the CLI needs to decide whether replacing that Gateway is safe (unfinished runs, other
 * attached clients). A Gateway older than this field sends `expectedProtocol` only; the reader treats the
 * missing activity as unknown.
 */
import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { isRecord } from "../parse.js";

export const PROTOCOL_MISMATCH_MESSAGE = "protocol mismatch";

export const GatewayActivitySchema = Type.Object({
  activeRuns: Type.Integer({ minimum: 0 }),
  clients: Type.Integer({ minimum: 0 }),
});
export type GatewayActivity = Static<typeof GatewayActivitySchema>;

export const ProtocolMismatchDetailsSchema = Type.Object({
  expectedProtocol: Type.Integer(),
  activity: Type.Optional(GatewayActivitySchema),
});
export type ProtocolMismatchDetails = Static<typeof ProtocolMismatchDetailsSchema>;

export function buildProtocolMismatchDetails(
  expectedProtocol: number,
  activity: GatewayActivity | undefined,
): ProtocolMismatchDetails {
  return activity === undefined ? { expectedProtocol } : { expectedProtocol, activity };
}

/**
 * Reads a handshake error frame's `error` field. Both the message and the details must match; anything
 * else (auth failure, malformed params) is not a protocol mismatch. Extra fields are ignored and dropped.
 */
export function parseProtocolMismatch(error: unknown): ProtocolMismatchDetails | undefined {
  if (!isRecord(error) || error["message"] !== PROTOCOL_MISMATCH_MESSAGE) return undefined;
  const details = error["details"];
  if (!Value.Check(ProtocolMismatchDetailsSchema, details)) return undefined;
  const checked = details as ProtocolMismatchDetails;
  return buildProtocolMismatchDetails(
    checked.expectedProtocol,
    checked.activity === undefined
      ? undefined
      : { activeRuns: checked.activity.activeRuns, clients: checked.activity.clients },
  );
}

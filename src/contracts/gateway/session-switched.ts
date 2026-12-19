/**
 * contracts/gateway/session-switched.ts
 *
 * Events that keep every CLI window of one session on the same screen (T-234).
 *
 * - `sessionSwitched`: another window of the session started a new conversation (`/clear` → `cleared`) or went
 *   back to a closed one (`/resume` → `resumed`, with the same recent turns the `/resume` answer carries).
 *   The gateway sends it after the switch succeeded, to the session's windows except the one that asked.
 * - `permissionSettled`: an approval shown in every window of the session was answered in one of them; the
 *   others close their dialog for that request.
 *
 * Both are parsed fail-soft like `securityAlert`: a newer server paired with an older CLI must not crash it,
 * and a malformed frame is dropped instead of half-applied.
 */
import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

export const SESSION_SWITCHED_EVENT = "sessionSwitched";
export const PERMISSION_SETTLED_EVENT = "permissionSettled";

export const SessionSwitchedPayloadSchema = Type.Object({
  sessionKey: Type.String({ minLength: 1 }),
  kind: Type.Union([Type.Literal("cleared"), Type.Literal("resumed")]),
  /** `resumed` only: transcript lines of the conversation switched to. Each line is checked by the reader. */
  messages: Type.Optional(Type.Array(Type.Unknown())),
  /**
   * `resumed` only: how many lines of that conversation a newer build wrote and its record left out (T-1752);
   * absent when none. Unknown here and read by `readNewerLines`, so a malformed value does not drop the event.
   */
  newerLines: Type.Optional(Type.Unknown()),
});
export type SessionSwitchedPayload = Static<typeof SessionSwitchedPayloadSchema>;

/**
 * Why the approval closed: `answered` (another window decided) or `timeout` (the router's deadline passed).
 * The payload carries a plain string on purpose: a value this CLI does not know must not drop the frame
 * (the dialog would stay open), so readers treat anything but `timeout` as `answered`.
 */
export type PermissionSettledReason = "answered" | "timeout";

export const PermissionSettledPayloadSchema = Type.Object({
  requestId: Type.String({ minLength: 1 }),
  reason: Type.Optional(Type.String()),
});
export type PermissionSettledPayload = Static<typeof PermissionSettledPayloadSchema>;

export function parseSessionSwitchedPayload(raw: unknown): SessionSwitchedPayload | undefined {
  return Value.Check(SessionSwitchedPayloadSchema, raw) ? raw : undefined;
}

export function parsePermissionSettledPayload(raw: unknown): PermissionSettledPayload | undefined {
  return Value.Check(PermissionSettledPayloadSchema, raw) ? raw : undefined;
}

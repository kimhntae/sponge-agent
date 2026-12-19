/**
 * contracts/gateway/security-alert.ts
 *
 * `securityAlert` WS event payload — the gateway broadcasts it to CLI/WS clients when the
 * protected-set post-hoc audit hits (`app/security/protected-set-auditor.ts`).
 *
 * Why not reuse `cronResult`: the CLI displays that event as a cron result, and if the alert
 * looks like a cron result, users ignore it.
 */
import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

export const SECURITY_ALERT_EVENT = "securityAlert";

export const SecurityAlertPayloadSchema = Type.Object(
  {
    sessionKey: Type.String({ minLength: 1 }),
    text: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);
export type SecurityAlertPayload = Static<typeof SecurityAlertPayloadSchema>;

/** Validates fail-soft so a newer server paired with an older CLI does not crash
 * (same convention as `cronResult`). */
export function parseSecurityAlertPayload(raw: unknown): SecurityAlertPayload | undefined {
  return Value.Check(SecurityAlertPayloadSchema, raw) ? raw : undefined;
}

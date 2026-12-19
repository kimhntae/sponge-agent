import { describe, expect, it } from "vitest";
import { Value } from "@sinclair/typebox/value";
import {
  SecurityAlertPayloadSchema,
  parseSecurityAlertPayload,
} from "../../../src/contracts/gateway/security-alert.js";

describe("W-1 securityAlert payload 스키마", () => {
  it("유효 payload만 통과한다", () => {
    const ok = { sessionKey: "project:x:cli:main", text: "⚠️" };
    expect(Value.Check(SecurityAlertPayloadSchema, ok)).toBe(true);
    expect(parseSecurityAlertPayload(ok)).toEqual(ok);
  });

  it.each([{}, { sessionKey: "" , text: "t" }, { sessionKey: "s", text: 1 }, { sessionKey: "s", text: "" }, null])(
    "손상 payload %j → undefined",
    (raw) => {
      expect(parseSecurityAlertPayload(raw)).toBeUndefined();
    },
  );
});

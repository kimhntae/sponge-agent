// T-2119 — Google 은 틀린 키에 400 을 준다. `details[].reason` 의 API_KEY_INVALID 만 근거다.
import { describe, expect, it } from "vitest";
import { bodySaysInvalidKey, saysInvalidKey } from "../../../../src/adapters/providers/gemini/invalid-key.js";

const REASON = { "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "API_KEY_INVALID", domain: "googleapis.com" };
const LOCALIZED = { "@type": "type.googleapis.com/google.rpc.LocalizedMessage", locale: "en-US", message: "API key not valid." };

describe("saysInvalidKey (T-2119)", () => {
  it("G1 어느 항목에 있든 알아본다", () => {
    expect(saysInvalidKey([REASON, LOCALIZED])).toBe(true);
    expect(saysInvalidKey([LOCALIZED, REASON])).toBe(true);
  });

  it.each([
    [undefined],
    [null],
    ["API_KEY_INVALID"],
    [REASON],
    [[]],
    [["API_KEY_INVALID"]],
    [[null]],
    [[{ reason: "INVALID_ARGUMENT" }]],
    [[{ message: "API_KEY_INVALID" }]],
  ])("G2 다른 모양 %j 은 아니고 던지지 않는다", (details) => {
    expect(saysInvalidKey(details)).toBe(false);
  });

  it.each(["", "not json", "null", "[]", '{"error":"API_KEY_INVALID"}', '{"error":{"message":"API_KEY_INVALID"}}'])(
    "G2 본문 %j 은 아니고 던지지 않는다",
    (body) => {
      expect(bodySaysInvalidKey(body)).toBe(false);
    },
  );
});

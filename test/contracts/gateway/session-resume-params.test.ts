import { describe, expect, it } from "vitest";
import { parseSessionsResumeParams } from "../../../src/contracts/gateway/params.js";

describe("sessions.resume params (T-021)", () => {
  it("C-36 sessionKey·sessionId 가 둘 다 비지 않은 문자열이어야 통과", () => {
    expect(parseSessionsResumeParams({ sessionKey: "project:main:cli", sessionId: "abc" })).toEqual({
      ok: true,
      value: { sessionKey: "project:main:cli", sessionId: "abc" },
    });
    for (const params of [
      undefined,
      "x",
      {},
      { sessionKey: "", sessionId: "abc" },
      { sessionKey: 3, sessionId: "abc" },
      { sessionKey: "project:main:cli" },
      { sessionKey: "project:main:cli", sessionId: 7 },
      { sessionKey: "project:main:cli", sessionId: "  " },
    ]) {
      expect(parseSessionsResumeParams(params).ok, JSON.stringify(params)).toBe(false);
    }
  });
});

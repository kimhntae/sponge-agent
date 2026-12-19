import { describe, expect, it } from "vitest";
import { parseCronResultPayload } from "../../../src/contracts/cron/delivery.js";

describe("parseCronResultPayload", () => {
  it("정상 payload → 통과", () => {
    const result = parseCronResultPayload({ sessionKey: "project:daily:cron:j1", text: "⏰ 브리핑\n\n내용" });
    expect(result).toEqual({ sessionKey: "project:daily:cron:j1", text: "⏰ 브리핑\n\n내용" });
  });

  it("text가 빈 문자열이어도 통과 (빈 텍스트 판단은 배달측 책임)", () => {
    expect(parseCronResultPayload({ sessionKey: "project:daily:cron:j1", text: "" })).toEqual({
      sessionKey: "project:daily:cron:j1",
      text: "",
    });
  });

  it("sessionKey 빈 문자열 → undefined", () => {
    expect(parseCronResultPayload({ sessionKey: "", text: "hi" })).toBeUndefined();
  });

  it("필수 필드 누락 → undefined", () => {
    expect(parseCronResultPayload({ text: "hi" })).toBeUndefined();
    expect(parseCronResultPayload({ sessionKey: "project:daily:cron:j1" })).toBeUndefined();
  });

  it("완전히 다른 형태(비객체) → undefined", () => {
    expect(parseCronResultPayload("not-an-object")).toBeUndefined();
    expect(parseCronResultPayload(undefined)).toBeUndefined();
  });
});

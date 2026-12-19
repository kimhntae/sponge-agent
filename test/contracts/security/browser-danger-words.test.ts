/**
 * 위험한 말 목록은 데이터 파일이고 읽을 때 스키마로 검증한다 (spec PM-29, T-1859 — 2026-12-03 사용자: JSON 데이터로 옮긴다).
 */
import { Value } from "@sinclair/typebox/value";
import { describe, expect, it } from "vitest";
import raw from "../../../src/contracts/security/browser-danger-words.json" with { type: "json" };
import { DANGER_WORDS, DangerWordsSchema } from "../../../src/contracts/security/browser-danger-words.js";

describe("위험한 말 데이터 (PM-29, T-1859)", () => {
  it("PM-29 데이터 파일이 스키마를 지키고, 모듈은 파일 그대로를 내준다 — 한·영 한 파일", () => {
    expect(Value.Check(DangerWordsSchema, raw)).toBe(true);
    expect(DANGER_WORDS).toEqual(raw);
    expect(DANGER_WORDS.ko).toContain("결제");
    expect(DANGER_WORDS.en).toContain("checkout");
  });

  it("PM-29 스키마는 빈 목록·빈 말·공백 든 말·대문자 영어·모르는 칸을 거부한다", () => {
    for (const bad of [
      { ko: [], en: ["pay"] },
      { ko: ["결제"], en: [] },
      { ko: [""], en: ["pay"] },
      { ko: ["결 제"], en: ["pay"] },
      { ko: ["결제"], en: ["Pay"] },
      { ko: ["결제"], en: ["pay"], ja: ["購入"] },
      { ko: ["결제"] },
    ]) {
      expect(Value.Check(DangerWordsSchema, bad), JSON.stringify(bad)).toBe(false);
    }
  });
});

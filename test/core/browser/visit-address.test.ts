/**
 * 접속 기록의 주소 — 물음표·# 뒤를 남기지 않는 규칙 하나 (T-1501 §5 A-01~A-09).
 */
import { describe, expect, it } from "vitest";
import { stripQuery, visitAddress } from "../../../src/core/browser/visit-address.js";

describe("visitAddress", () => {
  it("A-01 질의·조각은 빠지고 호스트+경로만", () => {
    expect(visitAddress("https://ex.com/a/b?q=secret&token=x#frag")).toBe("ex.com/a/b");
  });

  it("A-02 경로 없는 주소는 /", () => {
    expect(visitAddress("https://ex.com/")).toBe("ex.com/");
    expect(visitAddress("https://ex.com")).toBe("ex.com/");
  });

  it("A-03 포트는 호스트에 남는다", () => {
    expect(visitAddress("http://ex.com:8080/p?x")).toBe("ex.com:8080/p");
  });

  it("A-04 사용자 정보는 남지 않는다", () => {
    expect(visitAddress("https://user:pw@ex.com/p")).toBe("ex.com/p");
  });

  it("A-05 긴 경로는 300자에서 자르고 질의는 없다", () => {
    const out = visitAddress(`https://ex.com/${"a".repeat(400)}?q=1#x`);
    expect(out).toHaveLength(300);
    expect(out).not.toMatch(/[?#]/);
  });

  it.each([
    ["javascript:alert(1)", "javascript:"],
    ["data:text/html,<b>x", "data:"],
    ["file:///etc/passwd", "file:"],
    ["about:blank", "about:"],
  ])("A-06 웹 주소가 아닌 %s 는 종류만", (raw, expected) => {
    expect(visitAddress(raw)).toBe(expected);
  });

  it.each([["not a url"], [""]])("A-07 주소가 아닌 글(%j)은 빈 문자열", (raw) => {
    expect(visitAddress(raw)).toBe("");
  });

  it("A-08 인코딩된 %3F 는 경로로 남고 진짜 질의는 없다", () => {
    expect(visitAddress("https://ex.com/%3Fnot-query?real=1")).toBe("ex.com/%3Fnot-query");
  });
});

describe("stripQuery", () => {
  it("A-09 응답 목록 규칙 — origin+경로, 질의·조각 없음", () => {
    expect(stripQuery("https://ex.com/a?b#c")).toBe("https://ex.com/a");
  });
});

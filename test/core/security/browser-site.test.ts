import { describe, expect, it } from "vitest";
import { domainCandidate, isWithinDomain } from "../../../src/core/security/browser-site.js";

/** "도메인 전체" 후보 (spec PM-26, design D8) — §5 케이스 D1~D8. */
describe("domainCandidate", () => {
  it("PM-26 D1 하위 호스트 → 등록 도메인", () => {
    expect(domainCandidate("fin.land.naver.com")).toBe("naver.com");
  });

  it.each([
    ["www.example.co.kr", "example.co.kr"],
    ["a.b.go.kr", "b.go.kr"],
    ["x.y.ac.uk", "y.ac.uk"],
  ])("PM-26 D2 국가 코드 2단계 %s → %s", (host, domain) => {
    expect(domainCandidate(host)).toBe(domain);
  });

  it("PM-26 D3 com.au", () => {
    expect(domainCandidate("shop.foo.com.au")).toBe("foo.com.au");
  });

  it("PM-26 D4 등록 도메인 자신은 같은 값 — 창 글자와 저장값이 같다", () => {
    expect(domainCandidate("naver.com")).toBe("naver.com");
  });

  it.each(["me.github.io", "app.vercel.app", "github.io"])("PM-26 D5 나눠 쓰는 호스팅 %s → 후보 없음", (host) => {
    expect(domainCandidate(host)).toBeNull();
  });

  it.each(["93.184.216.34", "2606:2800:220:1:248:1893:25c8:1946"])("PM-26 D6 IP %s → 후보 없음", (host) => {
    expect(domainCandidate(host)).toBeNull();
  });

  it("PM-26 D7 단일 라벨 → 후보 없음", () => {
    expect(domainCandidate("localhost")).toBeNull();
  });

  it("PM-26 D8 접미사 자신(co.kr) → 후보 없음", () => {
    expect(domainCandidate("co.kr")).toBeNull();
  });
});

describe("isWithinDomain", () => {
  it("도메인 자신과 그 아래 호스트만 — 이름이 비슷한 다른 도메인은 아니다", () => {
    expect(isWithinDomain("mail.naver.com", "naver.com")).toBe(true);
    expect(isWithinDomain("naver.com", "naver.com")).toBe(true);
    expect(isWithinDomain("notnaver.com", "naver.com")).toBe(false);
  });
});

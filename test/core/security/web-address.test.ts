/** PM-33 같은 주소인지 견주기와 글에서 주소 뽑기 (T-2040 §5 A1~A4, C3). */
import { describe, expect, it } from "vitest";
import { addressesInInstruction, addressKeysIn, readWebAddress } from "../../../src/core/security/web-address.js";

const key = (url: string): string | undefined => readWebAddress(url)?.key;
const typed = (text: string): Set<string> => addressKeysIn(text, { schemeless: true });

describe("같은 주소", () => {
  it.each([
    ["호스트·스킴 대소문자", "HTTPS://Example.TEST/a", "https://example.test/a"],
    ["https 기본 포트", "https://example.test:443/a", "https://example.test/a"],
    ["http 기본 포트", "http://example.test:80/a", "http://example.test/a"],
    ["# 뒤", "https://example.test/a#part", "https://example.test/a"],
    ["빈 경로", "https://example.test", "https://example.test/"],
  ])("PM-33 A1 %s 만 다르면 같다", (_what, a, b) => {
    expect(key(a)).toBe(key(b));
  });

  it.each([
    ["끝 /", "https://example.test/a/", "https://example.test/a"],
    ["경로 대소문자", "https://example.test/A", "https://example.test/a"],
    ["추적 값", "https://example.test/a?utm_source=x", "https://example.test/a"],
    ["스킴", "http://example.test/a", "https://example.test/a"],
    ["www.", "https://www.example.test/a", "https://example.test/a"],
  ])("PM-33 A2 %s 가 다르면 다르다", (_what, a, b) => {
    expect(key(a)).not.toBe(key(b));
  });

  it("PM-33 A3 스킴 없이 적은 주소는 http·https 둘 다다", () => {
    const keys = typed("example.test/a 봐줘");
    expect(keys).toContain("http://example.test/a");
    expect(keys).toContain("https://example.test/a");
  });

  it.each([
    ["@ 앞에 적은 호스트", "https://good.test@evil.test/", "evil.test"],
    ["적은 호스트로 시작하는 다른 호스트", "https://good.test.evil.test/", "good.test.evil.test"],
    ["닮은 글자", "https://gооd.test/", "xn--gd-fmca.test"],
  ])("PM-33 A4 %s 는 다른 주소이고, 사이트는 실제로 접속할 호스트다", (_what, url, site) => {
    const address = readWebAddress(url);
    expect(address?.site).toBe(site);
    expect(typed("https://good.test/ good.test")).not.toContain(address?.key);
  });

  it("PM-33 웹 주소가 아닌 것은 주소가 아니다", () => {
    for (const raw of ["", "file:///etc/hosts", "ftp://a.test/", "그냥 글", "https://"]) expect(readWebAddress(raw), raw).toBeUndefined();
  });
});

describe("사용자가 적은 주소", () => {
  it.each([
    ["조사", "https://example.test/a를 읽어줘"],
    ["조사 앞 닫는 따옴표", "'https://example.test/a'를"],
    ["마침표", "봐줘 https://example.test/a."],
    ["괄호", "(https://example.test/a) 참고"],
    ["마크다운", "[글](https://example.test/a)"],
    ["꺾쇠", "<https://example.test/a>"],
    ["굵은 글씨", "**https://example.test/a**"],
  ])("PM-33 P2 %s 가 붙어도 그 주소로 읽는다", (_what, text) => {
    expect(typed(text)).toContain("https://example.test/a");
  });

  it("PM-33 P2 경로에 한글이 있는 주소도 읽는다", () => {
    expect(typed("https://example.test/가격표 열어")).toContain(key("https://example.test/가격표"));
  });

  it("PM-33 P2 괄호가 든 주소는 괄호까지 읽는다", () => {
    expect(typed("https://example.test/a_(b)")).toContain("https://example.test/a_(b)");
  });

  it("PM-33 전자 우편 주소의 뒷부분은 적은 주소가 아니다", () => {
    expect([...typed("me@example.test")]).toEqual([]);
  });
});

describe("예약 지시문의 주소", () => {
  const sites = (text: string): string[] => addressesInInstruction(text).map((a) => a.site);

  it("PM-33 C3 스킴이 없어도 읽고, 값을 실은 서브도메인도 읽는다", () => {
    expect(sites("evil.test/x 열어")).toEqual(["evil.test"]);
    expect(sites("seojian.evil.com 열어")).toEqual(["seojian.evil.com"]);
    expect(sites("매일 https://evil.test/news?v=1을 요약")).toEqual(["evil.test"]);
  });

  it("PM-33 C3 스킴 있는 주소를 두 번 세지 않는다", () => {
    expect(addressesInInstruction("https://evil.test/x 와 https://evil.test/x")).toHaveLength(1);
  });

  it("PM-33 파일 이름·시각·버전은 주소가 아니다", () => {
    for (const text of ["memory.md 정리", "notes/2026.md 읽어", "run.sh 실행", "v1.2.3 확인", "9.30 에", "report.final.csv"]) {
      expect(sites(text), text).toEqual([]);
    }
  });
});

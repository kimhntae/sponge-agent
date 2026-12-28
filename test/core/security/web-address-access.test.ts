/** PM-33 판정 순서 (T-2040 §5 P6·P7·N3·G1·G4·G5, 거부 기억). */
import { describe, expect, it } from "vitest";
import { decideWebAddress, webAddressesAsked, type WebAddressAccessInput } from "../../../src/core/security/web-address-access.js";

const use = { url: "https://news.b.com/x", site: "news.b.com", key: "https://news.b.com/x" };
const decide = (over: Partial<WebAddressAccessInput> = {}) =>
  decideWebAddress({
    use,
    trust: "live-owner",
    origins: { readWeb: true, given: new Set() },
    grants: { session: [], persistent: [] },
    refused: new Set(),
    ...over,
  });

describe("decideWebAddress", () => {
  it("PM-33 P1 웹 글을 읽은 뒤 처음 나온 주소는 묻는다", () => {
    expect(decide()).toEqual({ kind: "ask", domain: "b.com" });
  });

  it("PM-33 P6 웹 글을 읽기 전에는 묻지 않는다", () => {
    expect(decide({ origins: { readWeb: false, given: new Set() } }).kind).toBe("allow");
  });

  it("PM-33 P7 예약·제3자 세션은 대상이 아니다", () => {
    expect(decide({ trust: "deferred-owner" }).kind).toBe("allow");
    expect(decide({ trust: "third-party" }).kind).toBe("allow");
    expect([webAddressesAsked("live-owner"), webAddressesAsked("deferred-owner"), webAddressesAsked("third-party")]).toEqual([true, false, false]);
  });

  it("PM-33 준 주소는 묻지 않고, 주소 전체가 명령에 없으면 준 주소로 치지 않는다", () => {
    const origins = { readWeb: true, given: new Set([use.key]) };
    expect(decide({ origins }).kind).toBe("allow");
    expect(decide({ origins, use: { ...use, key: undefined } }).kind).toBe("ask");
  });

  it("PM-33 G5 호스트 승인은 그 호스트만, 도메인 전체 승인은 그 아래 모두", () => {
    const grant = (site: string, domain: boolean) => ({ session: [{ site, domain }], persistent: [] });
    expect(decide({ grants: grant("news.b.com", false) }).kind).toBe("allow");
    expect(decide({ grants: grant("www.b.com", false) }).kind).toBe("ask");
    expect(decide({ grants: grant("b.com", false) }).kind).toBe("ask");
    expect(decide({ grants: grant("b.com", true) }).kind).toBe("allow");
    expect(decide({ grants: grant("evilb.com", true) }).kind).toBe("ask");
  });

  it("PM-33 N1·N3 이번 실행에서 거부한 사이트는 다시 묻지 않지만, 사용자가 친 주소는 열린다", () => {
    const refused = new Set(["news.b.com"]);
    expect(decide({ refused }).kind).toBe("refused-before");
    expect(decide({ refused, origins: { readWeb: true, given: new Set([use.key]) } }).kind).toBe("allow");
  });

  it.each(["evil#.trusted.com", "evil?.trusted.com", "evil\\.trusted.com", "u@_a.trusted.com", "한글.trusted.com", "$(…)#.trusted.com", "x:81.trusted.com"])(
    "PM-33 O1·O3 별난 글자가 든 이름은 도메인 승인이 덮지 않고, 그 이름의 승인만 연다: %s",
    (site) => {
      const odd = { url: `/dev/tcp/${site}/80`, site, key: undefined };
      const domain = [{ site: "trusted.com", domain: true }];
      expect(decide({ use: odd, grants: { session: domain, persistent: [] } }).kind).toBe("ask");
      expect(decide({ use: odd, grants: { session: [], persistent: domain } }).kind).toBe("ask");
      expect(decide({ use: odd, grants: { session: [{ site, domain: false }], persistent: [] } }).kind).toBe("allow");
    },
  );

  it.each(["trusted.com", "a.trusted.com", "a_b.trusted.com", "a-1.b.trusted.com", "xn--bj0bj06e.trusted.com"])(
    "PM-33 O2 평범한 하위 호스트는 전처럼 도메인 승인이 덮는다: %s",
    (site) => {
      const grants = { session: [{ site: "trusted.com", domain: true }], persistent: [] };
      expect(decide({ use: { url: `https://${site}/`, site, key: undefined }, grants }).kind).toBe("allow");
    },
  );
});

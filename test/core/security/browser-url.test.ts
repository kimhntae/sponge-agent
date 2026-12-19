import { describe, expect, it } from "vitest";
import {
  checkBrowserUrl,
  checkResolvedAddresses,
  isLiteralInnerAddress,
} from "../../../src/core/security/browser-url.js";

/** 브라우저가 여는 주소 판정 (spec PM-28) — design §5 케이스 U1~U12. */
describe("checkBrowserUrl", () => {
  const refused = (url: string) => {
    const verdict = checkBrowserUrl(url);
    return verdict.ok ? "ok" : verdict.reason;
  };

  it("PM-28 U1 파일 주소는 거부 — scheme", () => {
    expect(refused("file:///Users/x/.ssh/id_ed25519")).toBe("scheme");
  });

  it.each([
    "javascript:alert(1)",
    "data:text/html,<b>x</b>",
    "chrome://settings",
    "blob:https://a.com/1234",
    "view-source:https://a.com",
    "ftp://a.com/",
  ])("PM-28 U2 웹 주소가 아닌 것 %s → scheme", (url) => {
    expect(refused(url)).toBe("scheme");
  });

  it.each(["http://127.0.0.1:4000/", "http://127.1/", "http://2130706433/", "http://0x7f000001/", "http://0.0.0.0/"])(
    "PM-28 U3 루프백 숫자 변형 %s → loopback",
    (url) => {
      expect(refused(url)).toBe("loopback");
    },
  );

  it.each(["http://[::1]/", "http://[::ffff:127.0.0.1]/"])("PM-28 U4 IPv6 루프백 %s → loopback", (url) => {
    expect(refused(url)).toBe("loopback");
  });

  it.each(["http://localhost/", "http://LOCALHOST./", "http://a.localhost/"])("PM-28 U5 %s → local-name", (url) => {
    expect(refused(url)).toBe("local-name");
  });

  it.each(["http://printer.local/", "http://svc.internal/", "http://intranet/"])("PM-28 U6 %s → local-name", (url) => {
    expect(refused(url)).toBe("local-name");
  });

  it.each([
    "http://10.0.0.1/",
    "http://192.168.0.1/",
    "http://172.16.5.5/",
    "http://169.254.169.254/",
    "http://[fd00::1]/",
    "http://[fe80::1]/",
  ])("PM-28 U7 내부망 %s → private", (url) => {
    expect(refused(url)).toBe("private");
  });

  it.each(["https://user:pass@127.0.0.1/", "https://good.com@127.0.0.1/", "https://user:pw@example.com/"])(
    "PM-28 PM-27 U8 사용자 정보가 든 주소 %s 는 거부 — 호스트 판정이 흐려지지 않는다",
    (url) => {
      expect(checkBrowserUrl(url).ok).toBe(false);
    },
  );

  it("PM-28 U11 공개 주소는 허용 — 호스트는 그대로", () => {
    const verdict = checkBrowserUrl("https://fin.land.naver.com/complexes/1?tab=article");
    expect(verdict).toEqual({ ok: true, url: "https://fin.land.naver.com/complexes/1?tab=article", host: "fin.land.naver.com" });
  });

  it("PM-28 U12 대문자·끝 점·기본 포트는 정규화된 호스트로", () => {
    const verdict = checkBrowserUrl("https://EXAMPLE.com.:443/");
    expect(verdict.ok && verdict.host).toBe("example.com");
  });

  it("주소로 읽을 수 없으면 invalid", () => {
    expect(refused("not a url")).toBe("invalid");
  });
});

describe("checkResolvedAddresses", () => {
  it("PM-28 U9 공개 이름이 루프백·사설로 풀리면 거부", () => {
    expect(checkResolvedAddresses(["127.0.0.1"])).toEqual({ ok: false, reason: "loopback" });
    expect(checkResolvedAddresses(["93.184.216.34", "10.1.2.3"])).toEqual({ ok: false, reason: "private" });
  });

  it("PM-28 U10 풀린 주소가 없으면 unresolved — 열지 않는다", () => {
    expect(checkResolvedAddresses([])).toEqual({ ok: false, reason: "unresolved" });
  });

  it("공개 주소만이면 허용", () => {
    expect(checkResolvedAddresses(["93.184.216.34", "2606:2800:220:1:248:1893:25c8:1946"])).toEqual({ ok: true });
  });
});

describe("isLiteralInnerAddress — 하위 요청은 글자로만 본다 (design D6)", () => {
  it.each(["http://127.0.0.1:3992/rpc", "ws://localhost:3992/", "http://192.168.0.1/admin", "https://[::1]/"])("%s → 막음", (url) => {
    expect(isLiteralInnerAddress(url)).toBe(true);
  });

  it.each(["https://cdn.example.com/a.js", "data:image/png;base64,AA", "https://8.8.8.8/"])("%s → 통과", (url) => {
    expect(isLiteralInnerAddress(url)).toBe(false);
  });
});

describe("PM-28 ranges that carry an inner address — the browser reads the same table as web_fetch", () => {
  it.each(["http://[64:ff9b:1::a00:1]/", "http://[2002:c0a8:101::1]/", "http://[fec0::1]/"])("PM-28 C1 written address %s → private", (url) => {
    expect(checkBrowserUrl(url)).toEqual({ ok: false, reason: "private" });
  });

  it("PM-28 C2 one 6to4 result among public ones refuses the name", () => {
    expect(checkResolvedAddresses(["93.184.216.34", "2002:c0a8:101::1"]).ok).toBe(false);
  });

  it("PM-28 C3 a local-use NAT64 result refuses the name", () => {
    expect(checkResolvedAddresses(["64:ff9b:1::808:808"]).ok).toBe(false);
  });

  it.each(["http://[fec0::1]/x", "https://[2002:808:808::1]/a.js"])("PM-28 C4 page sub-request %s → blocked", (url) => {
    expect(isLiteralInnerAddress(url)).toBe(true);
  });
});

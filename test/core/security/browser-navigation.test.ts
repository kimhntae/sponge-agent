/**
 * 창 이동 판정·열기 주소 검사 — core 로 옮긴 두 판정의 분기 순서와 해석 실패 처리 (T-1539 §5 N1~N9·O1~O4, spec PM-26·PM-28).
 */
import { describe, expect, it, vi } from "vitest";
import { checkOpenAddress, decideWindowAddress } from "../../../src/core/security/browser-navigation.js";
import type { ResolveHost } from "../../../src/contracts/tools/resolve-host.js";

const PUBLIC = ["93.184.216.34"];

function ctx(allowed: (host: string) => boolean, resolve: ResolveHost = async () => PUBLIC) {
  return { isAllowedHost: vi.fn(allowed), resolve: vi.fn<ResolveHost>(resolve) };
}

const failing: ResolveHost = async () => {
  throw new Error("ENOTFOUND");
};

describe("decideWindowAddress", () => {
  it("PM-28 N1 file: 주소는 허용·해석을 보기 전에 막힌다", async () => {
    const c = ctx(() => true);
    expect(await decideWindowAddress("file:///Users/x/.ssh/id_rsa", c)).toEqual({
      action: "fail",
      note: { kind: "inner", url: "file:///Users/x/.ssh/id_rsa", reason: "scheme" },
    });
    expect(c.isAllowedHost).not.toHaveBeenCalled();
    expect(c.resolve).not.toHaveBeenCalled();
  });

  it("PM-28 N2 안쪽 IP 문자는 해석 없이 막힌다", async () => {
    const c = ctx(() => true);
    expect(await decideWindowAddress("http://127.0.0.1:7777/", c)).toMatchObject({ action: "fail", note: { kind: "inner", reason: "loopback" } });
    expect(c.resolve).not.toHaveBeenCalled();
  });

  it("PM-26 N3 승인 없는 사이트는 해석 전에 other-site 로 막힌다", async () => {
    const c = ctx((h) => h === "a.com");
    expect(await decideWindowAddress("https://b.com/", c)).toEqual({ action: "fail", note: { kind: "other-site", host: "b.com" } });
    expect(c.resolve).not.toHaveBeenCalled();
  });

  it("PM-28 N4 허용 호스트라도 이름이 안쪽으로 풀리면 막힌다", async () => {
    const c = ctx(() => true, async () => ["10.0.0.5"]);
    expect(await decideWindowAddress("https://a.com/", c)).toEqual({
      action: "fail",
      note: { kind: "inner", url: "https://a.com/", reason: "private" },
    });
  });

  it("PM-26 N5 허용 호스트·공개 주소는 계속된다", async () => {
    const c = ctx((h) => h === "a.com");
    expect(await decideWindowAddress("https://a.com/next", c)).toEqual({ action: "continue" });
    expect(c.resolve).toHaveBeenCalledTimes(1);
    expect(c.resolve).toHaveBeenCalledWith("a.com");
  });

  it("N6 해석이 실패하면 unresolved 로 막히고 예외가 새지 않는다", async () => {
    const c = ctx(() => true, failing);
    await expect(decideWindowAddress("https://a.com/", c)).resolves.toEqual({
      action: "fail",
      note: { kind: "inner", url: "https://a.com/", reason: "unresolved" },
    });
  });

  it("PM-28 N7 javascript: 주소는 허용·해석을 보지 않고 막힌다", async () => {
    const c = ctx(() => true);
    expect(await decideWindowAddress("javascript:alert(1)", c)).toMatchObject({ action: "fail", note: { kind: "inner", reason: "scheme" } });
    expect(c.isAllowedHost).not.toHaveBeenCalled();
    expect(c.resolve).not.toHaveBeenCalled();
  });

  it("PM-28 N8 해석 결과에 안쪽 주소가 하나라도 섞이면 막힌다", async () => {
    const c = ctx(() => true, async () => ["93.184.216.34", "192.168.0.1"]);
    expect(await decideWindowAddress("https://a.com/", c)).toMatchObject({ action: "fail", note: { kind: "inner", reason: "private" } });
  });

  it("N9 허용 판정에는 정규화된 호스트가 넘어간다", async () => {
    const c = ctx(() => true);
    await decideWindowAddress("https://A.COM./path", c);
    expect(c.isAllowedHost).toHaveBeenCalledWith("a.com");
  });
});

describe("checkOpenAddress", () => {
  it("PM-28 O1 웹 주소가 아니거나 안쪽 문자 주소면 해석 없이 거절한다", async () => {
    const cases: Array<[string, string]> = [
      ["file:///etc/passwd", "scheme"],
      ["javascript:alert(1)", "scheme"],
      ["http://localhost/", "local-name"],
      ["http://192.168.1.1/", "private"],
    ];
    for (const [url, reason] of cases) {
      const resolve = vi.fn<ResolveHost>(async () => PUBLIC);
      expect(await checkOpenAddress(url, resolve)).toEqual({ ok: false, reason });
      expect(resolve).not.toHaveBeenCalled();
    }
  });

  it("PM-28 O2 공개 이름이 안쪽으로 풀리면 거절한다", async () => {
    expect(await checkOpenAddress("https://evil.test/", async () => ["127.0.0.1"])).toEqual({ ok: false, reason: "loopback" });
  });

  it("O3 공개 주소는 통과하고 정규화된 주소·호스트를 돌려준다", async () => {
    expect(await checkOpenAddress("https://a.com", async () => PUBLIC)).toEqual({ ok: true, url: "https://a.com/", host: "a.com" });
  });

  it("O4 해석이 실패하면 unresolved 로 거절하고 예외가 새지 않는다", async () => {
    await expect(checkOpenAddress("https://a.com/", failing)).resolves.toEqual({ ok: false, reason: "unresolved" });
  });
});

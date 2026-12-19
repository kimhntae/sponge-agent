/** 프레임의 문서를 누구의 페이지로 볼 것인가 (T-1983 design §5 A, spec PM-26·PM-28). */
import { describe, expect, it } from "vitest";
import { approvableHost, frameAddress, groupUnreadFrames } from "../../../src/core/security/browser-frames.js";

const AROUND = "https://a.example/page";
const at = (url: string, origin = "https://a.example", around: string | undefined = AROUND) => frameAddress({ url, origin }, around);

describe("frameAddress", () => {
  it("PM-26 A-01 http(s) 문서는 자기 주소로 본다", () => {
    expect(at("https://b.example/x", "https://b.example")).toBe("https://b.example/x");
  });
  it("PM-26 A-02 srcdoc·about:blank 은 물려받은 출처가 부모와 같으면 부모 주소로 본다", () => {
    for (const url of ["about:srcdoc", "about:blank", "about:blank#x"]) expect(at(url), url).toBe(AROUND);
  });
  it("PM-26 A-03 출처가 다르거나 없으면(sandbox) 주소가 없다", () => {
    for (const url of ["about:srcdoc", "about:blank"]) for (const origin of ["null", "https://evil.example", ""]) expect(at(url, origin), origin).toBeUndefined();
  });
  it("PM-26 A-04 그 밖의 주소는 던지지 않고 주소 없음이다", () => {
    for (const url of ["data:text/html,x", "blob:https://a.example/1", "file:///etc/passwd", "javascript:1", "", "http://", "about:config"]) expect(at(url), url).toBeUndefined();
  });
  it("PM-26 A-05 부모가 주소 없음이면 about:blank 도 주소 없음이다", () => {
    expect(frameAddress({ url: "about:blank", origin: "null" }, undefined)).toBeUndefined();
  });
  it("PM-28 A-06 컴퓨터 안쪽 주소에는 승인할 호스트가 없다", () => {
    for (const url of ["http://127.0.0.1/", "http://192.168.0.1/x", "http://localhost/", "http://[::1]/"]) expect(approvableHost(url), url).toBeUndefined();
    expect(approvableHost("https://B.example./x")).toBe("b.example");
  });
});

describe("groupUnreadFrames", () => {
  const hosts = (n: number) => Array.from({ length: n }, (_, i) => `h${String(i)}.example`);
  it("PM-26 A-07 다섯 호스트까지 이름을 싣고 같은 호스트는 묶는다", () => {
    expect(groupUnreadFrames(hosts(5))).toMatchObject({ more: 0, named: hosts(5).map((host) => ({ host, count: 1 })) });
    const six = groupUnreadFrames(hosts(6));
    expect([six.named.length, six.more]).toEqual([5, 1]);
    expect(groupUnreadFrames(["ad.example", "ad.example", "ad.example"])).toEqual({ named: [{ host: "ad.example", count: 3 }], more: 0 });
  });
  it("PM-26 A-08 호스트를 모르는 프레임은 수에만 든다", () => {
    expect(groupUnreadFrames(["", "a.example", ""])).toEqual({ named: [{ host: "a.example", count: 1 }], more: 2 });
  });
});

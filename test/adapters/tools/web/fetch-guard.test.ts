/**
 * SSRF 가드 — 실제 undici Agent 와 로컬 HTTP 서버로 "검사한 주소로만 접속하는가"를 본다.
 *
 * DNS 는 주입한 `resolve` 로 바꾼다(전역 fetch·실제 DNS 를 쓰지 않는다). 접속 여부는 로컬 서버가 받은
 * 요청 수로 센다: 서버는 127.0.0.1 에 있으므로, 서버에 요청이 닿았다면 가드가 막아야 할 주소로 붙은 것이다.
 * 연결이 실패해야 하는 곳은 TEST-NET-1(192.0.2.0/24) — 차단 목록 밖이고 라우팅되지 않는다.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createGuardedFetch, SsrfBlockedError, type GuardedFetch } from "../../../../src/adapters/tools/web/fetch-guard.js";
import type { ResolveHost } from "../../../../src/contracts/tools/resolve-host.js";
import { makeLogger } from "../../../helpers/logger.js";

let server: Server;
let port = 0;
let hits = 0;

beforeAll(async () => {
  server = createServer((_req, res) => {
    hits += 1;
    res.end("reached");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  port = (address satisfies AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const guards: GuardedFetch[] = [];
afterEach(async () => {
  hits = 0;
  await Promise.all(guards.splice(0).map((guard) => guard.close()));
});

function guardWith(resolve: ResolveHost): GuardedFetch {
  const guard = createGuardedFetch({ resolve });
  guards.push(guard);
  return guard;
}

const request = (url: string, extra: { timeoutMs?: number } = {}) => ({ url, maxRedirects: 3, timeoutMs: extra.timeoutMs ?? 2_000 });

describe("SSRF 가드 — 검사한 주소와 접속하는 주소가 같다 (D1)", () => {
  it("G1 시스템 DNS 가 아니라 검사한 주소로 접속한다 — localhost 이름이어도 서버 요청 0회", async () => {
    const resolve = vi.fn<ResolveHost>(async () => ["192.0.2.1"]);
    const guard = guardWith(resolve);
    await expect(guard.fetch(request(`http://localhost:${String(port)}/`, { timeoutMs: 400 }))).rejects.toThrow();
    expect(resolve).toHaveBeenCalledWith("localhost");
    expect(hits).toBe(0);
  });

  it("G2 rebinding — 첫 조회는 공인, 이후 사설을 내는 DNS 여도 연결당 조회 1회, 사설로 붙지 않는다", async () => {
    let calls = 0;
    const resolve = vi.fn<ResolveHost>(async () => (++calls === 1 ? ["192.0.2.1"] : ["127.0.0.1"]));
    const guard = guardWith(resolve);
    await expect(guard.fetch(request(`http://rebind.test:${String(port)}/`, { timeoutMs: 400 }))).rejects.toThrow();
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(hits).toBe(0);
  });

  it("G3 공인+사설 혼합 응답은 차단 — 연결 시도 없음", async () => {
    const guard = guardWith(async () => ["93.184.216.34", "10.0.0.1"]);
    await expect(guard.fetch(request(`http://mixed.test:${String(port)}/`))).rejects.toThrow(SsrfBlockedError);
    expect(hits).toBe(0);
  });

  it("PM-28 C6 a public name that also resolves to a 6to4 address is refused — no request", async () => {
    const guard = guardWith(async () => ["93.184.216.34", "2002:c0a8:101::1"]);
    await expect(guard.fetch(request(`http://mixed.test:${String(port)}/`))).rejects.toThrow(SsrfBlockedError);
    expect(hits).toBe(0);
  });

  it("G4 전부 사설(127.0.0.1)이면 차단 — 서버 요청 0회", async () => {
    const guard = guardWith(async () => ["127.0.0.1"]);
    const error = await guard.fetch(request(`http://localhost:${String(port)}/`)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SsrfBlockedError);
    expect(String(error)).toContain("SSRF blocked: localhost resolved to private address 127.0.0.1");
    expect(hits).toBe(0);
  });

  it.each([
    () => `http://127.0.0.1:${String(port)}/`,
    () => `http://[::1]:${String(port)}/`,
    () => `http://[::ffff:7f00:1]:${String(port)}/`,
    () => `http://[::ffff:127.0.0.1]:${String(port)}/`,
    () => "http://169.254.169.254/latest/meta-data/",
    () => "http://10.0.0.1/",
    () => `http://[fec0::1]:${String(port)}/`, // PM-28
    () => `http://[2002:c0a8:101::1]:${String(port)}/`,
    () => `http://[64:ff9b:1::a00:1]:${String(port)}/`,
  ])("G5 IP 리터럴은 요청 전에 차단 — resolve 0회, 서버 요청 0회 (%#)", async (url) => {
    const resolve = vi.fn<ResolveHost>(async () => ["93.184.216.34"]);
    const guard = guardWith(resolve);
    await expect(guard.fetch(request(url()))).rejects.toThrow(SsrfBlockedError);
    expect(resolve).not.toHaveBeenCalled();
    expect(hits).toBe(0);
  });

  it.each(["file:///etc/passwd", "ftp://example.com/x", "javascript:alert(1)", "not a url", "http//missing-colon"])(
    "G9 http(s) 가 아닌 URL·파싱 불가 URL 은 요청 전에 거부 — %s",
    async (url) => {
      const resolve = vi.fn<ResolveHost>(async () => ["93.184.216.34"]);
      const guard = guardWith(resolve);
      await expect(guard.fetch(request(url))).rejects.toThrow("Only http:// and https:// URLs can be fetched");
      expect(resolve).not.toHaveBeenCalled();
      expect(hits).toBe(0);
    },
  );

  it("G12 차단하면 web_fetch.ssrf.blocked 이벤트 1건(호스트·주소)", async () => {
    const logger = makeLogger();
    const guard = guardWith(async () => ["10.1.2.3"]);
    await expect(guard.fetch({ ...request(`http://internal.test:${String(port)}/`), logger })).rejects.toThrow(SsrfBlockedError);
    const blocked = logger.warn.mock.calls.filter(([event]) => event === "web_fetch.ssrf.blocked");
    expect(blocked).toEqual([["web_fetch.ssrf.blocked", { host: "internal.test", address: "10.1.2.3" }]]);
  });

  it("G12 IP 리터럴 차단도 같은 이벤트를 남긴다", async () => {
    const logger = makeLogger();
    const guard = guardWith(async () => []);
    await expect(guard.fetch({ ...request("http://169.254.169.254/"), logger })).rejects.toThrow(SsrfBlockedError);
    expect(logger.warn).toHaveBeenCalledWith("web_fetch.ssrf.blocked", { host: "169.254.169.254", address: "169.254.169.254" });
  });

  it("DNS 조회 실패는 'DNS lookup failed' 오류 — 요청 없음", async () => {
    const guard = guardWith(async () => {
      throw new Error("ENOTFOUND");
    });
    await expect(guard.fetch(request(`http://nxdomain.invalid:${String(port)}/`))).rejects.toThrow("DNS lookup failed for hostname: nxdomain.invalid");
    expect(hits).toBe(0);
  });

  it("주소가 하나도 없는 응답도 'DNS lookup failed'", async () => {
    const guard = guardWith(async () => []);
    await expect(guard.fetch(request(`http://empty.test:${String(port)}/`))).rejects.toThrow("DNS lookup failed for hostname: empty.test");
  });
});

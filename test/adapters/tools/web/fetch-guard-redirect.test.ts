/**
 * SSRF 가드의 리다이렉트·취소·타임아웃 — undici 의 fetch 만 갈아 끼워(Agent 는 진짜) 홉 단위로 본다.
 * 어떤 dispatcher 로 요청했는지, 몇 홉을 요청했는지, 어떤 시그널을 넘겼는지를 기록한다.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("undici", async (importOriginal) => {
  const original = await importOriginal<typeof import("undici")>();
  return { ...original, fetch: vi.fn() };
});

import { fetch as undiciFetch } from "undici";
import { createGuardedFetch, SsrfBlockedError } from "../../../../src/adapters/tools/web/fetch-guard.js";
import { ConnectFailedError } from "../../../../src/adapters/tools/web/connect-failure.js";
import { makeLogger } from "../../../helpers/logger.js";

const mockedFetch = vi.mocked(undiciFetch);

// 가드가 내는 문구. T-216 에서 새로 썼다 — 바뀌면 이 묶음만 고친다.
const MISSING_LOCATION = (status: number) => `Redirect ${String(status)} came without a Location header`;
const LIMIT = (max: number) => `Redirect limit of ${String(max)} exceeded`;
const UNPARSEABLE = (status: number) => `Redirect ${String(status)} points to an unparseable location`;
const CYCLE = (url: string) => `Redirect cycle: ${url} was already visited`;
const SCHEME = "Only http:// and https:// URLs can be fetched";
type Init = { dispatcher?: unknown; signal?: AbortSignal; redirect?: string; headers?: Record<string, string> };

function initOf(call: number): Init {
  const init: unknown = mockedFetch.mock.calls[call]?.[1];
  return typeof init === "object" && init !== null ? init : {};
}

function redirect(location: string | null, status = 302): Awaited<ReturnType<typeof undiciFetch>> {
  const headers: Record<string, string> = location === null ? {} : { location };
  // 가드는 status·headers·body 만 읽는다 — 전역 Response 로 충분하다(경계 단언).
  return new Response(null, { status, headers }) as unknown as Awaited<ReturnType<typeof undiciFetch>>;
}

function ok(body = "final"): Awaited<ReturnType<typeof undiciFetch>> {
  return new Response(body, { status: 200 }) as unknown as Awaited<ReturnType<typeof undiciFetch>>;
}

const guard = createGuardedFetch({ resolve: async () => ["93.184.216.34"] });

afterEach(() => {
  mockedFetch.mockReset();
  vi.useRealTimers();
});

describe("리다이렉트 (D3)", () => {
  it("성공적인 fetch → response 반환, 리다이렉트를 손으로 따라간다(redirect: manual)", async () => {
    mockedFetch.mockResolvedValueOnce(ok("ok"));
    const result = await guard.fetch({ url: "https://example.com", maxRedirects: 3, timeoutMs: 5_000 });
    expect(result.response.status).toBe(200);
    expect(result.finalUrl).toBe("https://example.com");
    expect(initOf(0).redirect).toBe("manual");
  });

  it("maxRedirects까지 리다이렉트 따라가기", async () => {
    mockedFetch.mockResolvedValueOnce(redirect("https://example.com/final")).mockResolvedValueOnce(ok());
    const result = await guard.fetch({ url: "https://example.com/start", maxRedirects: 3, timeoutMs: 5_000 });
    expect(result.finalUrl).toBe("https://example.com/final");
  });

  it("G6 사설 IP 리터럴로의 리다이렉트는 차단 — 2홉 요청 없음", async () => {
    mockedFetch.mockResolvedValueOnce(redirect("http://10.0.0.1/"));
    await expect(guard.fetch({ url: "https://example.com/start", maxRedirects: 3, timeoutMs: 5_000 })).rejects.toThrow(SsrfBlockedError);
    expect(mockedFetch).toHaveBeenCalledTimes(1);
  });

  it("G6 메타데이터 주소(169.254.169.254)·IPv6 루프백으로의 리다이렉트도 차단", async () => {
    for (const target of ["http://169.254.169.254/latest", "http://[::1]/"]) {
      mockedFetch.mockReset();
      mockedFetch.mockResolvedValueOnce(redirect(target));
      await expect(guard.fetch({ url: "https://example.com/start", maxRedirects: 3, timeoutMs: 5_000 })).rejects.toThrow(SsrfBlockedError);
      expect(mockedFetch).toHaveBeenCalledTimes(1);
    }
  });

  it("G7 이름으로의 리다이렉트는 1홉과 같은 dispatcher(검사 lookup 이 걸린 Agent)로 요청한다", async () => {
    mockedFetch.mockResolvedValueOnce(redirect("https://other.example.org/next")).mockResolvedValueOnce(ok());
    await guard.fetch({ url: "https://example.com/start", maxRedirects: 3, timeoutMs: 5_000 });
    expect(mockedFetch).toHaveBeenCalledTimes(2);
    expect(initOf(0).dispatcher).toBeDefined();
    expect(initOf(1).dispatcher).toBe(initOf(0).dispatcher);
  });

  it("G8 Location 없는 리다이렉트 → 상태 코드가 든 문구", async () => {
    mockedFetch.mockResolvedValueOnce(redirect(null, 301));
    await expect(guard.fetch({ url: "https://example.com/start", maxRedirects: 3, timeoutMs: 5_000 })).rejects.toThrow(
      MISSING_LOCATION(301),
    );
  });

  it("G8 maxRedirects 초과 → 한도 문구 + web_fetch.redirect.limit", async () => {
    const logger = makeLogger();
    mockedFetch.mockResolvedValue(redirect("https://example.com/next"));
    await expect(guard.fetch({ url: "https://example.com/start", maxRedirects: 0, timeoutMs: 5_000, logger })).rejects.toThrow(
      LIMIT(0),
    );
    expect(logger.warn).toHaveBeenCalledWith("web_fetch.redirect.limit", expect.objectContaining({ redirectCount: 1 }));
  });

  it("G8 리다이렉트 루프 → 반복 문구 + web_fetch.redirect.loop", async () => {
    const logger = makeLogger();
    mockedFetch
      .mockResolvedValueOnce(redirect("https://example.com/a"))
      .mockResolvedValueOnce(redirect("https://example.com/b"))
      .mockResolvedValueOnce(redirect("https://example.com/a"));
    await expect(guard.fetch({ url: "https://example.com/start", maxRedirects: 5, timeoutMs: 5_000, logger })).rejects.toThrow(
      CYCLE("https://example.com/a"),
    );
    expect(logger.warn).toHaveBeenCalledWith("web_fetch.redirect.loop", { url: "https://example.com/a" });
  });

  it("G8 상대 Location 은 현재 URL 기준으로 풀린다", async () => {
    mockedFetch.mockResolvedValueOnce(redirect("../other?q=1")).mockResolvedValueOnce(ok());
    const result = await guard.fetch({ url: "https://example.com/dir/sub/page", maxRedirects: 3, timeoutMs: 5_000 });
    expect(result.finalUrl).toBe("https://example.com/dir/other?q=1");
    expect(mockedFetch.mock.calls[1]?.[0]).toBe("https://example.com/dir/other?q=1");
  });

  it("http(s) 가 아닌 리다이렉트 대상은 거부", async () => {
    mockedFetch.mockResolvedValueOnce(redirect("file:///etc/passwd"));
    await expect(guard.fetch({ url: "https://example.com/start", maxRedirects: 3, timeoutMs: 5_000 })).rejects.toThrow(
      SCHEME,
    );
  });

  it("요청 헤더를 매 홉 그대로 넘긴다", async () => {
    mockedFetch.mockResolvedValueOnce(redirect("https://example.com/next")).mockResolvedValueOnce(ok());
    await guard.fetch({ url: "https://example.com/start", maxRedirects: 3, timeoutMs: 5_000, headers: { "User-Agent": "ua/1" } });
    expect(initOf(0).headers).toEqual({ "User-Agent": "ua/1" });
    expect(initOf(1).headers).toEqual({ "User-Agent": "ua/1" });
  });
});

/**
 * 판정 순서와 경계 — T-216 이 루프를 다시 쓰기 전에 기존 코드로 먼저 고정했다.
 * 순서: Location 없음 → 한도 → Location 파싱 → 반복 → http(s). 시작 URL 은 방문 목록에 들지 않는다.
 */
describe("리다이렉트 판정 순서·경계 (T-216)", () => {
  const start = "https://example.com/start";

  it("R2 Location 없음이 한도 초과보다 먼저 판정된다", async () => {
    mockedFetch.mockResolvedValueOnce(redirect(null, 302));
    await expect(guard.fetch({ url: start, maxRedirects: 0, timeoutMs: 5_000 })).rejects.toThrow(MISSING_LOCATION(302));
  });

  it("R4 한도가 Location 파싱보다 먼저 판정된다 — redirectCount 1", async () => {
    const logger = makeLogger();
    mockedFetch.mockResolvedValueOnce(redirect("http://[", 302));
    await expect(guard.fetch({ url: start, maxRedirects: 0, timeoutMs: 5_000, logger })).rejects.toThrow(LIMIT(0));
    expect(logger.warn).toHaveBeenCalledWith("web_fetch.redirect.limit", expect.objectContaining({ redirectCount: 1 }));
  });

  it("R5 파싱할 수 없는 Location 은 스킴 문구가 아니라 자기 문구로 끝난다", async () => {
    mockedFetch.mockResolvedValueOnce(redirect("http://[", 302));
    await expect(guard.fetch({ url: start, maxRedirects: 2, timeoutMs: 5_000 })).rejects.toThrow(UNPARSEABLE(302));
  });

  it("R6 정확히 maxRedirects 번 따라간 뒤 200 이면 성공 — finalUrl 은 마지막 대상", async () => {
    mockedFetch
      .mockResolvedValueOnce(redirect("https://example.com/1"))
      .mockResolvedValueOnce(redirect("https://example.com/2"))
      .mockResolvedValueOnce(redirect("/3"))
      .mockResolvedValueOnce(ok());
    const result = await guard.fetch({ url: start, maxRedirects: 3, timeoutMs: 5_000 });
    expect(result.finalUrl).toBe("https://example.com/3");
    expect(mockedFetch).toHaveBeenCalledTimes(4);
  });

  it("R7 maxRedirects+1 번째 리다이렉트에서 멈추고 그 대상으로 요청하지 않는다", async () => {
    const logger = makeLogger();
    mockedFetch
      .mockResolvedValueOnce(redirect("https://example.com/1"))
      .mockResolvedValueOnce(redirect("https://example.com/2"))
      .mockResolvedValueOnce(redirect("https://example.com/3"));
    await expect(guard.fetch({ url: start, maxRedirects: 2, timeoutMs: 5_000, logger })).rejects.toThrow(LIMIT(2));
    expect(mockedFetch).toHaveBeenCalledTimes(3);
    expect(logger.warn).toHaveBeenCalledWith("web_fetch.redirect.limit", { url: "https://example.com/2", redirectCount: 3 });
  });

  it("R8 자기 자신으로 돌아가는 대상은 두 번째에 반복으로 끊긴다", async () => {
    const logger = makeLogger();
    mockedFetch.mockResolvedValueOnce(redirect("https://example.com/b")).mockResolvedValueOnce(redirect("https://example.com/b"));
    await expect(guard.fetch({ url: start, maxRedirects: 5, timeoutMs: 5_000, logger })).rejects.toThrow(CYCLE("https://example.com/b"));
    expect(mockedFetch).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledWith("web_fetch.redirect.loop", { url: "https://example.com/b" });
  });

  it("R9 시작 URL 은 방문 목록에 없다 — 시작으로 돌아오면 한 번 더 요청한 뒤 끊긴다", async () => {
    mockedFetch.mockResolvedValueOnce(redirect(start)).mockResolvedValueOnce(redirect(start));
    await expect(guard.fetch({ url: start, maxRedirects: 5, timeoutMs: 5_000 })).rejects.toThrow(CYCLE(start));
    expect(mockedFetch).toHaveBeenCalledTimes(2);
  });

  it("R10 리다이렉트가 없으면 finalUrl 은 호출자가 준 문자열 그대로다(정규화하지 않는다)", async () => {
    mockedFetch.mockResolvedValueOnce(ok());
    const result = await guard.fetch({ url: "HTTPS://Example.com", maxRedirects: 3, timeoutMs: 5_000 });
    expect(result.finalUrl).toBe("HTTPS://Example.com");
  });
});

/** 시그널이 abort 될 때까지 기다렸다가 그 이유로 거절하는 가짜 요청. `afterMs` 가 있으면 그 뒤 응답한다. */
function pendingUntilAbort(response: () => Awaited<ReturnType<typeof undiciFetch>>, afterMs?: number) {
  return (_url: unknown, init: unknown) =>
    new Promise<Awaited<ReturnType<typeof undiciFetch>>>((resolve, reject) => {
      const signal = typeof init === "object" && init !== null && "signal" in init && init.signal instanceof AbortSignal ? init.signal : undefined;
      const timer = afterMs === undefined ? undefined : setTimeout(() => resolve(response()), afterMs);
      signal?.addEventListener("abort", () => {
        if (timer !== undefined) clearTimeout(timer);
        reject(signal.reason);
      });
    });
}

describe("취소·타임아웃", () => {
  it("G10 호출자가 abort 하면 타임아웃을 기다리지 않고 바로 끝난다", async () => {
    mockedFetch.mockImplementation(pendingUntilAbort(ok));
    const controller = new AbortController();
    const started = Date.now();
    const pending = guard.fetch({ url: "https://example.com/slow", maxRedirects: 3, timeoutMs: 60_000, signal: controller.signal });
    setTimeout(() => controller.abort(new Error("caller aborted")), 20);
    await expect(pending).rejects.toThrow("caller aborted");
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("G11 타임아웃은 전체 홉에 하나 — 홉마다 40% 걸리면 3홉째에서 끝난다", async () => {
    vi.useFakeTimers();
    mockedFetch.mockImplementation(pendingUntilAbort(() => redirect("https://example.com/next-" + String(Math.random())), 400));
    const pending = guard.fetch({ url: "https://example.com/start", maxRedirects: 10, timeoutMs: 1_000 });
    const outcome = pending.then(
      () => "resolved",
      (error: unknown) => (error instanceof DOMException ? error.name : String(error)),
    );
    await vi.advanceTimersByTimeAsync(1_200);
    expect(await outcome).toBe("TimeoutError");
    expect(mockedFetch).toHaveBeenCalledTimes(3);
  });
});

describe("T-2009 연결 실패의 종류", () => {
  const SECRETS = ["10.1.2.3", "63725", "secret-san.example"];
  const failed = (code: string, message = "connect 10.1.2.3:63725 — altnames: DNS:secret-san.example") =>
    new TypeError("fetch failed", { cause: Object.assign(new Error(message), { code }) });
  const eventsOf = (logger: ReturnType<typeof makeLogger>) =>
    [logger.debug, logger.info, logger.warn, logger.error].flatMap((level) => level.mock.calls.map((call) => ({ event: String(call[0]), data: call[1] as unknown })));
  const caught = async (run: Promise<unknown>): Promise<unknown> => run.then(() => "resolved", (error: unknown) => error);

  it.each([
    ["사설로 풀리는 이름", "http://inner.example/", "10.0.0.1"],
    ["사설 IP 리터럴", "http://10.0.0.1/", "10.0.0.1"],
  ])("G1 %s 은 그대로 SSRF 차단이고 새 종류가 되지 않는다", async (_name, url, address) => {
    // 이름은 소켓의 lookup 이 막는다 — undici 가 그 오류를 cause 로 싸서 던지는 모양을 흉내 낸다.
    mockedFetch.mockRejectedValue(new TypeError("fetch failed", { cause: new SsrfBlockedError("inner.example", address) }));
    const logger = makeLogger();
    const error = await caught(guard.fetch({ url, maxRedirects: 3, timeoutMs: 5_000, logger }));
    expect(error).toBeInstanceOf(SsrfBlockedError);
    expect(String(error)).toContain(`resolved to private address ${address}`);
    expect(eventsOf(logger).map((entry) => entry.event)).toEqual(["web_fetch.ssrf.blocked"]);
  });

  it("G1 사설로 가는 리다이렉트는 요청 전에 막힌다 — 연결 거부로 보이지 않는다", async () => {
    mockedFetch.mockResolvedValueOnce(redirect("http://10.0.0.1/admin")).mockRejectedValue(failed("ECONNREFUSED"));
    const logger = makeLogger();
    const error = await caught(guard.fetch({ url: "https://example.com/", maxRedirects: 3, timeoutMs: 5_000, logger }));
    expect(error).toBeInstanceOf(SsrfBlockedError);
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    expect(eventsOf(logger).map((entry) => entry.event)).toEqual(["web_fetch.ssrf.blocked"]);
  });

  it("G2 취소·시간 초과는 던진 이유 그대로이고 새 로그가 없다", async () => {
    mockedFetch.mockImplementation(pendingUntilAbort(ok));
    const logger = makeLogger();
    const controller = new AbortController();
    const aborted = caught(guard.fetch({ url: "https://example.com/", maxRedirects: 0, timeoutMs: 60_000, signal: controller.signal, logger }));
    controller.abort(new Error("caller aborted"));
    expect(String(await aborted)).toContain("caller aborted");
    const timedOut = await caught(guard.fetch({ url: "https://example.com/", maxRedirects: 0, timeoutMs: 20, logger }));
    expect(timedOut).toMatchObject({ name: "TimeoutError", message: "Web fetch timed out after 20ms" });
    expect(eventsOf(logger)).toEqual([]);
  });

  it("G3 모르는 코드는 던진 객체 그대로이고 새 로그가 없다", async () => {
    const original = failed("SOMETHING_NEW");
    mockedFetch.mockRejectedValueOnce(original);
    const logger = makeLogger();
    expect(await caught(guard.fetch({ url: "https://example.com/", maxRedirects: 0, timeoutMs: 5_000, logger }))).toBe(original);
    expect(eventsOf(logger)).toEqual([]);
  });

  it("G4 리다이렉트 뒤에 실패하면 실패한 홉의 호스트를 말한다", async () => {
    mockedFetch.mockResolvedValueOnce(redirect("https://b.example/next")).mockRejectedValueOnce(failed("ECONNREFUSED"));
    const error = await caught(guard.fetch({ url: "https://a.example/", maxRedirects: 3, timeoutMs: 5_000 }));
    expect(error).toMatchObject({ name: "ConnectFailedError", kind: "refused", hostname: "b.example" });
  });

  it("G5 한 번만 보낸다 — 다시 시도하거나 http 로 낮추지 않는다", async () => {
    mockedFetch.mockRejectedValue(failed("ERR_TLS_CERT_ALTNAME_INVALID"));
    await caught(guard.fetch({ url: "https://a.example/", maxRedirects: 3, timeoutMs: 5_000 }));
    expect(mockedFetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["CERT_HAS_EXPIRED", "certificate"],
    ["ECONNREFUSED", "refused"],
    ["UND_ERR_CONNECT_TIMEOUT", "timeout"],
    ["EHOSTUNREACH", "unreachable"],
    ["ECONNRESET", "closed"],
    ["EPROTO", "tls"],
  ])("L1 L2 %s — 오류와 로그 어디에도 cause 의 글이 없다", async (code, kind) => {
    mockedFetch.mockRejectedValueOnce(failed(code));
    const logger = makeLogger();
    const error = await caught(guard.fetch({ url: "https://shop.example:63725/", maxRedirects: 0, timeoutMs: 5_000, logger }));
    if (!(error instanceof ConnectFailedError)) throw new Error(`expected ConnectFailedError, got ${String(error)}`);
    expect(error.cause).toBeUndefined();
    const shown = [error.message, error.stack ?? "", JSON.stringify({ ...error })].join("\n");
    for (const secret of SECRETS) expect(shown).not.toContain(secret);
    expect(eventsOf(logger)).toEqual([{ event: "web_fetch.connect.failed", data: { host: "shop.example", kind, code } }]);
  });
});

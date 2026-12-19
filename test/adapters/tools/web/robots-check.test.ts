/**
 * robots.txt 받기 (T-1472 design §3 D5 · §5 W1~W7) — 공용 가드, 헤더 하나, 상태별 판정, 확인 못 함은 허용이 아니다.
 */
import { describe, expect, it } from "vitest";
import { createRobotsCheck, MAX_ROBOTS_BYTES } from "../../../../src/adapters/tools/web/robots-check.js";
import { createGuardedFetch, type GuardedFetch, type GuardedFetchRequest } from "../../../../src/adapters/tools/web/fetch-guard.js";
import { ConnectFailedError } from "../../../../src/adapters/tools/web/connect-failure.js";
import { DEFAULT_USER_AGENT, webFetchUserAgent } from "../../../../src/adapters/tools/web/fetch-tool.js";

function bodyOf(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

function fakeFetch(answer: (request: GuardedFetchRequest) => Promise<{ status: number; body?: ReadableStream<Uint8Array> | null }>) {
  const requests: GuardedFetchRequest[] = [];
  const guardedFetch: GuardedFetch = {
    fetch: async (request) => {
      requests.push(request);
      const { status, body } = await answer(request);
      return {
        finalUrl: request.url,
        response: { status, ok: status >= 200 && status < 300, statusText: "", headers: { get: () => null }, body: body ?? null },
      };
    },
    close: async () => undefined,
  };
  return { guardedFetch, requests };
}

const UA = webFetchUserAgent({});

describe("createRobotsCheck", () => {
  it("W1 200 + 막는 본문 → 그 사이트의 /robots.txt 를 받아 '막힘'", async () => {
    const { guardedFetch, requests } = fakeFetch(async () => ({ status: 200, body: bodyOf("User-agent: *\nDisallow: /private\n") }));
    const check = createRobotsCheck({ guardedFetch, userAgent: UA });
    expect(await check("https://h.example/private/x?y=1")).toBe("disallowed");
    expect(await check("https://h.example/public")).toBe("allowed");
    expect(requests[0]!.url).toBe("https://h.example/robots.txt");
  });

  it.each([404, 403, 429])("W2 %i → 모두 허용", async (status) => {
    const { guardedFetch } = fakeFetch(async () => ({ status }));
    expect(await createRobotsCheck({ guardedFetch, userAgent: UA })("https://h.example/x")).toBe("allowed");
  });

  it.each([500, 503])("W3 %i → 확인 못 함", async (status) => {
    const { guardedFetch } = fakeFetch(async () => ({ status }));
    expect(await createRobotsCheck({ guardedFetch, userAgent: UA })("https://h.example/x")).toBe("unchecked");
  });

  it("W4 연결 실패·시간 초과 → 확인 못 함, 시간 제한을 건다", async () => {
    const { guardedFetch, requests } = fakeFetch(async () => {
      throw new Error("The operation was aborted due to timeout");
    });
    expect(await createRobotsCheck({ guardedFetch, userAgent: UA })("https://h.example/x")).toBe("unchecked");
    expect(requests[0]!.timeoutMs).toBeGreaterThan(0);
    expect(requests[0]!.timeoutMs).toBeLessThanOrEqual(10_000);
  });

  it.each(["http://127.0.0.1/a", "http://169.254.169.254/latest", "http://inner.example/a"])(
    "W5 안쪽 주소 %s → 진짜 가드가 막아 요청 없이 확인 못 함",
    async (url) => {
      let lookups = 0;
      const guardedFetch = createGuardedFetch({
        resolve: async () => {
          lookups += 1;
          return ["10.0.0.5"];
        },
      });
      expect(await createRobotsCheck({ guardedFetch, userAgent: UA, timeoutMs: 2_000 })(url)).toBe("unchecked");
      await guardedFetch.close();
      // A literal inner address never reaches the resolver; a name resolving inside is refused after it.
      expect(lookups).toBeLessThanOrEqual(1);
    },
  );

  it("W6 헤더는 web_fetch 와 같은 User-Agent 하나뿐 — 쿠키·리퍼러 없음", async () => {
    const { guardedFetch, requests } = fakeFetch(async () => ({ status: 404 }));
    await createRobotsCheck({ guardedFetch, userAgent: UA })("https://h.example/x");
    expect(requests[0]!.headers).toEqual({ "User-Agent": UA });
    expect(UA).toBe(DEFAULT_USER_AGENT);
  });

  it("W6 사용자가 web_fetch 의 User-Agent 를 정했으면 그것을 쓴다", () => {
    expect(webFetchUserAgent({ tools: { web: { fetch: { userAgent: "my-agent/1" } } } })).toBe("my-agent/1");
  });

  it.each(["other-agent/1", UA])("T-1996 이름이 %s 여도 판정이 같다 — `*` 그룹만 읽는다", async (userAgent) => {
    const body = "User-agent: Chrome\nAllow: /\n\nUser-agent: *\nDisallow: /private\n";
    const { guardedFetch } = fakeFetch(async () => ({ status: 200, body: bodyOf(body) }));
    const check = createRobotsCheck({ guardedFetch, userAgent });
    expect(await check("https://h.example/private/x")).toBe("disallowed");
    expect(await check("https://h.example/public")).toBe("allowed");
  });

  it("W7 큰 본문은 제한까지만 읽고 던지지 않는다", async () => {
    let pulled = 0;
    const chunk = new TextEncoder().encode("User-agent: *\nDisallow: /a\n" + "#".repeat(64_000) + "\n");
    const big = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += chunk.byteLength;
        controller.enqueue(chunk);
      },
    });
    const { guardedFetch } = fakeFetch(async () => ({ status: 200, body: big }));
    expect(await createRobotsCheck({ guardedFetch, userAgent: UA })("https://h.example/a")).toBe("disallowed");
    expect(pulled).toBeLessThanOrEqual(MAX_ROBOTS_BYTES + 3 * chunk.byteLength);
  });

  it("R1 종류가 있는 연결 실패도 '확인 못 함' 이다 (T-2009)", async () => {
    const { guardedFetch } = fakeFetch(async () => {
      throw new ConnectFailedError("h.example", "refused");
    });
    expect(await createRobotsCheck({ guardedFetch, userAgent: UA })("https://h.example/x")).toBe("unchecked");
  });

  it("잘못된 주소 → 확인 못 함", async () => {
    const { guardedFetch, requests } = fakeFetch(async () => ({ status: 200 }));
    expect(await createRobotsCheck({ guardedFetch, userAgent: UA })("not a url")).toBe("unchecked");
    expect(requests).toHaveLength(0);
  });
});

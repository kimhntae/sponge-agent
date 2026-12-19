/**
 * PM-33 web_fetch 가 주소를 열기 전에 묻는 자리 — 첫 주소, 리디렉션, 시간 제한 (T-2040 §5 L1~L4·T1·N1).
 * undici 의 fetch 만 갈아 끼운다. "요청 0건" 은 그 대역이 불린 수다(실제 서버로 세는 것은 e2e).
 */
import { extractInProcess } from "../../../helpers/extract-in-process.js";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("undici", async (importOriginal) => ({ ...(await importOriginal<typeof import("undici")>()), fetch: vi.fn() }));

import { fetch as undiciFetch } from "undici";
import type { AuthorizeWebAddresses, WebAddressOutcome, WebAddressRequest } from "../../../../src/contracts/security/web-grants.js";
import { TtlCache } from "../../../../src/adapters/tools/web/cache.js";
import { createGuardedFetch } from "../../../../src/adapters/tools/web/fetch-guard.js";
import { createWebFetchTools, type WebFetchPayload } from "../../../../src/adapters/tools/web/fetch-tool.js";
import { CompositeToolRegistry } from "../../../../src/adapters/tools/composite.js";

type Reply = Awaited<ReturnType<typeof undiciFetch>>;
const mocked = vi.mocked(undiciFetch);
const guard = createGuardedFetch({ resolve: async () => ["93.184.216.34"] });
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** 주소마다 답: 글자면 그 주소로 넘기고, 없으면 본문이다. 부른 주소를 차례로 남긴다. */
function site(redirects: Record<string, string> = {}): string[] {
  const opened: string[] = [];
  mocked.mockImplementation(async (input) => {
    const url = String(input);
    opened.push(url);
    const to = redirects[url];
    // 가드는 status·headers·body 만 읽는다 — 전역 Response 로 충분하다(경계 단언).
    return (to === undefined
      ? new Response("page", { status: 200, headers: { "content-type": "text/plain" } })
      : new Response(null, { status: 302, headers: { location: to } })) as unknown as Reply;
  });
  return opened;
}

function tool(answer: (request: WebAddressRequest) => WebAddressOutcome | Promise<WebAddressOutcome>, config: object = {}) {
  const asked: string[] = [];
  const authorize: AuthorizeWebAddresses = async (request) => {
    asked.push(`${request.redirected ? "redirect " : ""}${request.uses.map((use) => use.url).join(" ")}`);
    return answer(request);
  };
  const registry = new CompositeToolRegistry(
    createWebFetchTools({ ...config }, undefined, { extractPage: extractInProcess, guardedFetch: guard, cache: new TtlCache<WebFetchPayload>({ maxEntries: 10 }), authorize }),
  );
  return { asked, open: (url: string) => registry.executeTool("web_fetch", { url }, new AbortController().signal) };
}
const yes = (): WebAddressOutcome => ({ ok: true });
const denyOn = (host: string) => (request: WebAddressRequest): WebAddressOutcome =>
  request.uses.some((use) => use.site === host) ? { ok: false, reason: "denied", site: host } : { ok: true };

afterEach(() => void mocked.mockReset());

describe("web_fetch 가 묻는 자리", () => {
  it("PM-33 P1 거부하면 요청 0건, 실패하고 다른 도구로 열지 말라고 한다", async () => {
    const opened = site();
    const t = tool(denyOn("b.test"));
    await expect(t.open("https://b.test/x")).rejects.toThrow(/b\.test/);
    expect(opened).toEqual([]);
  });

  it("PM-33 캐시에 있는 주소도 먼저 묻는다", async () => {
    const opened = site();
    let allowed = true;
    const t = tool((request) => (allowed ? { ok: true } : denyOn("b.test")(request)));
    await t.open("https://b.test/x");
    allowed = false;
    await expect(t.open("https://b.test/x")).rejects.toThrow();
    expect([t.asked.length, opened.length]).toEqual([2, 1]);
  });

  it("PM-33 L1 같은 호스트 안의 리디렉션은 다시 묻지 않는다", async () => {
    const opened = site({ "https://a.test/1": "https://a.test/2" });
    const t = tool(yes);
    await t.open("https://a.test/1");
    expect(t.asked).toEqual(["https://a.test/1"]);
    expect(opened).toHaveLength(2);
  });

  it("PM-33 L2 다른 사이트로 넘기면 가기 전에 묻고, 거부하면 그 사이트에 0건이다", async () => {
    const opened = site({ "https://a.test/": "https://b.test/landed" });
    const t = tool(denyOn("b.test"));
    await expect(t.open("https://a.test/")).rejects.toThrow(/b\.test/);
    expect(t.asked).toEqual(["https://a.test/", "redirect https://b.test/landed"]);
    expect(opened).toEqual(["https://a.test/"]);
  });

  it("PM-33 L3 뒤쪽 홉에서 바뀌어도, 또 바뀌어도 바뀔 때마다 묻는다", async () => {
    site({ "https://a.test/1": "https://a.test/2", "https://a.test/2": "https://b.test/", "https://b.test/": "https://c.test/" });
    const t = tool(yes);
    await t.open("https://a.test/1");
    expect(t.asked).toEqual(["https://a.test/1", "redirect https://b.test/", "redirect https://c.test/"]);
  });

  it("PM-33 L4 안쪽 주소는 처음에도 리디렉션에서도 묻지 않고 막는다", async () => {
    const opened = site({ "https://a.test/": "http://10.0.0.1/" });
    const t = tool(yes);
    await expect(t.open("http://127.0.0.1/")).rejects.toThrow();
    await expect(t.open("https://a.test/")).rejects.toThrow();
    expect(t.asked).toEqual(["https://a.test/"]);
    expect(opened).toEqual(["https://a.test/"]);
  });

  it("PM-33 저장하지 못한 승인은 결과에 알리고, 캐시에는 남기지 않는다", async () => {
    site();
    let unsaved = true;
    const t = tool(() => (unsaved ? { ok: true, unsaved: true } : { ok: true }));
    expect(await t.open("https://b.test/")).toHaveProperty("approvalNotice");
    unsaved = false;
    expect(await t.open("https://b.test/")).not.toHaveProperty("approvalNotice");
  });
});

describe("승인을 기다리는 시간은 요청 제한에 들지 않는다", () => {
  it("PM-33 T1 첫 주소: 제한보다 오래 기다린 뒤 승인해도 연다", async () => {
    site();
    const t = tool(async () => (await wait(1_200), yes()), { timeoutSeconds: 1 });
    expect(await t.open("https://b.test/")).toMatchObject({ text: expect.stringContaining("page") });
  });

  it("PM-33 T1 리디렉션: 제한보다 오래 기다린 뒤 승인해도 연다", async () => {
    site({ "https://a.test/": "https://b.test/" });
    mocked.mockImplementation(withSignal(mocked.getMockImplementation()));
    const result = await guard.fetch({ url: "https://a.test/", maxRedirects: 3, timeoutMs: 40, beforeOtherHost: () => wait(150) });
    expect(result.finalUrl).toBe("https://b.test/");
  });

  it("PM-33 T1 승인 뒤의 요청에는 제한이 다시 걸린다", async () => {
    mocked.mockImplementation(async (input, init) => {
      if (String(input) === "https://a.test/") return new Response(null, { status: 302, headers: { location: "https://b.test/" } }) as unknown as Reply;
      return new Promise<Reply>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason as Error)));
    });
    await expect(
      guard.fetch({ url: "https://a.test/", maxRedirects: 3, timeoutMs: 40, beforeOtherHost: () => wait(100) }),
    ).rejects.toThrow(/timed out/);
  });
});

/** 넘겨받은 시그널이 이미 끊겼으면 실제 fetch 처럼 실패한다. */
function withSignal(inner: typeof undiciFetch | undefined): typeof undiciFetch {
  return async (input, init) => {
    if (init?.signal?.aborted) throw init.signal.reason;
    return inner!(input, init);
  };
}

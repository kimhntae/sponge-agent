/**
 * T-1236 — web 도구 시간 초과는 조립이 넘긴 깨어 있던 시간 타이머로 잰다 (journal 20261112_t1236-cron-wake, design §5 WEB).
 * 타이머는 기록만 하는 가짜이고, 테스트가 터뜨린다. 시간 초과의 분류·문구는 실시간 타이머일 때와 같아야 한다.
 */
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("node:fs/promises", () => ({
  readdir: vi.fn().mockResolvedValue([]),
}));

import { createBraveBackend, type HttpFetch } from "../../../../src/adapters/tools/web/search-providers/brave.js";
import { createClaudeNativeBackend } from "../../../../src/adapters/tools/web/search-providers/claude-native.js";
import { createGuardedFetch, type GuardedFetch } from "../../../../src/adapters/tools/web/fetch-guard.js";
import { createWebToolDeps } from "../../../../src/adapters/tools/web/index.js";
import type { SearchRunParams } from "../../../../src/adapters/tools/web/search-providers/types.js";
import type { AwakeTimer } from "../../../../src/platform/clock/wake-signal.js";
import { searchFolder } from "../../../helpers/work-folders.js";

class FakeAwakeTimer implements AwakeTimer {
  readonly calls: { ms: number; fire: () => void; cancel: ReturnType<typeof vi.fn> }[] = [];
  awakeTimeout(ms: number, fire: () => void): () => void {
    const cancel = vi.fn();
    this.calls.push({ ms, fire, cancel });
    return cancel;
  }
  fireAll(): void {
    for (const call of this.calls) call.fire();
  }
}

function params(overrides: Partial<SearchRunParams> = {}): SearchRunParams {
  return {
    cfg: { brave: { apiKey: "k" }, claudeNative: { timeoutSeconds: 5 } },
    query: "q",
    count: 3,
    timeoutSeconds: 5,
    extras: {},
    signal: new AbortController().signal,
    ...overrides,
  };
}

/** A request that only ends when its signal aborts, rejecting with the abort reason — like `fetch`. */
const hanging = vi.fn<HttpFetch>(
  (_url, init) =>
    new Promise<Response>((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
    }),
);

const flush = () => new Promise((resolve) => setImmediate(resolve));

const guards: GuardedFetch[] = [];
afterEach(async () => {
  await Promise.all(guards.splice(0).map((guard) => guard.close()));
});

describe("web 도구 — 깨어 있던 시간 시간 초과", () => {
  it("WEB-1 brave: 타이머가 터지면 지금과 같은 timeout 분류·문구, 호출자 중단은 timeout 이 아니다", async () => {
    const timer = new FakeAwakeTimer();
    const pending = createBraveBackend(hanging, timer).run(params());
    await flush();
    expect(timer.calls).toHaveLength(1);
    expect(timer.calls[0]!.ms).toBe(5_000);
    timer.fireAll();
    expect(await pending).toEqual({ ok: false, reason: "timeout", message: "Brave Search timed out after 5s" });
    expect(timer.calls[0]!.cancel).toHaveBeenCalledTimes(1);

    const caller = new AbortController();
    const aborted = createBraveBackend(hanging, timer).run(params({ signal: caller.signal }));
    await flush();
    caller.abort();
    await expect(aborted).rejects.toMatchObject({ name: "AbortError" });
    expect(timer.calls[1]!.cancel).toHaveBeenCalledTimes(1);
  });

  it("WEB-2 web_fetch: 타이머가 터지면 지금과 같은 문구의 TimeoutError 로 끝난다", async () => {
    const timer = new FakeAwakeTimer();
    // TEST-NET-1: 차단 목록 밖이고 라우팅되지 않아 연결이 끝나지 않는다.
    const guard = createGuardedFetch({ resolve: async () => ["192.0.2.1"], timer });
    guards.push(guard);
    const pending = guard.fetch({ url: "http://example.test/", maxRedirects: 3, timeoutMs: 2_000 });
    await flush();
    expect(timer.calls).toHaveLength(1);
    expect(timer.calls[0]!.ms).toBe(2_000);
    timer.fireAll();
    await expect(pending).rejects.toMatchObject({ name: "TimeoutError", message: "Web fetch timed out after 2000ms" });
  });

  it("WEB-3 claude-native: 타이머가 터지면 자식을 끝내고 같은 timeout 결과, 자식이 먼저 끝나면 취소", async () => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: vi.fn(),
    });
    const timer = new FakeAwakeTimer();
    const pending = createClaudeNativeBackend(vi.fn().mockReturnValue(child) as never, searchFolder("/tmp/sponge-web-awake-timeout-test"), timer).run(params());
    await vi.waitFor(() => expect(timer.calls).toHaveLength(1));
    expect(timer.calls[0]!.ms).toBe(5_000);
    timer.fireAll();
    expect(await pending).toEqual({ ok: false, reason: "timeout", message: "claude-native timed out after 5s" });
    expect(child.kill).toHaveBeenCalled();

    const quick = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() });
    const done = createClaudeNativeBackend(vi.fn().mockReturnValue(quick) as never, searchFolder("/tmp/sponge-web-awake-timeout-test"), timer).run(params());
    await vi.waitFor(() => expect(timer.calls).toHaveLength(2));
    quick.emit("exit", 1);
    quick.emit("close", 1);
    await done;
    expect(timer.calls[1]!.cancel).toHaveBeenCalledTimes(1);
  });

  it("WEB-4 createWebToolDeps 에 넘긴 타이머 하나를 검색과 web_fetch 가 함께 쓴다", async () => {
    const timer = new FakeAwakeTimer();
    const deps = createWebToolDeps({}, { httpFetch: hanging, resolve: async () => ["192.0.2.1"] }, timer);
    guards.push(deps.guardedFetch);
    const brave = deps.searchBackends.find((b) => b.id === "brave")!;
    const search = brave.run(params());
    const fetched = deps.guardedFetch.fetch({ url: "http://example.test/", maxRedirects: 3, timeoutMs: 2_000 });
    await flush();
    expect(timer.calls.map((c) => c.ms).sort()).toEqual([2_000, 5_000]);
    timer.fireAll();
    await search;
    await fetched.catch(() => undefined);
  });

  it("HPF-06 HTML 변환도 같은 타이머로 준비 30초·페이지 5초를 잰다", async () => {
    const timer = new FakeAwakeTimer();
    const deps = createWebToolDeps({}, { httpFetch: hanging, resolve: async () => ["192.0.2.1"] }, timer);
    guards.push(deps.guardedFetch);
    const html = "<html><body><p>one page</p></body></html>";
    const result = await deps.extractPage({ html, url: "https://example.test/", extractMode: "markdown", readability: false, maxChars: 1_000, signal: new AbortController().signal });
    expect(result.text).toBe("one page");
    expect(timer.calls.map((c) => c.ms)).toEqual([30_000, 5_000]);
  }, 60_000);
});


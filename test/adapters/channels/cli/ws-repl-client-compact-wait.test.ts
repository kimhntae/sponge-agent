/**
 * T-005 — 압축 응답 시한. 응답이 오지 않으면 입력 보류가 `/clear` 로만 풀렸다.
 * 시한·끊김은 "결과 불명"(onCompactUnresolved), 보내지 못함은 "실패"(onCompactFailed)다.
 * 끊김(소켓 close) 케이스는 실제 ws 서버가 필요해 `ws-repl-client-disconnect.test.ts` 에 있다.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { WsReplClient, type WsReplClientCallbacks } from "../../../../src/adapters/channels/cli/ws-repl-client.js";
import { pendingOf } from "./ws-repl-client-harness.js";
import { cliText } from "../../../../src/adapters/channels/cli/cli-text.js";

const T = 120_000;

type HandleFrameFn = (frame: Record<string, unknown>, cb: Partial<WsReplClientCallbacks>) => void;

function internals(client: WsReplClient) {
  return client as unknown as {
    callbacks: Partial<WsReplClientCallbacks>;
    sendFrame: (f: unknown) => void;
    handleFrame: HandleFrameFn;
  };
}

function compactCallbacks() {
  return {
    onCompacted: vi.fn(),
    onCompactFailed: vi.fn(),
    onCompactSkipped: vi.fn(),
    onCompactUnresolved: vi.fn(),
    onSessionResetFailed: vi.fn(),
    onNotice: vi.fn(),
  };
}

/** A client whose frames are captured instead of sent (an open connection). */
function setup(locale: "ko" | "en" = "ko") {
  const cbs = compactCallbacks();
  const client = new WsReplClient({ locale });
  const inner = internals(client);
  inner.callbacks = cbs;
  const sent: Array<{ id: string; method?: string }> = [];
  inner.sendFrame = (f) => sent.push(f as { id: string; method?: string });
  const respond = (i: number, payload: unknown) => pendingOf(client).get(sent[i]!.id)?.(payload);
  return { client, cbs, sent, respond };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("WsReplClient.compact 시한 — CT", () => {
  it.each(["ko", "en"] as const)("CT-1 (%s): 시한 직전엔 조용하고, 시한에 결과 불명을 한 번 알린다", (locale) => {
    const { client, cbs } = setup(locale);
    client.compact("s");
    vi.advanceTimersByTime(T - 1);
    expect(cbs.onCompactUnresolved).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(cbs.onCompactUnresolved).toHaveBeenCalledTimes(1);
    expect(cbs.onCompactUnresolved).toHaveBeenCalledWith(cliText(locale).connection.responseTimedOut);
    expect(cbs.onCompactFailed).not.toHaveBeenCalled();
  });

  it("CT-2: 응답이 먼저 오면 타이머가 지워지고 결과 불명이 없다", () => {
    const { client, cbs, respond } = setup();
    const before = vi.getTimerCount();
    client.compact("s");
    respond(0, { ok: true, compacted: true, summary: "요약" });
    expect(vi.getTimerCount()).toBe(before);
    vi.advanceTimersByTime(T * 2);
    expect(cbs.onCompacted).toHaveBeenCalledTimes(1);
    expect(cbs.onCompactUnresolved).not.toHaveBeenCalled();
    expect(cbs.onCompactFailed).not.toHaveBeenCalled();
  });

  it("CT-2b: 실패·건너뜀 응답 뒤에도 시한이 결과 불명을 내지 않는다", () => {
    const failed = setup();
    failed.client.compact("s");
    failed.respond(0, { ok: false, reason: "boom" });
    vi.advanceTimersByTime(T);
    expect(failed.cbs.onCompactFailed).toHaveBeenCalledWith("boom");
    expect(failed.cbs.onCompactUnresolved).not.toHaveBeenCalled();

    const skipped = setup();
    skipped.client.compact("s");
    skipped.respond(0, { ok: true, compacted: false, reason: "small" });
    vi.advanceTimersByTime(T);
    expect(skipped.cbs.onCompactSkipped).toHaveBeenCalledWith("small");
    expect(skipped.cbs.onCompactUnresolved).not.toHaveBeenCalled();
  });

  it("CT-3: 시한 뒤 늦게 온 응답은 결과를 한 번 더 내지 않는다", () => {
    const { client, cbs, sent } = setup();
    client.compact("s");
    vi.advanceTimersByTime(T);
    const inner = internals(client);
    expect(() =>
      inner.handleFrame.call(
        client,
        { type: "res", id: sent[0]!.id, ok: true, payload: { ok: true, compacted: true, summary: "늦음" } },
        cbs,
      ),
    ).not.toThrow();
    expect(cbs.onCompactUnresolved).toHaveBeenCalledTimes(1);
    expect(cbs.onCompacted).not.toHaveBeenCalled();
    expect(cbs.onCompactSkipped).not.toHaveBeenCalled();
    expect(cbs.onCompactFailed).not.toHaveBeenCalled();
  });

  it("CT-5: 연결이 없으면 실패(notConnected)로 끝나고 일반 미전송 안내·타이머가 남지 않는다", () => {
    const cbs = compactCallbacks();
    const client = new WsReplClient({ locale: "ko" });
    internals(client).callbacks = cbs;
    const before = vi.getTimerCount();
    client.compact("s");
    expect(cbs.onCompactFailed).toHaveBeenCalledTimes(1);
    expect(cbs.onCompactFailed).toHaveBeenCalledWith(cliText("ko").connection.notConnected);
    expect(cbs.onNotice).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(before);
    vi.advanceTimersByTime(T);
    expect(cbs.onCompactUnresolved).not.toHaveBeenCalled();
  });

  it("CT-7: /clear 전에 보낸 압축은 시한이 지나도 아무것도 알리지 않는다", () => {
    const { client, cbs } = setup();
    client.compact("s");
    client.resetSession("s");
    vi.advanceTimersByTime(T);
    expect(cbs.onCompactUnresolved).not.toHaveBeenCalled();
    expect(cbs.onCompacted).not.toHaveBeenCalled();
    expect(cbs.onCompactFailed).not.toHaveBeenCalled();
    expect(cbs.onCompactSkipped).not.toHaveBeenCalled();
  });

  it("CT-9: 사용자가 close() 로 끝내면 압축 콜백 없이 타이머가 모두 지워진다", () => {
    const { client, cbs } = setup();
    client.compact("s");
    client.close();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(T);
    expect(cbs.onCompactUnresolved).not.toHaveBeenCalled();
    expect(cbs.onCompactFailed).not.toHaveBeenCalled();
  });

  it("CT-10: 압축 요청은 id 별로 따로 기다린다", () => {
    const { client, cbs, respond } = setup();
    client.compact("s");
    client.compact("s");
    respond(0, { ok: true, compacted: true, summary: "첫째" });
    vi.advanceTimersByTime(T);
    expect(cbs.onCompacted).toHaveBeenCalledTimes(1);
    expect(cbs.onCompactUnresolved).toHaveBeenCalledTimes(1);
  });
});

/** The order the callbacks fired in, by name. */
function callOrder(cbs: ReturnType<typeof compactCallbacks>): string[] {
  return Object.entries(cbs)
    .flatMap(([name, fn]) => fn.mock.invocationCallOrder.map((order) => ({ name, order })))
    .sort((a, b) => a.order - b.order)
    .map((call) => call.name);
}

describe("WsReplClient.compact — 앞 run 을 기다린 안내 (T-1211)", () => {
  it("T1211-C1 notice 가 있으면 압축 결과보다 먼저 한 번 알린다", () => {
    const { client, cbs, respond } = setup();
    client.compact("s");
    respond(0, { ok: true, compacted: true, summary: "요약", notice: "기다렸다" });
    expect(cbs.onNotice).toHaveBeenCalledTimes(1);
    expect(cbs.onNotice).toHaveBeenCalledWith("compact-waited", "기다렸다");
    expect(callOrder(cbs)).toEqual(["onNotice", "onCompacted"]);
  });

  it("T1211-C1b 실패·건너뜀 결과에도 결과보다 먼저 알린다", () => {
    const failed = setup();
    failed.client.compact("s");
    failed.respond(0, { ok: false, reason: "r", notice: "기다렸다" });
    expect(failed.cbs.onNotice).toHaveBeenCalledWith("compact-waited", "기다렸다");
    expect(callOrder(failed.cbs)).toEqual(["onNotice", "onCompactFailed"]);

    const skipped = setup();
    skipped.client.compact("s");
    skipped.respond(0, { ok: true, compacted: false, reason: "작음", notice: "기다렸다" });
    expect(skipped.cbs.onNotice).toHaveBeenCalledWith("compact-waited", "기다렸다");
    expect(callOrder(skipped.cbs)).toEqual(["onNotice", "onCompactSkipped"]);
  });

  it("T1211-C2 notice 가 없으면 알리지 않는다", () => {
    const { client, cbs, respond } = setup();
    client.compact("s");
    respond(0, { ok: true, compacted: true, summary: "요약" });
    expect(cbs.onNotice).not.toHaveBeenCalled();
    expect(cbs.onCompacted).toHaveBeenCalledWith("요약");
  });
});

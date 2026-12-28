/**
 * T-127 — CLI 의 모든 RPC 대기에 시한·못 보냄 처리가 있다 (design §5 RW-1~RW-12·RW-14·RW-R3).
 *
 * 요청 종류마다 끝나는 법: Promise 요청은 reject, 콜백 요청·chat.send 는 조용히(못 보냄만 안내),
 * reset 은 실패 콜백, 압축은 결과 불명(못 보냄은 실패). 공통 시한 30초, 압축은 120초, `browser.login` 은 90초(T-2213).
 * 끊김 케이스(RW-13)는 실제 ws 서버가 필요해 `ws-repl-client-disconnect.test.ts` 에 있다.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { WsReplClient, type WsReplClientCallbacks } from "../../../../src/adapters/channels/cli/ws-repl-client.js";
import { pendingOf } from "./ws-repl-client-harness.js";
import { cliText } from "../../../../src/adapters/channels/cli/cli-text.js";

const T30 = 30_000;
const T120 = 120_000;

function allCallbacks() {
  return {
    onCompacted: vi.fn(),
    onCompactFailed: vi.fn(),
    onCompactSkipped: vi.fn(),
    onCompactUnresolved: vi.fn(),
    onSessionResetFailed: vi.fn(),
    onSessionReset: vi.fn(),
    onNotice: vi.fn(),
    onModelsReceived: vi.fn(),
    onModelSet: vi.fn(),
    onDefaultModelMismatchBlocked: vi.fn(),
    onRunEnd: vi.fn(),
  };
}

type Cbs = ReturnType<typeof allCallbacks>;

function silent(cbs: Cbs): void {
  for (const fn of Object.values(cbs)) expect(fn).not.toHaveBeenCalled();
}

function internals(client: WsReplClient) {
  return client as unknown as { callbacks: Partial<WsReplClientCallbacks>; sendFrame: (f: unknown) => unknown };
}

/** A client whose frames are captured instead of sent (an open connection). */
function connected(locale: "ko" | "en" = "ko") {
  const cbs = allCallbacks();
  const client = new WsReplClient({ locale });
  internals(client).callbacks = cbs as unknown as Partial<WsReplClientCallbacks>;
  const sent: Array<{ id: string; method?: string }> = [];
  internals(client).sendFrame = (f) => sent.push(f as { id: string; method?: string });
  const respond = (i: number, payload: unknown) => pendingOf(client).get(sent[i]!.id)?.(payload);
  /** A late answer arrives the real way — an answer frame — even when nothing waits for it any more. */
  const lateAnswer = (i: number, payload: unknown) =>
    (client as unknown as { handleFrame: (f: Record<string, unknown>, cb: unknown) => void }).handleFrame(
      { type: "res", id: sent[i]!.id, ok: true, payload },
      {},
    );
  return { client, cbs, sent, respond, lateAnswer, text: cliText(locale).connection };
}

/** A client with no connection: every frame fails to send. */
function disconnected(locale: "ko" | "en" = "ko") {
  const cbs = allCallbacks();
  const client = new WsReplClient({ locale });
  internals(client).callbacks = cbs as unknown as Partial<WsReplClientCallbacks>;
  return { client, cbs, text: cliText(locale).connection };
}

/** Tracks whether a promise has settled without awaiting it. */
function track<T>(promise: Promise<T>) {
  const state: { settled: boolean; error?: Error; value?: T } = { settled: false };
  promise.then(
    (value) => { state.settled = true; state.value = value; },
    (error: unknown) => { state.settled = true; state.error = error as Error; },
  );
  return state;
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("시한 — Promise 요청은 reject", () => {
  it.each(["ko", "en"] as const)("RW-1 (%s): session.init 은 30초 직전엔 끝나지 않고 30초에 시한 사유로 reject", async (locale) => {
    const { client, text } = connected(locale);
    const state = track(client.sessionInit("/p"));
    await vi.advanceTimersByTimeAsync(T30 - 1);
    expect(state.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(state.error?.message).toBe(text.responseTimedOut);
  });

  it("RW-2: projectRequest 는 30초에 시한 사유로 reject", async () => {
    const { client, text } = connected();
    const pending = client.projectRequest("context.inspect", { sessionKey: "k" });
    vi.advanceTimersByTime(T30);
    await expect(pending).rejects.toThrow(text.responseTimedOut);
  });

  it("RW-3: sessions.resume 는 30초에 시한 사유로 reject", async () => {
    const { client, text } = connected();
    const pending = client.resumeSession("k", "s-a");
    vi.advanceTimersByTime(T30);
    await expect(pending).rejects.toThrow(text.responseTimedOut);
  });
});

describe("시한 — browser.login 은 Chrome 기동 대기(60초)보다 오래 기다린다 (T-2213)", () => {
  const LOGIN = { sessionKey: "k", url: "https://a.com" };

  it("BL-1: 60초에도 89.999초에도 끝나지 않는다", async () => {
    const { client } = connected();
    const state = track(client.projectRequest("browser.login", LOGIN));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(state.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(state.settled).toBe(false);
  });

  it("BL-2: 60초 뒤에 온 성공 답을 그대로 받고 타이머가 남지 않는다", async () => {
    const { client, respond } = connected();
    const before = vi.getTimerCount();
    const pending = client.projectRequest("browser.login", LOGIN);
    await vi.advanceTimersByTimeAsync(60_000);
    respond(0, { host: "a.com", text: "열었습니다" });
    await expect(pending).resolves.toEqual({ host: "a.com", text: "열었습니다" });
    expect(vi.getTimerCount()).toBe(before);
  });

  it("BL-3: 끝내 답이 없으면 90초에 시한 사유로 reject 하고 늦은 답은 무시한다", async () => {
    const { client, lateAnswer, text } = connected();
    const state = track(client.projectRequest("browser.login", LOGIN));
    await vi.advanceTimersByTimeAsync(90_000);
    expect(state.error?.message).toBe(text.responseTimedOut);
    expect(() => lateAnswer(0, { host: "a.com", text: "늦음" })).not.toThrow();
    await vi.advanceTimersByTimeAsync(0);
    expect(state.value).toBeUndefined();
    expect(pendingOf(client).size).toBe(0);
  });

  it("BL-4: 연결이 없으면 기다리지 않고 바로 reject, 타이머 0", async () => {
    const { client, text } = disconnected();
    const before = vi.getTimerCount();
    await expect(client.projectRequest("browser.login", LOGIN)).rejects.toThrow(text.notConnected);
    expect(vi.getTimerCount()).toBe(before);
  });

  it.each(["browser.clear", "context.inspect"] as const)("BL-5: %s 는 30초 그대로", async (method) => {
    const { client, text } = connected();
    const state = track(client.projectRequest(method, { sessionKey: "k" }));
    await vi.advanceTimersByTimeAsync(T30 - 1);
    expect(state.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(state.error?.message).toBe(text.responseTimedOut);
  });
});

describe("시한 — 콜백 요청·chat.send·reset·압축", () => {
  it("RW-4: models.list·model.set 은 시한에 지워지며 응답 없음을 한 번씩 알리고, 늦은 응답은 콜백을 부르지 않는다 (T-1242)", () => {
    const { client, cbs, lateAnswer, text } = connected();
    client.fetchModels();
    client.setModel("p1");
    vi.advanceTimersByTime(T30);
    expect(cbs.onNotice.mock.calls).toEqual([
      ["request-unanswered", text.requestUnanswered("models.list", text.responseTimedOut), { severity: "warning" }],
      ["request-unanswered", text.requestUnanswered("model.set", text.responseTimedOut), { severity: "warning" }],
    ]);
    cbs.onNotice.mockClear();
    lateAnswer(0, { models: [{ profileId: "p1", model: "m", provider: "x", isDefault: true }] });
    lateAnswer(1, { profileId: "p1", model: "m" });
    silent(cbs);
    expect(pendingOf(client).size).toBe(0);
  });

  it("WR-4: 연결 직후의 배경 models.list 는 시한에 조용하다", () => {
    const { client, cbs } = connected();
    client.fetchModels(false);
    vi.advanceTimersByTime(T30);
    silent(cbs);
    expect(pendingOf(client).size).toBe(0);
  });

  it("WR-6·7: chat.abort 는 대기 표에 들고, 시한은 안내·오류 답은 abortFailed·정상 답은 조용히", () => {
    const { client, cbs, sent, respond, text } = connected();
    client.abort("k");
    expect(sent[0]!.method).toBe("chat.abort");
    expect(sent[0]!.id.startsWith("chat.abort-")).toBe(true);
    expect(pendingOf(client).size).toBe(1);
    vi.advanceTimersByTime(T30);
    expect(cbs.onNotice).toHaveBeenCalledExactlyOnceWith(
      "request-unanswered",
      text.requestUnanswered("chat.abort", text.responseTimedOut),
      { severity: "warning" },
    );
    cbs.onNotice.mockClear();
    client.abort("k");
    respond(1, { error: { code: "X", message: "no" } });
    expect(cbs.onNotice).toHaveBeenCalledExactlyOnceWith("abort-failed", text.abortFailed, { severity: "warning" });
    cbs.onNotice.mockClear();
    client.abort("k");
    respond(2, { ok: true });
    silent(cbs);
  });

  it("WR-7b: 연결이 없을 때 chat.abort 는 지금 안내 그대로", () => {
    const { client, cbs, text } = disconnected();
    client.abort("k");
    expect(cbs.onNotice).toHaveBeenCalledExactlyOnceWith("connection", text.requestNotSent("chat.abort"));
  });

  it("RW-5: chat.send 는 시한에 run 실패 없이 조용히, 늦은 모델 불일치 응답도 무시", () => {
    const { client, cbs, lateAnswer } = connected();
    client.sendMessage("hi", "k");
    vi.advanceTimersByTime(T30);
    silent(cbs);
    lateAnswer(0, { ok: false, reason: "default-model-mismatch", savedProfileId: "a", fallbackProfileId: "b", profiles: [] });
    expect(cbs.onDefaultModelMismatchBlocked).not.toHaveBeenCalled();
    expect(cbs.onRunEnd).not.toHaveBeenCalled();
  });

  it("RW-6: sessions.reset 은 30초에 시한 사유로 실패를 한 번 알린다", () => {
    const { client, cbs, text } = connected();
    client.resetSession("k");
    vi.advanceTimersByTime(T30);
    expect(cbs.onSessionResetFailed).toHaveBeenCalledTimes(1);
    expect(cbs.onSessionResetFailed).toHaveBeenCalledWith(text.responseTimedOut);
  });

  it("RW-7: 압축에는 공통 시한이 걸리지 않고 120초에 결과 불명을 한 번 알린다", () => {
    const { client, cbs, text } = connected();
    client.compact("k");
    vi.advanceTimersByTime(T30);
    silent(cbs);
    vi.advanceTimersByTime(T120 - T30);
    expect(cbs.onCompactUnresolved).toHaveBeenCalledTimes(1);
    expect(cbs.onCompactUnresolved).toHaveBeenCalledWith(text.responseTimedOut);
  });
});

describe("응답이 먼저 오면", () => {
  it("RW-8: Promise 요청 3종은 응답 값으로 끝나고, 시한 타이머가 남지 않는다", async () => {
    const { client, respond } = connected();
    const before = vi.getTimerCount();
    const init = client.sessionInit("/p");
    const project = client.projectRequest("skill.list", { sessionKey: "k" });
    const resume = client.resumeSession("k", "s-a");
    respond(0, { ok: true, sessionKey: "project:daily:cli:main" });
    respond(1, { skills: [] });
    respond(2, { ok: false, reason: "not_found" });
    await expect(init).resolves.toEqual({ sessionKey: "project:daily:cli:main" });
    await expect(project).resolves.toEqual({ skills: [] });
    await expect(resume).resolves.toEqual({ ok: false, reason: "not_found" });
    expect(vi.getTimerCount()).toBe(before);
    vi.advanceTimersByTime(T120);
  });

  it("RW-9: 시한으로 끝난 요청에 늦은 응답이 와도 예외도 두 번째 결과도 없다", async () => {
    const { client, lateAnswer } = connected();
    const pending = client.sessionInit("/p");
    const onResolve = vi.fn();
    pending.then(onResolve, () => undefined);
    vi.advanceTimersByTime(T30);
    await expect(pending).rejects.toThrow();
    expect(() => lateAnswer(0, { ok: true, sessionKey: "project:daily:cli:main" })).not.toThrow();
    await Promise.resolve();
    expect(onResolve).not.toHaveBeenCalled();
  });
});

describe("못 보냄 — 연결이 없을 때", () => {
  it.each(["ko", "en"] as const)("RW-10 (%s): session.init·projectRequest 는 곧바로 '연결 안 됨' 으로 reject, 안내 없음, 타이머 0", async (locale) => {
    const { client, cbs, text } = disconnected(locale);
    const before = vi.getTimerCount();
    const init = client.sessionInit("/p");
    const project = client.projectRequest("grants.list", { sessionKey: "k" });
    await expect(init).rejects.toThrow(text.notConnected);
    await expect(project).rejects.toThrow(text.notConnected);
    expect(cbs.onNotice).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(before);
  });

  it("RW-11: models.list·model.set·chat.send 는 지금 안내 그대로 한 번씩, 타이머 0", () => {
    const { client, cbs, text } = disconnected();
    const before = vi.getTimerCount();
    client.fetchModels();
    client.setModel("p1");
    client.sendMessage("hi", "k");
    expect(cbs.onNotice.mock.calls.map((c) => c[1])).toEqual([
      text.requestNotSent("models.list"),
      text.requestNotSent("model.set"),
      text.messageNotSent,
    ]);
    expect(vi.getTimerCount()).toBe(before);
  });

  it("RW-12: reset·압축은 '연결 안 됨' 실패를 한 번씩, 결과 불명은 없다", () => {
    const { client, cbs, text } = disconnected();
    client.resetSession("k");
    client.compact("k");
    expect(cbs.onSessionResetFailed).toHaveBeenCalledTimes(1);
    expect(cbs.onSessionResetFailed).toHaveBeenCalledWith(text.notConnected);
    expect(cbs.onCompactFailed).toHaveBeenCalledTimes(1);
    expect(cbs.onCompactFailed).toHaveBeenCalledWith(text.notConnected);
    vi.advanceTimersByTime(T120);
    expect(cbs.onCompactUnresolved).not.toHaveBeenCalled();
  });
});

describe("사용자 종료 close()", () => {
  it("RW-14: 대기 중인 요청이 있어도 아무것도 알리지 않고, Promise 는 끝나지 않으며, 타이머가 남지 않는다", async () => {
    const { client, cbs } = connected();
    const before = vi.getTimerCount();
    const init = track(client.sessionInit("/p"));
    client.resetSession("k");
    client.compact("k");
    client.close();
    expect(vi.getTimerCount()).toBe(before);
    await vi.advanceTimersByTimeAsync(T120);
    silent(cbs);
    expect(init.settled).toBe(false);
  });
});

describe("/resume 세대", () => {
  it("RW-R3: 압축 뒤 /resume 이 성공하면, 그 압축은 시한이 지나도 결과 불명을 알리지 않는다", async () => {
    const { client, cbs, respond } = connected();
    client.compact("k");
    const resume = client.resumeSession("k", "s-a");
    respond(1, { ok: true, messages: [] });
    await expect(resume).resolves.toEqual({ ok: true, messages: [], newerLines: 0 });
    vi.advanceTimersByTime(T120);
    expect(cbs.onCompactUnresolved).not.toHaveBeenCalled();
  });
});

describe("/clear 확인 (T-1213)", () => {
  it("W2 sessions.reset 이 ok:true 로 답하면 onSessionReset 이 정확히 한 번", () => {
    const { client, cbs, respond } = connected();
    client.resetSession("k");
    respond(0, { ok: true });
    expect(cbs.onSessionReset).toHaveBeenCalledTimes(1);
    expect(cbs.onSessionResetFailed).not.toHaveBeenCalled();
  });

  it("W3 ok:false·시한 초과·연결 없음에는 onSessionReset 이 불리지 않는다", () => {
    const refused = connected();
    refused.client.resetSession("k");
    refused.respond(0, { ok: false, reason: "busy" });
    const timedOut = connected();
    timedOut.client.resetSession("k");
    vi.advanceTimersByTime(T30);
    const offline = disconnected();
    offline.client.resetSession("k");
    for (const cbs of [refused.cbs, timedOut.cbs, offline.cbs]) {
      expect(cbs.onSessionReset).not.toHaveBeenCalled();
      expect(cbs.onSessionResetFailed).toHaveBeenCalledTimes(1);
    }
  });
});

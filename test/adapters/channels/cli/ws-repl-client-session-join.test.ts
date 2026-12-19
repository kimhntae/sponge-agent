import { describe, it, expect, vi } from "vitest";
import { WsReplClient, type WsReplClientCallbacks } from "../../../../src/adapters/channels/cli/ws-repl-client.js";
import { PERMISSION_SETTLED_EVENT, SESSION_SWITCHED_EVENT } from "../../../../src/contracts/gateway/session-switched.js";
import { pendingOf } from "./ws-repl-client-harness.js";

/**
 * T-234 — 새 창은 최근 대화와 진행 중 run 으로 시작하고, 다른 창의 `/clear`·`/resume`·승인 답을 따라간다.
 */

type Frame = Record<string, unknown>;
const KEY = "project:p1:cli:main";
const USER_LINE = { role: "user", text: "지난 말", runId: "old" };
const ASSISTANT_LINE = { role: "assistant", text: "지난 답", runId: "old" };

function setup() {
  const client = new WsReplClient({ locale: "ko" });
  const sent: Frame[] = [];
  (client as unknown as { sendFrame: (f: unknown) => boolean }).sendFrame = (f) => {
    sent.push(f as Frame);
    return true;
  };
  const order: string[] = [];
  const cbs = {
    onConnected: vi.fn(),
    onRunStart: vi.fn(),
    onForeignRunStart: vi.fn(() => order.push("foreignRunStart")),
    onChunk: vi.fn(),
    onToolStart: vi.fn(),
    onToolDone: vi.fn(),
    onRunEnd: vi.fn(),
    onPermissionChallenge: vi.fn(),
    onPermissionSettled: vi.fn(),
    onSessionSwitched: vi.fn(),
    onRecentConversation: vi.fn(() => order.push("recent")),
    onCompacted: vi.fn(),
    onCompactFailed: vi.fn(),
    onCompactSkipped: vi.fn(),
    onNotice: vi.fn(),
    onError: vi.fn(),
    onClose: vi.fn(),
  };
  (client as unknown as { callbacks: Partial<WsReplClientCallbacks> }).callbacks = cbs;
  const handle = (frame: Frame) =>
    (client as unknown as { handleFrame: (f: Frame, cb: unknown) => void }).handleFrame.call(client, frame, cbs);
  const agent = (runId: string, stream: string, data?: unknown) =>
    handle({ type: "event", event: "agent", payload: { stream, runId, data } });
  const lastInit = () => sent.filter((f) => f["method"] === "session.init").at(-1)!;
  /** session.init 을 보내고 Gateway 응답을 넣는다. */
  const init = async (key: string | undefined, answer: Frame, options?: { wantsRecent?: boolean; redraw?: boolean }) => {
    const promise = client.sessionInit("/tmp", key, options);
    pendingOf(client).get(lastInit()["id"] as string)!({ ok: true, sessionKey: KEY, ...answer });
    return promise;
  };
  const generation = () => (client as unknown as { resetGeneration: number }).resetGeneration;
  return { client, cbs, sent, agent, handle, init, lastInit, generation, order };
}

describe("WsReplClient — 새 창이 세션에 합류 (T-234)", () => {
  it("L1 wantsRecent 는 요청한 호출에만 실린다 — 재접속·/project 전환 호출엔 없다", async () => {
    const { init, lastInit } = setup();
    await init(undefined, {}, { wantsRecent: true });
    expect((lastInit()["params"] as Frame)["wantsRecent"]).toBe(true);

    await init(KEY, {});
    expect(lastInit()["params"] as Frame).not.toHaveProperty("wantsRecent");
  });

  it("L2 첫 연결 응답의 recent 가 비면 다시 그리기 0회, 있으면 1회 — 재접속 응답의 recent 는 무시", async () => {
    const empty = setup();
    await empty.init(undefined, { recent: [] }, { wantsRecent: true });
    expect(empty.cbs.onRecentConversation).not.toHaveBeenCalled();

    const filled = setup();
    await filled.init(undefined, { recent: [USER_LINE, ASSISTANT_LINE] }, { wantsRecent: true });
    expect(filled.cbs.onRecentConversation).toHaveBeenCalledTimes(1);
    expect(filled.cbs.onRecentConversation).toHaveBeenCalledWith([USER_LINE, ASSISTANT_LINE], 0);

    await filled.init(KEY, { recent: [USER_LINE] });
    expect(filled.cbs.onRecentConversation).toHaveBeenCalledTimes(1);
  });

  it("L3 activeRunId 가 있으면 최근 대화를 그린 뒤 그 run 을 남의 run 으로 따라간다(입력 줄 없음)", async () => {
    const { init, cbs, agent, order } = setup();
    await init(undefined, { recent: [USER_LINE], activeRunId: "live" }, { wantsRecent: true });

    expect(order).toEqual(["recent", "foreignRunStart"]);
    expect(cbs.onForeignRunStart).toHaveBeenCalledWith("live", undefined, undefined);

    agent("live", "chunk", { delta: "이어" });
    agent("other", "chunk", { delta: "섞이면 안 됨" });
    agent("live", "run.completed", { phase: "complete", attempt: 1, model: "m", sessionTotalInput: 1, sessionTotalOutput: 1 });
    expect(cbs.onChunk.mock.calls).toEqual([["이어", "이어"]]);
    expect(cbs.onRunEnd).toHaveBeenCalledWith("live", "completed", expect.anything());
  });

  it("L4 끊김으로 버린 run 이 activeRunId 로 와도 따르지 않는다", async () => {
    const { client, init, cbs } = setup();
    (client as unknown as { runs: { abandonedRunIds: Set<string> } }).runs.abandonedRunIds.add("gone");
    await init(undefined, { activeRunId: "gone" }, { wantsRecent: true });
    expect(cbs.onForeignRunStart).not.toHaveBeenCalled();
    expect(cbs.onRunStart).not.toHaveBeenCalled();
  });

  it("L5 응답보다 먼저 끝난 run 은 따르지 않아 열린 턴이 남지 않는다", async () => {
    const { init, cbs, agent } = setup();
    agent("raced", "run.completed", { phase: "complete", attempt: 1, model: "m", sessionTotalInput: 1, sessionTotalOutput: 1 });
    cbs.onRunEnd.mockClear();
    await init(undefined, { activeRunId: "raced" }, { wantsRecent: true });
    expect(cbs.onForeignRunStart).not.toHaveBeenCalled();
  });

  it("L5b wantsRecent 없이 온 activeRunId 는 따르지 않는다", async () => {
    const { init, cbs } = setup();
    await init(KEY, { activeRunId: "live" });
    expect(cbs.onForeignRunStart).not.toHaveBeenCalled();
  });
  it("L10 activeRunChannel 이 오면 그 채널로 따라간다 — 입력 줄은 여전히 없다 (T-1004)", async () => {
    const { init, cbs, agent } = setup();
    await init(undefined, { recent: [USER_LINE], activeRunId: "live", activeRunChannel: "telegram" }, { wantsRecent: true });

    expect(cbs.onForeignRunStart).toHaveBeenCalledWith("live", undefined, "telegram");
    agent("live", "run.completed", { phase: "complete", attempt: 1, model: "m", sessionTotalInput: 1, sessionTotalOutput: 1 });
    expect(cbs.onRunEnd).toHaveBeenCalledWith("live", "completed", expect.anything());
  });

  it("L11 activeRunChannel 이 없으면(옛 Gateway·채널 없는 run) 채널 없이 따라간다 (T-1004)", async () => {
    const { init, cbs } = setup();
    await init(undefined, { recent: [USER_LINE], activeRunId: "live" }, { wantsRecent: true });
    expect(cbs.onForeignRunStart).toHaveBeenCalledWith("live", undefined, undefined);
  });

  it("L12 activeRunId 없이 온 채널 · 버린 run · wantsRecent 없는 호출은 따르지 않는다 (T-1004)", async () => {
    const noRun = setup();
    await noRun.init(undefined, { activeRunChannel: "telegram" }, { wantsRecent: true });
    expect(noRun.cbs.onForeignRunStart).not.toHaveBeenCalled();

    const gone = setup();
    (gone.client as unknown as { runs: { abandonedRunIds: Set<string> } }).runs.abandonedRunIds.add("gone");
    await gone.init(undefined, { activeRunId: "gone", activeRunChannel: "telegram" }, { wantsRecent: true });
    expect(gone.cbs.onForeignRunStart).not.toHaveBeenCalled();

    const later = setup();
    await later.init(KEY, { activeRunId: "live", activeRunChannel: "telegram" });
    expect(later.cbs.onForeignRunStart).not.toHaveBeenCalled();
  });
});

describe("WsReplClient — 다른 창의 대화 전환·승인 답 (T-234)", () => {
  it("L6 sessionSwitched cleared — onSessionSwitched('cleared', []) 와 resetGeneration +1", async () => {
    const { init, handle, cbs, generation } = setup();
    await init(undefined, {}, { wantsRecent: true });
    const before = generation();

    handle({ type: "event", event: SESSION_SWITCHED_EVENT, payload: { sessionKey: KEY, kind: "cleared" } });

    expect(cbs.onSessionSwitched).toHaveBeenCalledWith("cleared", [], 0);
    expect(generation()).toBe(before + 1);
  });

  it("L7 sessionSwitched resumed — 기록 줄을 검사해 넘기고 resetGeneration +1", async () => {
    const { init, handle, cbs, generation } = setup();
    await init(undefined, {}, { wantsRecent: true });
    const before = generation();

    handle({
      type: "event",
      event: SESSION_SWITCHED_EVENT,
      payload: { sessionKey: KEY, kind: "resumed", messages: [USER_LINE, { bogus: true }, ASSISTANT_LINE] },
    });

    expect(cbs.onSessionSwitched).toHaveBeenCalledWith("resumed", [USER_LINE, ASSISTANT_LINE], 0);
    expect(generation()).toBe(before + 1);
  });

  it("T-1752 NL-22 sessionSwitched·session.init 의 더 새 줄 수가 콜백까지 그대로, 칸이 없으면 0", async () => {
    const switchedWith = setup();
    await switchedWith.init(undefined, {}, { wantsRecent: true });
    switchedWith.handle({
      type: "event",
      event: SESSION_SWITCHED_EVENT,
      payload: { sessionKey: KEY, kind: "resumed", messages: [USER_LINE], newerLines: 3 },
    });
    expect(switchedWith.cbs.onSessionSwitched).toHaveBeenCalledWith("resumed", [USER_LINE], 3);

    const joined = setup();
    await joined.init(undefined, { recent: [USER_LINE], recentNewerLines: 3 }, { wantsRecent: true });
    expect(joined.cbs.onRecentConversation).toHaveBeenCalledWith([USER_LINE], 3);
  });

  it("T-1752 NL-23 recent 가 비어도 더 새 줄이 있으면 onRecentConversation 을 부른다", async () => {
    const joined = setup();
    await joined.init(undefined, { recent: [], recentNewerLines: 2 }, { wantsRecent: true });
    expect(joined.cbs.onRecentConversation).toHaveBeenCalledWith([], 2);
  });

  it("L7b 다른 창 전환 뒤에 온 /compact 응답은 옛 대화 것이라 버려진다", async () => {
    const { client, init, handle, cbs, sent } = setup();
    await init(undefined, {}, { wantsRecent: true });
    client.compact(KEY);
    const req = sent.filter((f) => f["method"] === "sessions.compact").at(-1)!;

    handle({ type: "event", event: SESSION_SWITCHED_EVENT, payload: { sessionKey: KEY, kind: "cleared" } });
    pendingOf(client).get(req["id"] as string)!({ ok: true, compacted: true, summary: "옛 요약" });

    expect(cbs.onCompacted).not.toHaveBeenCalled();
  });

  it("L8 내 키가 아닌 sessionSwitched 와 형식이 틀린 것은 무시한다", async () => {
    const { init, handle, cbs, generation } = setup();
    await init(undefined, {}, { wantsRecent: true });
    const before = generation();

    handle({ type: "event", event: SESSION_SWITCHED_EVENT, payload: { sessionKey: "project:other:cli:main", kind: "cleared" } });
    handle({ type: "event", event: SESSION_SWITCHED_EVENT, payload: { sessionKey: KEY, kind: "bogus" } });

    expect(cbs.onSessionSwitched).not.toHaveBeenCalled();
    expect(generation()).toBe(before);
  });

  it("permissionSettled 는 그 requestId 로 onPermissionSettled 를 부르고, 형식이 틀리면 무시한다", () => {
    const { handle, cbs } = setup();
    handle({ type: "event", event: PERMISSION_SETTLED_EVENT, payload: { requestId: "req-1" } });
    handle({ type: "event", event: PERMISSION_SETTLED_EVENT, payload: { requestId: "req-2", reason: "timeout" } });
    handle({ type: "event", event: PERMISSION_SETTLED_EVENT, payload: { requestId: "req-3", reason: "from-the-future" } });
    handle({ type: "event", event: PERMISSION_SETTLED_EVENT, payload: {} });
    expect(cbs.onPermissionSettled.mock.calls).toEqual([
      ["req-1", undefined],
      ["req-2", "timeout"],
      ["req-3", "from-the-future"],
    ]);
  });
});

describe("WsReplClient — /project 전환 뒤 다시 그리기 (T-884)", () => {
  it("C3 redraw 는 wantsRecent 를 싣고, 기록이 비어도 콜백을 빈 목록으로 1회 부른다", async () => {
    const { init, lastInit, cbs } = setup();
    await init(KEY, { recent: [] }, { redraw: true });
    expect((lastInit()["params"] as Frame)["wantsRecent"]).toBe(true);
    expect(cbs.onRecentConversation).toHaveBeenCalledTimes(1);
    expect(cbs.onRecentConversation).toHaveBeenCalledWith([], 0);
  });

  it("C4 redraw 에 기록과 activeRunId 가 있으면 그린 뒤 그 run 을 따라간다", async () => {
    const { init, cbs, order } = setup();
    await init(KEY, { recent: [USER_LINE], activeRunId: "live" }, { redraw: true });
    expect(cbs.onRecentConversation).toHaveBeenCalledWith([USER_LINE], 0);
    expect(order).toEqual(["recent", "foreignRunStart"]);
  });

  it("C1 redraw 없는 재접속은 빈 기록에도 콜백 0회", async () => {
    const { init, cbs } = setup();
    await init(KEY, { recent: [] });
    expect(cbs.onRecentConversation).not.toHaveBeenCalled();
  });
});

describe("WsReplClient — session.init 의 bypass (T-1213)", () => {
  it("W1 응답의 bypass 가 sessionInit 결과에 실리고, 칸이 없으면 undefined", async () => {
    const on = await setup().init(KEY, { bypass: true });
    expect(on.bypass).toBe(true);
    const off = await setup().init(KEY, { bypass: false });
    expect(off.bypass).toBe(false);
    const missing = await setup().init(KEY, {});
    expect(missing).not.toHaveProperty("bypass");
  });
});

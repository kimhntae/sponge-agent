import { describe, it, expect, vi } from "vitest";
import { WsReplClient, type WsReplClientCallbacks } from "../../../../src/adapters/channels/cli/ws-repl-client.js";
import { SESSION_SWITCHED_EVENT } from "../../../../src/contracts/gateway/session-switched.js";
import { pendingOf } from "./ws-repl-client-harness.js";

/**
 * T-950 — 다른 자리(Telegram 등)의 run 을 실시간으로 그리고(채널을 함께 넘긴다), 이 창의 대화가 바뀌면 보던 남의 run 을 놓는다.
 */

type Frame = Record<string, unknown>;
const KEY = "project:p1:cli:main";
const COMPLETE = { phase: "complete", attempt: 1, model: "m", sessionTotalInput: 1, sessionTotalOutput: 1 };

function setup() {
  const client = new WsReplClient({ locale: "ko" });
  const sent: Frame[] = [];
  (client as unknown as { sendFrame: (f: unknown) => boolean }).sendFrame = (f) => {
    sent.push(f as Frame);
    return true;
  };
  const cbs = {
    onConnected: vi.fn(),
    onRunStart: vi.fn(),
    onForeignRunStart: vi.fn(),
    onForeignRunLeft: vi.fn(),
    onChunk: vi.fn(),
    onToolStart: vi.fn(),
    onToolDone: vi.fn(),
    onRunEnd: vi.fn(),
    onPermissionChallenge: vi.fn(),
    onSessionSwitched: vi.fn(),
    onRecentConversation: vi.fn(),
    onCompacted: vi.fn(),
    onNotice: vi.fn(),
    onError: vi.fn(),
    onClose: vi.fn(),
  };
  (client as unknown as { callbacks: Partial<WsReplClientCallbacks> }).callbacks = cbs;
  const handle = (frame: Frame) =>
    (client as unknown as { handleFrame: (f: Frame, cb: unknown) => void }).handleFrame.call(client, frame, cbs);
  const agent = (runId: string, stream: string, data?: unknown) =>
    handle({ type: "event", event: "agent", payload: { stream, runId, data } });
  const init = async (answer: Frame, options?: { wantsRecent?: boolean; redraw?: boolean }) => {
    const promise = client.sessionInit("/tmp", KEY, options);
    const req = sent.filter((f) => f["method"] === "session.init").at(-1)!;
    pendingOf(client).get(req["id"] as string)!({ ok: true, sessionKey: KEY, ...answer });
    return promise;
  };
  const sendAndAccept = (runId: string, message = "내 말") => {
    client.sendMessage(message, KEY);
    const req = sent.filter((f) => f["method"] === "chat.send").at(-1)!;
    pendingOf(client).get(req["id"] as string)!({ runId, status: "accepted" });
  };
  /** 남의 run r 을 보는 중으로 만든다. */
  const watchForeign = (runId: string) => {
    agent(runId, "run.started", { phase: "started", input: "텔레그램 질문", channel: "telegram" });
    agent(runId, "chunk", { delta: "a" });
  };
  /** 놓은 뒤 그 run 의 나머지가 와도 화면에 닿지 않는지. */
  const expectRestDropped = (runId: string) => {
    cbs.onChunk.mockClear();
    cbs.onToolStart.mockClear();
    cbs.onRunEnd.mockClear();
    agent(runId, "chunk", { delta: "b" });
    agent(runId, "tool.start", { toolUseId: "t1", toolName: "bash", args: {} });
    agent(runId, "run.completed", COMPLETE);
    expect(cbs.onChunk).not.toHaveBeenCalled();
    expect(cbs.onToolStart).not.toHaveBeenCalled();
    expect(cbs.onRunEnd).not.toHaveBeenCalled();
  };
  return { client, cbs, agent, handle, init, sendAndAccept, watchForeign, expectRestDropped };
}

describe("WsReplClient — 대화 기준 실행 이벤트 (T-950)", () => {
  it("C2 남의 run.started 의 channel 을 onForeignRunStart 세 번째 인자로 넘긴다 — 없으면 undefined", () => {
    const { cbs, agent } = setup();
    agent("tg", "run.started", { phase: "started", input: "질문", channel: "telegram" });
    expect(cbs.onForeignRunStart).toHaveBeenCalledWith("tg", "질문", "telegram");
    agent("tg", "run.completed", COMPLETE);

    agent("other", "run.started", { phase: "started", input: "옆 창" });
    expect(cbs.onForeignRunStart).toHaveBeenLastCalledWith("other", "옆 창", undefined);
  });

  it("C5-① 남의 run 을 보는 중 /clear 하면 그 run 을 놓고 나머지 조각·도구·끝은 화면에 닿지 않는다", () => {
    const { client, cbs, watchForeign, expectRestDropped } = setup();
    watchForeign("tg");

    client.resetSession(KEY);

    expect(cbs.onForeignRunLeft).toHaveBeenCalledWith("tg");
    expectRestDropped("tg");
  });

  it("C5-② 남의 run 을 보는 중 다른 창의 sessionSwitched 를 받으면 그 run 을 놓는다", async () => {
    const { cbs, handle, init, watchForeign, expectRestDropped } = setup();
    await init({});
    watchForeign("tg");

    handle({ type: "event", event: SESSION_SWITCHED_EVENT, payload: { sessionKey: KEY, kind: "cleared" } });

    expect(cbs.onForeignRunLeft).toHaveBeenCalledWith("tg");
    expectRestDropped("tg");
  });

  it("C5-③ 남의 run 을 보는 중 /project 전환의 다시 그리기 session.init 이 오면 그 run 을 놓는다", async () => {
    const { cbs, init, watchForeign, expectRestDropped } = setup();
    watchForeign("tg");

    await init({ recent: [] }, { redraw: true });

    expect(cbs.onForeignRunLeft).toHaveBeenCalledWith("tg");
    expectRestDropped("tg");
  });

  it("C7 내 run 을 보는 중 /clear 는 놓지 않는다 — run.aborted 가 처리된다", () => {
    const { client, cbs, agent, sendAndAccept } = setup();
    sendAndAccept("mine");
    agent("mine", "run.started", { phase: "started", input: "내 말" });

    client.resetSession(KEY);
    agent("mine", "run.aborted", { phase: "aborted" });

    expect(cbs.onForeignRunLeft).not.toHaveBeenCalled();
    expect(cbs.onRunEnd).toHaveBeenCalledWith("mine", "aborted");
  });

  it("C7 다른 키의 sessionSwitched(이 창 것이 아님)는 남의 run 을 놓지 않는다", async () => {
    const { cbs, agent, handle, init, watchForeign } = setup();
    await init({});
    watchForeign("tg");

    handle({ type: "event", event: SESSION_SWITCHED_EVENT, payload: { sessionKey: "project:p1:cli:other", kind: "cleared" } });
    agent("tg", "chunk", { delta: "b" });

    expect(cbs.onForeignRunLeft).not.toHaveBeenCalled();
    expect(cbs.onChunk).toHaveBeenLastCalledWith("b", "ab");
  });

  it("C8 놓은 뒤 새 대화에서 시작한 남의 run 은 정상으로 그려진다(stray 아님)", () => {
    const { client, cbs, agent, watchForeign } = setup();
    watchForeign("r1");
    client.resetSession(KEY);
    cbs.onChunk.mockClear();

    agent("r2", "run.started", { phase: "started", input: "새 질문", channel: "telegram" });
    agent("r2", "chunk", { delta: "x" });
    agent("r2", "run.completed", COMPLETE);

    expect(cbs.onForeignRunStart).toHaveBeenLastCalledWith("r2", "새 질문", "telegram");
    expect(cbs.onChunk).toHaveBeenCalledWith("x", "x");
    expect(cbs.onRunEnd).toHaveBeenCalledWith("r2", "completed", expect.anything());
  });
});

import { describe, it, expect, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import type { AddressInfo } from "node:net";
import { WsReplClient, type WsReplClientCallbacks } from "../../../../src/adapters/channels/cli/ws-repl-client.js";
import { pendingOf } from "./ws-repl-client-harness.js";

/**
 * T-233 — 같은 세션의 모든 창이 모든 run 을 받는다. 클라이언트는 내 run(접수 응답으로 안다)과 남의 run 을 가르고,
 * 화면이 그리는 run 이 있는 동안 다른 run 의 조각을 버린다.
 */

type Frame = Record<string, unknown>;

function setup(withForeign = true) {
  const client = new WsReplClient({ locale: "ko" });
  const sent: Frame[] = [];
  (client as unknown as { sendFrame: (f: unknown) => boolean }).sendFrame = (f) => {
    sent.push(f as Frame);
    return true;
  };
  const cbs = {
    onConnected: vi.fn(),
    onRunStart: vi.fn(),
    onChunk: vi.fn(),
    onToolStart: vi.fn(),
    onToolDone: vi.fn(),
    onRunEnd: vi.fn(),
    onPermissionChallenge: vi.fn(),
    onCompacted: vi.fn(),
    onNotice: vi.fn(),
    onError: vi.fn(),
    onClose: vi.fn(),
    ...(withForeign ? { onForeignRunStart: vi.fn() } : {}),
  };
  (client as unknown as { callbacks: Partial<WsReplClientCallbacks> }).callbacks = cbs;
  const handle = (frame: Frame) =>
    (client as unknown as { handleFrame: (f: Frame, cb: unknown) => void }).handleFrame.call(client, frame, cbs);
  const agent = (runId: string, stream: string, data?: unknown) =>
    handle({ type: "event", event: "agent", payload: { stream, runId, data } });
  /** 이 창이 메시지를 보내고 Gateway 가 runId 로 접수했다. */
  const sendAndAccept = (runId: string, message = "내 말") => {
    client.sendMessage(message, "project:p1:cli:main");
    const req = sent.filter((f) => f["method"] === "chat.send").at(-1)!;
    pendingOf(client).get(req["id"] as string)!({ runId, status: "accepted" });
  };
  return { client, cbs, agent, sendAndAccept };
}

describe("WsReplClient — 같은 세션의 다른 창 run 구분 (T-233)", () => {
  it("C1 내 run 은 onRunStart 로 시작하고 조각·종료가 모두 전달된다", () => {
    const { cbs, agent, sendAndAccept } = setup();
    sendAndAccept("r1");
    agent("r1", "run.started", { phase: "started", input: "내 말" });
    agent("r1", "chunk", { delta: "a" });
    agent("r1", "chunk", { delta: "b" });
    agent("r1", "run.completed", { phase: "complete", attempt: 1, model: "m", sessionTotalInput: 1, sessionTotalOutput: 1 });

    expect(cbs.onRunStart).toHaveBeenCalledTimes(1);
    expect(cbs.onRunStart).toHaveBeenCalledWith("r1");
    expect(cbs.onForeignRunStart).not.toHaveBeenCalled();
    expect(cbs.onChunk.mock.calls).toEqual([["a", "a"], ["b", "ab"]]);
    expect(cbs.onRunEnd).toHaveBeenCalledWith("r1", "completed", expect.anything());
  });

  it("C2 접수 응답 없는 run 은 남의 run — onForeignRunStart(runId, input) 로 알리고 조각·종료를 전달한다", () => {
    const { cbs, agent } = setup();
    agent("r2", "run.started", { phase: "started", input: "남의 말" });
    agent("r2", "chunk", { delta: "x" });
    agent("r2", "run.aborted", { phase: "aborted" });

    expect(cbs.onForeignRunStart).toHaveBeenCalledTimes(1);
    expect(cbs.onForeignRunStart).toHaveBeenCalledWith("r2", "남의 말", undefined);
    expect(cbs.onRunStart).not.toHaveBeenCalled();
    expect(cbs.onChunk).toHaveBeenCalledWith("x", "x");
    expect(cbs.onRunEnd).toHaveBeenCalledWith("r2", "aborted");
  });

  it("C3 r1 을 보는 동안 r2 의 조각·도구·종료·compaction 은 렌더러에 닿지 않는다", () => {
    const { cbs, agent, sendAndAccept } = setup();
    sendAndAccept("r1");
    agent("r1", "run.started", { phase: "started" });
    agent("r1", "chunk", { delta: "mine" });
    agent("r2", "chunk", { delta: "stray" });
    agent("r2", "tool.start", { toolUseId: "t", toolName: "bash" });
    agent("r2", "tool.done", { toolUseId: "t", isError: false });
    agent("r2", "compaction", { trigger: "auto", summary: "s" });
    agent("r2", "run.completed", { phase: "complete", attempt: 1, model: "m", sessionTotalInput: 1, sessionTotalOutput: 1 });
    agent("r1", "chunk", { delta: "!" });

    expect(cbs.onChunk.mock.calls).toEqual([["mine", "mine"], ["!", "mine!"]]);
    expect(cbs.onToolStart).not.toHaveBeenCalled();
    expect(cbs.onToolDone).not.toHaveBeenCalled();
    expect(cbs.onCompacted).not.toHaveBeenCalled();
    expect(cbs.onRunEnd).not.toHaveBeenCalled();
  });

  it("C4 다른 run 을 보는 중이어도 notice 는 전달된다", () => {
    const { cbs, agent, sendAndAccept } = setup();
    sendAndAccept("r1");
    agent("r1", "run.started", { phase: "started" });
    agent("r2", "notice", { kind: "k", message: "알림" });
    expect(cbs.onNotice).toHaveBeenCalledWith("k", "알림", {});
  });

  it("C5 onForeignRunStart 가 없는 렌더러에는 남의 run 도 onRunStart 로 떨어지고 조각이 전달된다", () => {
    const { cbs, agent } = setup(false);
    agent("r2", "run.started", { phase: "started", input: "남의 말" });
    agent("r2", "chunk", { delta: "x" });
    expect(cbs.onRunStart).toHaveBeenCalledWith("r2");
    expect(cbs.onChunk).toHaveBeenCalledWith("x", "x");
  });

  it("C6 보고 있는 run 이 없을 때(run.started 전) 온 조각은 지금처럼 전달된다", () => {
    const { cbs, agent } = setup();
    agent("r1", "chunk", { delta: "early" });
    expect(cbs.onChunk).toHaveBeenCalledWith("early", "early");
  });

  it("C7 남의 run 이 끝난 직후 시작한 내 run 은 내 run 으로 알아보고 조각을 전달한다", () => {
    const { cbs, agent, sendAndAccept } = setup();
    sendAndAccept("r1");
    agent("r2", "run.started", { phase: "started", input: "남의 말" });
    agent("r2", "run.completed", { phase: "complete", attempt: 1, model: "m", sessionTotalInput: 1, sessionTotalOutput: 1 });
    agent("r1", "run.started", { phase: "started", input: "내 말" });
    agent("r1", "chunk", { delta: "y" });

    expect(cbs.onForeignRunStart).toHaveBeenCalledWith("r2", "남의 말", undefined);
    expect(cbs.onRunStart).toHaveBeenCalledWith("r1");
    expect(cbs.onChunk).toHaveBeenCalledWith("y", "y");
  });

  it("C8 내 run 이 끝난 직후 시작한 남의 run 은 onForeignRunStart 로 보고 조각을 전달한다", () => {
    const { cbs, agent, sendAndAccept } = setup();
    sendAndAccept("r1");
    agent("r1", "run.started", { phase: "started" });
    agent("r1", "run.failed", { phase: "error", message: "boom" });
    agent("r2", "run.started", { phase: "started", input: "남의 말" });
    agent("r2", "chunk", { delta: "z" });

    expect(cbs.onForeignRunStart).toHaveBeenCalledWith("r2", "남의 말", undefined);
    expect(cbs.onChunk).toHaveBeenCalledWith("z", "z");
  });

  it("C9 input 이 실린 run.started 는 페이로드 검증 실패로 버려지거나 로그되지 않는다", () => {
    const warn = vi.fn();
    const client = new WsReplClient({ locale: "ko" });
    // 로거는 connect 가 넣는다 — 소켓 없이 검증 실패 로그만 보려고 직접 넣는다.
    (client as unknown as { logger: unknown }).logger = { warn, info: vi.fn(), debug: vi.fn(), error: vi.fn() };
    const onForeignRunStart = vi.fn();
    const cbs = { onRunStart: vi.fn(), onForeignRunStart };
    (client as unknown as { handleFrame: (f: Frame, cb: unknown) => void }).handleFrame.call(
      client,
      { type: "event", event: "agent", payload: { stream: "run.started", runId: "r2", data: { phase: "started", input: "남의 말" } } },
      cbs,
    );
    expect(onForeignRunStart).toHaveBeenCalledWith("r2", "남의 말", undefined);
    expect(warn).not.toHaveBeenCalled();
  });

  it("연결이 끊겨 화면이 닫은 run 의 나머지 이벤트는 다시 붙은 뒤 와도 그리지 않는다 (T-188 D5 유지)", async () => {
    // 첫 Gateway 는 run 시작을 보내고 끊긴다. 같은 포트의 새 Gateway 는 다시 붙은 창에 그 run 의 나머지와 다른 run 을 보낸다.
    const startGateway = (port: number, afterHandshake: Frame[]) =>
      new Promise<WebSocketServer>((resolve) => {
        const wss: WebSocketServer = new WebSocketServer({ port, host: "127.0.0.1" }, () => resolve(wss));
        wss.on("connection", (socket: WebSocket) => {
          socket.on("message", (raw) => {
            const frame = JSON.parse(raw.toString()) as { id: string; method: string };
            if (frame.method !== "connect") return;
            socket.send(JSON.stringify({ type: "res", id: frame.id, ok: true, payload: {} }));
            for (const f of afterHandshake) socket.send(JSON.stringify(f));
          });
        });
      });
    const stop = (wss: WebSocketServer) => {
      for (const c of wss.clients) c.terminate();
      return new Promise<void>((resolve) => wss.close(() => resolve()));
    };
    const agentFrame = (runId: string, stream: string, data: unknown): Frame =>
      ({ type: "event", event: "agent", payload: { stream, runId, data } });

    const first = await startGateway(0, [agentFrame("r1", "run.started", { phase: "started" })]);
    const port = (first.address() as AddressInfo).port;
    const { cbs } = setup();
    const client = new WsReplClient({ locale: "ko" });
    try {
      await client.connect({ url: `ws://127.0.0.1:${port}`, callbacks: cbs as unknown as WsReplClientCallbacks });
      await vi.waitFor(() => expect(cbs.onForeignRunStart).toHaveBeenCalledWith("r1", undefined, undefined));
      await stop(first);
      const second = await startGateway(port, [
        agentFrame("r1", "chunk", { delta: "tail" }),
        agentFrame("r1", "run.completed", { phase: "complete", attempt: 1, model: "m", sessionTotalInput: 1, sessionTotalOutput: 1 }),
        agentFrame("r3", "chunk", { delta: "next" }),
      ]);
      try {
        await vi.waitFor(() => expect(cbs.onChunk).toHaveBeenCalled(), { timeout: 8000 });
        expect(cbs.onChunk.mock.calls).toEqual([["next", "next"]]);
        expect(cbs.onRunEnd).not.toHaveBeenCalled();
      } finally {
        client.close();
        await stop(second);
      }
    } finally {
      client.close();
    }
  }, 15_000);
});

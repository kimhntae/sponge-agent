/**
 * T-1228 — "대화가 바뀐다"는 한 전이(`enterConversation`)다: 키·세대(늦은 압축 답 거르기)·보던 다른 좌석 run 떠나기가
 * 언제나 함께 일어난다. 같은 대화에 대한 `session.init` 답(현재 프로젝트로 `/project use`)은 전이가 아니다.
 * 재연결은 소켓 close 때 전이하고(대기 요청이 이미 모두 끝난 뒤), 재연결 뒤에 보낸 요청은 버리지 않는다.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import type { AddressInfo } from "node:net";
import { WsReplClient, type WsReplClientCallbacks } from "../../../../src/adapters/channels/cli/ws-repl-client.js";
import { SESSION_SWITCHED_EVENT } from "../../../../src/contracts/gateway/session-switched.js";
import { pendingOf } from "./ws-repl-client-harness.js";

type Frame = Record<string, unknown>;
const A = "project:a:cli:main";
const B = "project:b:cli:main";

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
    onCompactFailed: vi.fn(),
    onCompactSkipped: vi.fn(),
    onCompactUnresolved: vi.fn(),
    onSessionReset: vi.fn(),
    onSessionResetFailed: vi.fn(),
    onNotice: vi.fn(),
    onError: vi.fn(),
    onClose: vi.fn(),
  };
  (client as unknown as { callbacks: Partial<WsReplClientCallbacks> }).callbacks = cbs;
  const handle = (frame: Frame) =>
    (client as unknown as { handleFrame: (f: Frame, cb: unknown) => void }).handleFrame.call(client, frame, cbs);
  const agent = (runId: string, stream: string, data?: unknown) =>
    handle({ type: "event", event: "agent", payload: { stream, runId, data } });
  const last = (method: string) => sent.filter((f) => f["method"] === method).at(-1)!;
  const answer = (method: string, payload: unknown) => pendingOf(client).get(last(method)["id"] as string)!(payload);
  /** Sends session.init and puts the gateway's answer in. */
  const init = (key: string | undefined, resolved: string, options?: { wantsRecent?: boolean; redraw?: boolean }) => {
    const promise = client.sessionInit("/tmp", key, options);
    answer("session.init", { ok: true, sessionKey: resolved, ...(options?.redraw ? { recent: [] } : {}) });
    return promise;
  };
  const generation = () => (client as unknown as { resetGeneration: number }).resetGeneration;
  /** Another seat's run on screen. */
  const watchForeignRun = (runId: string) => agent(runId, "run.started", { input: "x", channel: "telegram" });
  return { client, cbs, sent, agent, handle, init, answer, generation, watchForeignRun };
}

describe("WsReplClient.enterConversation (T-1228)", () => {
  it("C-1 /project 전환 직전에 보낸 압축의 늦은 답은 새 대화 화면에 오지 않는다", async () => {
    const t = setup();
    await t.init(undefined, A);
    t.client.compact(A);
    const before = t.generation();
    await t.init(B, B, { redraw: true });
    expect(t.generation()).toBe(before + 1);
    t.answer("sessions.compact", { ok: true, compacted: true, summary: "A 의 요약" });
    expect(t.cbs.onCompacted).not.toHaveBeenCalled();
    expect(t.cbs.onCompactFailed).not.toHaveBeenCalled();
    expect(t.cbs.onCompactSkipped).not.toHaveBeenCalled();
  });

  it("C-1b redraw 없이 다른 키로 가는 답도 전이다", async () => {
    const t = setup();
    await t.init(undefined, A);
    const before = t.generation();
    await t.init(B, B);
    expect(t.generation()).toBe(before + 1);
    expect(t.client.currentSessionKey()).toBe(B);
  });

  it("C-2 같은 대화에 대한 답(같은 키·redraw 아님)은 세대도, 보던 run 도 건드리지 않는다", async () => {
    const t = setup();
    await t.init(undefined, A);
    t.watchForeignRun("r1");
    t.client.compact(A);
    const before = t.generation();
    await t.init(A, A);
    expect(t.generation()).toBe(before);
    expect(t.cbs.onForeignRunLeft).not.toHaveBeenCalled();
    t.answer("sessions.compact", { ok: true, compacted: true, summary: "요약" });
    expect(t.cbs.onCompacted).toHaveBeenCalledWith("요약");
    t.agent("r1", "chunk", { delta: "계속" });
    expect(t.cbs.onChunk).toHaveBeenCalledWith("계속", "계속");
  });

  it("C-2b 같은 키라도 redraw 면 전이 한 번 — 세대 +1, 다른 좌석 run 떠남 1회", async () => {
    const t = setup();
    await t.init(undefined, A);
    t.watchForeignRun("r1");
    const before = t.generation();
    await t.init(A, A, { redraw: true });
    expect(t.generation()).toBe(before + 1);
    expect(t.cbs.onForeignRunLeft).toHaveBeenCalledTimes(1);
    expect(t.cbs.onForeignRunLeft).toHaveBeenCalledWith("r1");
  });

  it("C-2c 첫 접속 답은 키를 정하고 전이한다", async () => {
    const t = setup();
    expect(t.client.currentSessionKey()).toBeUndefined();
    const before = t.generation();
    await t.init(undefined, A, { wantsRecent: true });
    expect(t.client.currentSessionKey()).toBe(A);
    expect(t.generation()).toBe(before + 1);
  });

  it("C-4 session.init 이 거부되거나 답이 없으면 키는 전환 전 값이다", async () => {
    const t = setup();
    await t.init(undefined, A);
    const refused = t.client.sessionInit("/tmp", B, { redraw: true });
    t.answer("session.init", { ok: false, reason: "busy" });
    await expect(refused).rejects.toThrow();
    expect(t.client.currentSessionKey()).toBe(A);

    vi.useFakeTimers();
    try {
      const unanswered = t.client.sessionInit("/tmp", B, { redraw: true });
      const settled = expect(unanswered).rejects.toThrow();
      vi.advanceTimersByTime(30_000);
      await settled;
    } finally {
      vi.useRealTimers();
    }
    expect(t.client.currentSessionKey()).toBe(A);
  });

  it("C-14 /clear — 키·세대·다른 좌석 run 떠나기가 함께", async () => {
    const t = setup();
    await t.init(undefined, A);
    t.watchForeignRun("r1");
    const before = t.generation();
    t.client.resetSession(A);
    expect(t.client.currentSessionKey()).toBe(A);
    expect(t.generation()).toBe(before + 1);
    expect(t.cbs.onForeignRunLeft).toHaveBeenCalledWith("r1");
  });

  it("C-14 /resume 확정 — 이제 다른 좌석 run 도 떠난다", async () => {
    const t = setup();
    await t.init(undefined, A);
    t.watchForeignRun("r1");
    const before = t.generation();
    const resumed = t.client.resumeSession(A, "sid-1");
    t.answer("sessions.resume", { ok: true, messages: [] });
    await expect(resumed).resolves.toEqual({ ok: true, messages: [], newerLines: 0 });
    expect(t.generation()).toBe(before + 1);
    expect(t.cbs.onForeignRunLeft).toHaveBeenCalledWith("r1");
  });

  it("C-14 /resume 거부는 전이가 아니다", async () => {
    const t = setup();
    await t.init(undefined, A);
    const before = t.generation();
    const refused = t.client.resumeSession(A, "sid-1");
    t.answer("sessions.resume", { ok: false, reason: "busy" });
    await refused;
    expect(t.generation()).toBe(before);
  });

  it("C-14 다른 창의 전환(session.switched) — 세대 +1, 다른 좌석 run 떠남", async () => {
    const t = setup();
    await t.init(undefined, A);
    t.watchForeignRun("r1");
    const before = t.generation();
    t.handle({ type: "event", event: SESSION_SWITCHED_EVENT, payload: { sessionKey: A, kind: "cleared" } });
    expect(t.generation()).toBe(before + 1);
    expect(t.cbs.onForeignRunLeft).toHaveBeenCalledWith("r1");
    expect(t.client.currentSessionKey()).toBe(A);
  });
});

describe("WsReplClient.conversationChange — 이 창이 지금 대화에 온 까닭 (T-2190)", () => {
  it("K1 첫 접속은 join, /project 전환은 키가 없던 창이어도 switch 다", async () => {
    const t = setup();
    expect(t.client.conversationChange()).toBeUndefined();
    await t.init(undefined, A, { wantsRecent: true });
    expect(t.client.conversationChange()).toBe("join");
    await t.init(B, B, { redraw: true });
    expect(t.client.conversationChange()).toBe("switch");

    const keyless = setup();
    await keyless.init(undefined, A, { redraw: true });
    expect(keyless.client.conversationChange()).toBe("switch");
  });

  it("K1b 까닭은 지난 대화를 화면에 넘길 때 이미 정해져 있다", async () => {
    const t = setup();
    const seen: unknown[] = [];
    t.cbs.onRecentConversation!.mockImplementation(() => void seen.push(t.client.conversationChange()));
    const joined = t.client.sessionInit("/tmp", undefined, { wantsRecent: true });
    t.answer("session.init", { ok: true, sessionKey: A, recent: [{ role: "user", text: "지난 말", runId: "r0" }] });
    await joined;
    await t.init(B, B, { redraw: true });
    expect(seen).toEqual(["join", "switch"]);
  });

  it("K2 /clear · /resume 확정 · 다른 창의 전환은 저마다의 까닭이다", async () => {
    const t = setup();
    await t.init(undefined, A, { wantsRecent: true });
    t.client.resetSession(A);
    expect(t.client.conversationChange()).toBe("clear");
    const resumed = t.client.resumeSession(A, "sid-1");
    t.answer("sessions.resume", { ok: true, messages: [] });
    await resumed;
    expect(t.client.conversationChange()).toBe("resume");
    t.handle({ type: "event", event: SESSION_SWITCHED_EVENT, payload: { sessionKey: A, kind: "cleared" } });
    expect(t.client.conversationChange()).toBe("elsewhere");
  });
});

// ── 재연결: 실제 ws 서버 ─────────────────────────────────────────────

function startGateway(): Promise<{ wss: WebSocketServer; sockets: WebSocket[] }> {
  const sockets: WebSocket[] = [];
  return new Promise((resolve) => {
    const wss: WebSocketServer = new WebSocketServer({ port: 0, host: "127.0.0.1" }, (): void => resolve({ wss, sockets }));
    wss.on("connection", (socket: WebSocket) => {
      sockets.push(socket);
      socket.on("message", (raw) => {
        const frame = JSON.parse(raw.toString()) as { id: string; method: string; params?: Frame };
        const reply = (payload: unknown) => socket.send(JSON.stringify({ type: "res", id: frame.id, ok: true, payload }));
        if (frame.method === "connect") reply({});
        else if (frame.method === "session.init") reply({ ok: true, sessionKey: frame.params?.["sessionKey"] ?? A });
        else if (frame.method === "sessions.compact") reply({ ok: true, compacted: true, summary: "새 연결의 요약" });
      });
    });
  });
}

let live: { client: WsReplClient; wss: WebSocketServer } | undefined;
afterEach(async () => {
  if (!live) return;
  live.client.close();
  for (const c of live.wss.clients) c.terminate();
  await new Promise<void>((resolve) => live!.wss.close(() => resolve()));
  live = undefined;
});

describe("재연결 (T-1228 C-3)", () => {
  it("C-3 재연결은 close 때 한 번 전이하고, 재연결 뒤 보낸 /compact 답은 적용된다", { timeout: 15_000 }, async () => {
    const { wss, sockets } = await startGateway();
    const port = (wss.address() as AddressInfo).port;
    const onCompacted = vi.fn();
    const onConnected = vi.fn();
    const cbs = {
      onConnected, onRunStart: vi.fn(), onChunk: vi.fn(), onToolStart: vi.fn(), onToolDone: vi.fn(), onRunEnd: vi.fn(),
      onPermissionChallenge: vi.fn(), onError: vi.fn(), onClose: vi.fn(), onNotice: vi.fn(), onCompacted,
      onCompactFailed: vi.fn(), onCompactSkipped: vi.fn(), onCompactUnresolved: vi.fn(),
    } as unknown as WsReplClientCallbacks;
    const client = new WsReplClient({ locale: "ko" });
    live = { client, wss };
    await client.connect({ url: `ws://127.0.0.1:${port}`, callbacks: cbs });
    await client.sessionInit("/tmp", A);
    const generation = () => (client as unknown as { resetGeneration: number }).resetGeneration;
    const before = generation();

    sockets[0]!.terminate();
    await vi.waitFor(() => expect(onConnected).toHaveBeenCalledTimes(2), { timeout: 10_000 });
    expect(generation()).toBe(before + 1);
    expect(client.currentSessionKey()).toBe(A);

    // The re-init answer of the same conversation does not bump again, and a compaction sent after it is applied.
    await client.sessionInit("/tmp", A);
    expect(generation()).toBe(before + 1);
    client.compact(A);
    await vi.waitFor(() => expect(onCompacted).toHaveBeenCalledWith("새 연결의 요약"));
  });

  it("K11 재연결은 첫 접속이 아니고, 지난 대화를 다시 넘기지 않는다 (T-2190)", { timeout: 15_000 }, async () => {
    const { wss, sockets } = await startGateway();
    const port = (wss.address() as AddressInfo).port;
    const onRecentConversation = vi.fn();
    const onConnected = vi.fn();
    const cbs = {
      onConnected, onRecentConversation, onRunStart: vi.fn(), onChunk: vi.fn(), onToolStart: vi.fn(), onToolDone: vi.fn(),
      onRunEnd: vi.fn(), onPermissionChallenge: vi.fn(), onError: vi.fn(), onClose: vi.fn(), onNotice: vi.fn(),
    } as unknown as WsReplClientCallbacks;
    const client = new WsReplClient({ locale: "ko" });
    live = { client, wss };
    await client.connect({ url: `ws://127.0.0.1:${port}`, callbacks: cbs });
    await client.sessionInit("/tmp", undefined, { wantsRecent: true });
    expect(client.conversationChange()).toBe("join");
    const before = onRecentConversation.mock.calls.length;

    sockets[0]!.terminate();
    await vi.waitFor(() => expect(onConnected).toHaveBeenCalledTimes(2), { timeout: 10_000 });
    await client.sessionInit("/tmp", A);
    expect(client.conversationChange()).toBe("reconnect");
    expect(onRecentConversation).toHaveBeenCalledTimes(before);
  });
});

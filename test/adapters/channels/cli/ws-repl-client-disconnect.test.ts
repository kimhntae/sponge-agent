/**
 * 게이트웨이 연결이 끊겼을 때 CLI가 조용히 입력을 버리지 않는다 (2026-09-28 F-10).
 *
 * 실제 `ws` 서버를 띄워 핸드셰이크 → 서버 측 강제 종료 → 재기동 순서로 재현한다.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import type { AddressInfo } from "node:net";
import { WsReplClient, connectErrorOf, type WsReplClientCallbacks } from "../../../../src/adapters/channels/cli/ws-repl-client.js";
import type { StructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { cliText } from "../../../../src/adapters/channels/cli/cli-text.js";

function startGateway(port = 0): Promise<WebSocketServer> {
  return new Promise((resolve) => {
    const wss: WebSocketServer = new WebSocketServer({ port, host: "127.0.0.1" }, (): void => resolve(wss));
    wss.on("connection", (socket: WebSocket) => {
      socket.on("message", (raw) => {
        const frame = JSON.parse(raw.toString()) as { type: string; id: string; method: string };
        if (frame.method === "connect") socket.send(JSON.stringify({ type: "res", id: frame.id, ok: true, payload: {} }));
      });
    });
  });
}

function stop(wss: WebSocketServer): Promise<void> {
  for (const c of wss.clients) c.terminate();
  return new Promise((resolve) => wss.close(() => resolve()));
}

function callbacks() {
  const notices: string[] = [];
  const noticeOptions: unknown[] = [];
  const resetFailures: Array<string | undefined> = [];
  const cbs = {
    onConnected: vi.fn(),
    onRunStart: vi.fn(),
    onChunk: vi.fn(),
    onToolStart: vi.fn(),
    onToolDone: vi.fn(),
    onRunEnd: vi.fn(),
    onPermissionChallenge: vi.fn(),
    onError: vi.fn(),
    onClose: vi.fn(),
    onNotice: (_kind: string, message: string, options?: unknown) => {
      notices.push(message);
      noticeOptions.push(options);
    },
    onSessionResetFailed: (reason?: string) => resetFailures.push(reason),
  } as unknown as WsReplClientCallbacks;
  return { cbs, notices, noticeOptions, resetFailures };
}

let client: WsReplClient | undefined;
let server: WebSocketServer | undefined;
afterEach(async () => {
  client?.close();
  if (server) await stop(server);
  client = undefined;
  server = undefined;
});

describe("WsReplClient — 게이트웨이 연결 끊김", () => {
  it("끊기면 한 번 알리고, 그 사이 보낸 메시지·/clear는 실패로 알린다", async () => {
    server = await startGateway();
    const port = (server.address() as AddressInfo).port;
    const { cbs, notices, noticeOptions, resetFailures } = callbacks();
    client = new WsReplClient({ locale: "ko" });
    await client.connect({ url: `ws://127.0.0.1:${port}`, callbacks: cbs });

    await stop(server);
    server = undefined;
    await vi.waitFor(() => expect(notices.some((n) => n.includes("연결이 끊겼습니다"))).toBe(true));

    client.sendMessage("hello?", "project:daily:cli:main");
    client.resetSession("project:daily:cli:main");

    expect(notices.filter((n) => n.includes("연결이 끊겼습니다"))).toHaveLength(1);
    expect(notices.some((n) => n.includes("메시지를 보내지 못했습니다"))).toBe(true);
    expect(resetFailures).toEqual(["게이트웨이에 연결되어 있지 않습니다"]);
    // S-1 — 연결 알림은 색을 지정하지 않는다(= 경고색 유지). 도구 결과와 대응하는 줄도 없다.
    expect(noticeOptions.length).toBeGreaterThan(0);
    expect(noticeOptions.every((options) => options === undefined)).toBe(true);
  });

  it("T-181 C1 끊긴 연결에서 sendMessage 는 false 를 돌려주고 onNotSent 를 안내보다 먼저 한 번 부른다", async () => {
    server = await startGateway();
    const port = (server.address() as AddressInfo).port;
    const { cbs, notices } = callbacks();
    client = new WsReplClient({ locale: "ko" });
    await client.connect({ url: `ws://127.0.0.1:${port}`, callbacks: cbs });
    await stop(server);
    server = undefined;
    await vi.waitFor(() => expect(notices.some((n) => n.includes("연결이 끊겼습니다"))).toBe(true));

    const order: string[] = [];
    const before = notices.length;
    const sent = client.sendMessage("hello?", "project:daily:cli:main", undefined, () => {
      order.push(`onNotSent(notices+${notices.length - before})`);
    });

    expect(sent).toBe(false);
    expect(order).toEqual(["onNotSent(notices+0)"]);
    expect(notices.slice(before).filter((n) => n.includes("메시지를 보내지 못했습니다"))).toHaveLength(1);
  });

  it("T-2273 C1·C2 대화 키가 없으면 프레임 없이 못 보낸 것으로 끝나고, 키가 있으면 나간다", async () => {
    server = await startGateway();
    const frames: Array<{ method: string; params: { sessionKey?: string } }> = [];
    server.on("connection", (socket) => socket.on("message", (raw) => { frames.push(JSON.parse(String(raw)) as (typeof frames)[number]); }));
    const { cbs, notices } = callbacks();
    client = new WsReplClient({ locale: "ko" });
    const onRejected = vi.fn();
    const attempt = (key: string) => {
      const order: number[] = [];
      const before = notices.length;
      const sent = client!.sendMessage("hello", key, undefined, () => { order.push(notices.length - before); }, onRejected);
      return { sent, order, notices: notices.slice(before) };
    };
    const unsent = { sent: false, order: [0], notices: [expect.stringContaining("메시지를 보내지 못했습니다")] };

    const connecting = client.connect({ url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`, callbacks: cbs });
    expect(attempt("")).toEqual(unsent);
    await connecting;
    expect(attempt("")).toEqual(unsent);
    expect(attempt("project:daily:cli:main")).toEqual({ sent: true, order: [], notices: [] });

    await vi.waitFor(() => expect(frames.filter((f) => f.method === "chat.send")).toHaveLength(1));
    expect(frames.at(-1)!.params.sessionKey).toBe("project:daily:cli:main");
    expect(onRejected).not.toHaveBeenCalled();
  });

  it("T-430 A5 끊긴 연결에서 못 보낸 메시지는 onNotSent 만 부르고 onRejected 는 부르지 않는다", async () => {
    server = await startGateway();
    const port = (server.address() as AddressInfo).port;
    const { cbs, notices } = callbacks();
    client = new WsReplClient({ locale: "ko" });
    await client.connect({ url: `ws://127.0.0.1:${port}`, callbacks: cbs });
    await stop(server);
    server = undefined;
    await vi.waitFor(() => expect(notices.some((n) => n.includes("연결이 끊겼습니다"))).toBe(true));

    const onNotSent = vi.fn();
    const onRejected = vi.fn();
    expect(client.sendMessage("hello?", "project:daily:cli:main", undefined, onNotSent, onRejected)).toBe(false);
    expect(onNotSent).toHaveBeenCalledTimes(1);
    expect(onRejected).not.toHaveBeenCalled();
  });

  it("T-181 C2 열린 연결에서는 true 를 돌려주고 onNotSent·안내가 없다", async () => {
    const frames: string[] = [];
    server = await startGateway();
    server.on("connection", (socket: WebSocket) => socket.on("message", (raw) => frames.push(JSON.parse(raw.toString()).method)));
    const port = (server.address() as AddressInfo).port;
    const { cbs, notices } = callbacks();
    client = new WsReplClient({ locale: "ko" });
    await client.connect({ url: `ws://127.0.0.1:${port}`, callbacks: cbs });

    const onNotSent = vi.fn();
    const sent = client.sendMessage("hello", "project:daily:cli:main", undefined, onNotSent);

    expect(sent).toBe(true);
    await vi.waitFor(() => expect(frames.filter((m) => m === "chat.send")).toHaveLength(1));
    expect(onNotSent).not.toHaveBeenCalled();
    expect(notices.filter((n) => n.includes("보내지 못했습니다"))).toEqual([]);
  });

  it("T-181 C3 onNotSent 없이 끊긴 연결로 보내도 예외 없이 false 와 안내 한 번", async () => {
    server = await startGateway();
    const port = (server.address() as AddressInfo).port;
    const { cbs, notices } = callbacks();
    client = new WsReplClient({ locale: "ko" });
    await client.connect({ url: `ws://127.0.0.1:${port}`, callbacks: cbs });
    await stop(server);
    server = undefined;
    await vi.waitFor(() => expect(notices.some((n) => n.includes("연결이 끊겼습니다"))).toBe(true));

    expect(client.sendMessage("kickoff", "project:daily:cli:main")).toBe(false);
    expect(notices.filter((n) => n.includes("메시지를 보내지 못했습니다"))).toHaveLength(1);
  });

  it("게이트웨이가 다시 뜨면 재연결을 한 번 알린다 — 실패한 시도들이 거짓 경고를 내지 않는다", { timeout: 20_000 }, async () => {
    server = await startGateway();
    const port = (server.address() as AddressInfo).port;
    const { cbs, notices } = callbacks();
    client = new WsReplClient({ locale: "ko" });
    await client.connect({ url: `ws://127.0.0.1:${port}`, callbacks: cbs });

    await stop(server);
    await vi.waitFor(() => expect(notices.length).toBeGreaterThan(0));
    // 재연결 시도가 두 번 이상 실패할 만큼 기다린 뒤 되살린다(지연 1s → 2s).
    await new Promise((r) => setTimeout(r, 3_500));
    server = await startGateway(port);

    await vi.waitFor(() => expect(notices).toContain("게이트웨이에 다시 연결됐습니다."), { timeout: 8_000 });
    // 겹친 재연결 시도의 핸드셰이크가 엉뚱한 소켓으로 가 "보내지 못했습니다"를 내면 안 된다.
    expect(notices.filter((n) => n.includes("보내지 못했습니다"))).toEqual([]);
    expect(notices.filter((n) => n.includes("다시 연결됐습니다"))).toHaveLength(1);
  });
});

// T-476 — CLI 진입점이 connect 에 넘긴 logger 가 재연결 뒤에도 남아 있어야 클라이언트 경고가 cli.log 에 남는다.
describe("WsReplClient — connect 에 넘긴 logger (T-476)", () => {
  function spyLogger() {
    const warns: string[] = [];
    const logger = {
      child: () => logger,
      debug: () => {},
      info: () => {},
      warn: (event: string) => { warns.push(event); },
      error: () => {},
      log: () => {},
      snapshot: () => [],
    } as unknown as StructuredLogger;
    return { logger, warns };
  }
  // A notice event without the payload shape — the client drops it and warns `cli.ws.event_payload_rejected`.
  function sendRejectedEvent(wss: WebSocketServer, runId: string): void {
    const frame = { type: "event", event: "agent", payload: { stream: "notice", runId, data: {} } };
    for (const c of wss.clients) c.send(JSON.stringify(frame));
  }

  it("T-476 재연결 뒤에도 connect 에 넘긴 logger 가 유지된다", { timeout: 20_000 }, async () => {
    server = await startGateway();
    const port = (server.address() as AddressInfo).port;
    const { cbs, notices } = callbacks();
    const { logger, warns } = spyLogger();
    client = new WsReplClient({ locale: "ko" });
    await client.connect({ url: `ws://127.0.0.1:${port}`, callbacks: cbs, logger });

    await stop(server);
    await vi.waitFor(() => expect(notices.some((n) => n.includes("연결이 끊겼습니다"))).toBe(true));
    server = await startGateway(port);
    await vi.waitFor(() => expect(notices).toContain("게이트웨이에 다시 연결됐습니다."), { timeout: 8_000 });

    sendRejectedEvent(server, "r-after-reconnect");
    await vi.waitFor(() => expect(warns).toContain("cli.ws.event_payload_rejected"));
  });

  it("T-476 logger 없이 connect 하면 이전 logger 를 물려받지 않는다", async () => {
    server = await startGateway();
    const port = (server.address() as AddressInfo).port;
    const { logger, warns } = spyLogger();
    client = new WsReplClient({ locale: "ko" });
    await client.connect({ url: `ws://127.0.0.1:${port}`, callbacks: callbacks().cbs, logger });
    await client.connect({ url: `ws://127.0.0.1:${port}`, callbacks: callbacks().cbs });
    sendRejectedEvent(server, "r-no-logger");
    // Give the frame time to arrive; nothing may be logged to the earlier logger.
    await new Promise((r) => setTimeout(r, 200));
    expect(warns).toEqual([]);
  });
});

// 2026-10-13 F-6 — 첫 재연결 뒤 60초가 지나 다시 끊기면 시도 없이 포기했다(포기 시계가 첫 끊김부터 계속 갔다).
describe("WsReplClient — 끊김마다 재연결을 새로 센다", () => {
  it("한 번 재연결한 뒤 한참 지나 다시 끊겨도 포기하지 않고 다시 붙는다", { timeout: 20_000 }, async () => {
    server = await startGateway();
    const port = (server.address() as AddressInfo).port;
    const { cbs, notices } = callbacks();
    client = new WsReplClient({ locale: "ko" });
    await client.connect({ url: `ws://127.0.0.1:${port}`, callbacks: cbs });

    // 첫 번째 끊김 → 재연결
    await stop(server);
    await vi.waitFor(() => expect(notices.some((n) => n.includes("연결이 끊겼습니다"))).toBe(true));
    server = await startGateway(port);
    await vi.waitFor(() => expect(notices.filter((n) => n.includes("다시 연결됐습니다"))).toHaveLength(1), { timeout: 8_000 });

    // 포기 한도(60초)보다 오래 지난 뒤 두 번째 끊김
    const realNow = Date.now;
    const later = vi.spyOn(Date, "now").mockImplementation(() => realNow() + 120_000);
    try {
      await stop(server);
      await vi.waitFor(() => expect(notices.filter((n) => n.includes("연결이 끊겼습니다"))).toHaveLength(2));
      server = await startGateway(port);
      await vi.waitFor(() => expect(notices.filter((n) => n.includes("다시 연결됐습니다"))).toHaveLength(2), { timeout: 8_000 });
    } finally {
      later.mockRestore();
    }
    expect(cbs.onClose).not.toHaveBeenCalled();
  });
});

describe("WsReplClient — 재연결 예약은 하나만", () => {
  it("실패한 시도가 close·catch 양쪽에서 재연결을 요청해도 타이머는 하나다", () => {
    vi.useFakeTimers();
    try {
      const c = new WsReplClient({ locale: "ko" });
      const internals = c as unknown as {
        reconnectMeta: unknown;
        _startReconnect(): void;
      };
      internals.reconnectMeta = { url: "ws://127.0.0.1:1", callbacks: callbacks().cbs, startedAt: 0, attempt: 0 };
      internals._startReconnect(); // close 핸들러
      internals._startReconnect(); // connect()의 catch
      expect(vi.getTimerCount()).toBe(1);
      c.close();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("WsReplClient — 한 번도 붙지 않은 연결 실패 (2026-10-13 F-9)", () => {
  async function freePort(): Promise<number> {
    const wss = await startGateway();
    const port = (wss.address() as AddressInfo).port;
    await stop(wss);
    return port;
  }

  it("게이트웨이가 없으면 connect 가 거부되고, 끊김 안내·재연결·onClose 가 없다", async () => {
    const port = await freePort();
    const { cbs, notices } = callbacks();
    client = new WsReplClient({ locale: "ko" });
    const internals = client as unknown as { reconnectTimer: unknown };

    await expect(client.connect({ url: `ws://localhost:${port}`, callbacks: cbs })).rejects.toThrow(/ECONNREFUSED/);
    await new Promise((r) => setTimeout(r, 50)); // close 이벤트까지 흘려보낸다

    expect(notices).toEqual([]);
    expect(internals.reconnectTimer).toBeNull();
    expect(cbs.onClose).not.toHaveBeenCalled();
  });

  it("핸드셰이크 전에 서버가 끊으면 그 사실로 거부되고 끊김 안내는 없다", async () => {
    server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise((r) => server!.once("listening", r));
    server.on("connection", (socket) => socket.close());
    const port = (server.address() as AddressInfo).port;
    const { cbs, notices } = callbacks();
    client = new WsReplClient({ locale: "ko" });

    await expect(client.connect({ url: `ws://127.0.0.1:${port}`, callbacks: cbs })).rejects.toThrow(/before the handshake/);
    expect(notices).toEqual([]);
    expect(cbs.onClose).not.toHaveBeenCalled();
  });
});

// T-005 — 압축을 기다리는 중에 연결이 끊기면 응답은 오지 않는다. 120초를 기다리지 않고 바로 보류를 푼다.
describe("WsReplClient — 압축 중 끊김", () => {
  function withCompactCallbacks() {
    const base = callbacks();
    const compact = {
      onCompacted: vi.fn(),
      onCompactFailed: vi.fn(),
      onCompactSkipped: vi.fn(),
      onCompactUnresolved: vi.fn(),
    };
    return { ...base, compact, cbs: { ...base.cbs, ...compact } as WsReplClientCallbacks };
  }

  it("CT-4: 압축 중 서버가 끊으면 곧바로 결과 불명(연결 끊김)을 한 번 알리고, 끊김 안내도 한 번 낸다", async () => {
    server = await startGateway();
    const port = (server.address() as AddressInfo).port;
    const { cbs, compact, notices } = withCompactCallbacks();
    client = new WsReplClient({ locale: "ko" });
    await client.connect({ url: `ws://127.0.0.1:${port}`, callbacks: cbs });

    client.compact("project:daily:cli:main");
    await stop(server);
    server = undefined;

    await vi.waitFor(() => expect(compact.onCompactUnresolved).toHaveBeenCalledTimes(1));
    expect(compact.onCompactUnresolved).toHaveBeenCalledWith("응답을 기다리는 중에 게이트웨이 연결이 끊겼습니다");
    expect(compact.onCompactFailed).not.toHaveBeenCalled();
    expect(notices.filter((n) => n.includes("연결이 끊겼습니다"))).toHaveLength(1);
  });

  it("CT-6: 끊김 뒤 재연결은 압축 콜백을 부르지 않는다", { timeout: 20_000 }, async () => {
    server = await startGateway();
    const port = (server.address() as AddressInfo).port;
    const { cbs, compact, notices } = withCompactCallbacks();
    client = new WsReplClient({ locale: "ko" });
    await client.connect({ url: `ws://127.0.0.1:${port}`, callbacks: cbs });

    client.compact("project:daily:cli:main");
    await stop(server);
    await vi.waitFor(() => expect(compact.onCompactUnresolved).toHaveBeenCalledTimes(1));
    server = await startGateway(port);
    await vi.waitFor(() => expect(notices).toContain("게이트웨이에 다시 연결됐습니다."), { timeout: 8_000 });

    expect(compact.onCompactUnresolved).toHaveBeenCalledTimes(1);
    expect(compact.onCompacted).not.toHaveBeenCalled();
    expect(compact.onCompactFailed).not.toHaveBeenCalled();
    expect(compact.onCompactSkipped).not.toHaveBeenCalled();
  });

  it("CT-8: /clear 뒤에 끊기면 옛 압축 몫은 아무것도 알리지 않는다", async () => {
    server = await startGateway();
    const port = (server.address() as AddressInfo).port;
    const { cbs, compact, notices } = withCompactCallbacks();
    client = new WsReplClient({ locale: "ko" });
    await client.connect({ url: `ws://127.0.0.1:${port}`, callbacks: cbs });

    client.compact("project:daily:cli:main");
    client.resetSession("project:daily:cli:main");
    await stop(server);
    server = undefined;
    // The close handler has run once the disconnect notice is out.
    await vi.waitFor(() => expect(notices.some((n) => n.includes("연결이 끊겼습니다"))).toBe(true));

    expect(compact.onCompactUnresolved).not.toHaveBeenCalled();
    expect(compact.onCompactFailed).not.toHaveBeenCalled();
    expect(compact.onCompacted).not.toHaveBeenCalled();
  });

  // T-127 D2: 끊기면 대기 요청 전부를 정리한다(예전 CT-11 "압축 외는 남는다"를 대체).
  it("RW-13: 끊기면 대기 요청 전부가 갈래대로 끝나고, 재연결 뒤 다시 불리지 않는다", { timeout: 20_000 }, async () => {
    server = await startGateway();
    const port = (server.address() as AddressInfo).port;
    const { cbs, compact, notices, resetFailures } = withCompactCallbacks();
    const models = vi.fn();
    const modelSet = vi.fn();
    const mismatch = vi.fn();
    Object.assign(cbs, { onModelsReceived: models, onModelSet: modelSet, onDefaultModelMismatchBlocked: mismatch });
    client = new WsReplClient({ locale: "ko" });
    await client.connect({ url: `ws://127.0.0.1:${port}`, callbacks: cbs });
    const lost = "응답을 기다리는 중에 게이트웨이 연결이 끊겼습니다";

    const settled = (p: Promise<unknown>) => p.then(() => "resolved", (e: unknown) => (e as Error).message);
    const init = settled(client.sessionInit("/p", "project:daily:cli:main"));
    const project = settled(client.projectRequest("skill.list", { sessionKey: "project:daily:cli:main" }));
    const resume = settled(client.resumeSession("project:daily:cli:main", "s-old"));
    client.fetchModels();
    client.setModel("p1");
    client.sendMessage("hi", "project:daily:cli:main");
    client.compact("project:daily:cli:main");
    client.resetSession("project:daily:cli:main");
    await stop(server);

    await expect(init).resolves.toBe(lost);
    await expect(project).resolves.toBe(lost);
    await expect(resume).resolves.toBe(lost);
    expect(resetFailures).toEqual([lost]);
    // The reset came after the compaction, so the compaction belongs to the old session and ends silently (CT-8).
    expect(compact.onCompactUnresolved).not.toHaveBeenCalled();
    expect(models).not.toHaveBeenCalled();
    expect(modelSet).not.toHaveBeenCalled();
    expect(mismatch).not.toHaveBeenCalled();
    // The outage is said once; `/model`'s two waited-on requests each say they got no answer (T-1242).
    expect(notices.filter((n) => n.includes("게이트웨이 연결이 끊겼습니다 —"))).toHaveLength(1);
    expect(notices.filter((n) => n.includes("응답을 받지 못했습니다"))).toEqual([
      cliText("ko").connection.requestUnanswered("models.list", lost),
      cliText("ko").connection.requestUnanswered("model.set", lost),
    ]);
    expect(notices.some((n) => n.includes("보내지 못했습니다"))).toBe(false);

    server = await startGateway(port);
    await vi.waitFor(() => expect(notices).toContain("게이트웨이에 다시 연결됐습니다."), { timeout: 8_000 });
    expect(resetFailures).toHaveLength(1);
    expect(compact.onCompactUnresolved).not.toHaveBeenCalled();
    expect(compact.onCompactFailed).not.toHaveBeenCalled();
    expect(models).not.toHaveBeenCalled();
  });

  it("RW-13b: 끊기면 대기 중인 압축(/clear 없음)은 결과 불명, reset 은 실패로 각각 한 번", async () => {
    server = await startGateway();
    const port = (server.address() as AddressInfo).port;
    const { cbs, compact, resetFailures } = withCompactCallbacks();
    client = new WsReplClient({ locale: "ko" });
    await client.connect({ url: `ws://127.0.0.1:${port}`, callbacks: cbs });
    const lost = "응답을 기다리는 중에 게이트웨이 연결이 끊겼습니다";

    client.resetSession("project:daily:cli:main");
    client.compact("project:daily:cli:main");
    await stop(server);
    server = undefined;

    await vi.waitFor(() => expect(compact.onCompactUnresolved).toHaveBeenCalledTimes(1));
    expect(compact.onCompactUnresolved).toHaveBeenCalledWith(lost);
    expect(resetFailures).toEqual([lost]);
  });
});

// T-188 — 끊기면 진행 중 턴의 끝 이벤트는 오지 않는다. 화면이 턴을 닫도록 끊김 1회에 한 번 알린다.
describe("WsReplClient — 연결 끊김은 진행 중 턴을 닫게 알린다 (T-188)", () => {
  function withOrder() {
    const base = callbacks();
    const order: string[] = [];
    const cbs = {
      ...base.cbs,
      onConnectionLost: vi.fn(() => order.push("connectionLost")),
      onSessionResetFailed: () => order.push("unanswered"),
      onNotice: (_kind: string, message: string) => {
        base.notices.push(message);
        order.push(`notice:${message}`);
      },
    } as unknown as WsReplClientCallbacks & { onConnectionLost: ReturnType<typeof vi.fn> };
    return { cbs, order, notices: base.notices };
  }

  it("CL-12 서버가 끊으면 답 없는 요청 정리 → 끊김 알림(턴·시스템 작업 닫기) → 끊김 안내 순서로 한 번씩", async () => {
    server = await startGateway();
    const port = (server.address() as AddressInfo).port;
    const { cbs, order } = withOrder();
    client = new WsReplClient({ locale: "ko" });
    await client.connect({ url: `ws://127.0.0.1:${port}`, callbacks: cbs });
    client.resetSession("project:daily:cli:main");

    await stop(server);
    server = undefined;
    await vi.waitFor(() => expect(order.some((o) => o.includes("연결이 끊겼습니다"))).toBe(true));

    const lostIndex = order.findIndex((o) => o.includes("연결이 끊겼습니다"));
    expect(order.slice(0, lostIndex + 1)).toEqual(["unanswered", "connectionLost", order[lostIndex]]);
    expect(cbs.onConnectionLost).toHaveBeenCalledTimes(1);
  });

  it("CL-13 재연결 시도가 여러 번 실패해도 끊김 안내는 한 번 (화면은 반복 알림을 무시한다 — CL-22)", { timeout: 15_000 }, async () => {
    server = await startGateway();
    const port = (server.address() as AddressInfo).port;
    const { cbs, notices } = withOrder();
    client = new WsReplClient({ locale: "ko" });
    await client.connect({ url: `ws://127.0.0.1:${port}`, callbacks: cbs });

    await stop(server);
    server = undefined;
    // The first retries come after 1s and 2s; let at least two fail.
    await new Promise((r) => setTimeout(r, 3_500));

    // Every close of a once-connected gateway tells the screen (system jobs reset on each); the notice is per outage.
    expect(cbs.onConnectionLost.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(notices.filter((n) => n.includes("연결이 끊겼습니다"))).toHaveLength(1);
  });

  it("CL-14 한 번도 붙지 않은 연결 실패에는 부르지 않는다", async () => {
    server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise((r) => server!.once("listening", r));
    server.on("connection", (socket) => socket.close());
    const port = (server.address() as AddressInfo).port;
    const { cbs } = withOrder();
    client = new WsReplClient({ locale: "ko" });

    await expect(client.connect({ url: `ws://127.0.0.1:${port}`, callbacks: cbs })).rejects.toThrow(/before the handshake/);
    await new Promise((r) => setTimeout(r, 50));
    expect(cbs.onConnectionLost).not.toHaveBeenCalled();
  });

  it("CL-15 사용자가 close() 로 끝내면 부르지 않는다", async () => {
    server = await startGateway();
    const port = (server.address() as AddressInfo).port;
    const { cbs } = withOrder();
    client = new WsReplClient({ locale: "ko" });
    await client.connect({ url: `ws://127.0.0.1:${port}`, callbacks: cbs });

    client.close();
    await new Promise((r) => setTimeout(r, 100));
    expect(cbs.onConnectionLost).not.toHaveBeenCalled();
  });

  it("CL-15b onConnectionLost 가 없는 콜백이어도 예외 없이 끊김 안내 한 번", async () => {
    server = await startGateway();
    const port = (server.address() as AddressInfo).port;
    const { cbs, notices } = callbacks();
    client = new WsReplClient({ locale: "ko" });
    await client.connect({ url: `ws://127.0.0.1:${port}`, callbacks: cbs });

    await stop(server);
    server = undefined;
    await vi.waitFor(() => expect(notices.filter((n) => n.includes("연결이 끊겼습니다"))).toHaveLength(1));
  });

  it("CL-21 끊기기 전에 보낸 메시지를 재연결 뒤 다시 보내지 않는다", { timeout: 20_000 }, async () => {
    const frames: string[] = [];
    const record = (wss: WebSocketServer) =>
      wss.on("connection", (socket: WebSocket) => socket.on("message", (raw) => frames.push(JSON.parse(raw.toString()).method)));
    server = await startGateway();
    record(server);
    const port = (server.address() as AddressInfo).port;
    const { cbs, notices } = withOrder();
    client = new WsReplClient({ locale: "ko" });
    await client.connect({ url: `ws://127.0.0.1:${port}`, callbacks: cbs });
    client.sendMessage("X", "project:daily:cli:main");
    await vi.waitFor(() => expect(frames.filter((m) => m === "chat.send")).toHaveLength(1));

    await stop(server);
    const beforeRestart = frames.length;
    server = await startGateway(port);
    record(server);
    await vi.waitFor(() => expect(notices).toContain("게이트웨이에 다시 연결됐습니다."), { timeout: 8_000 });
    await new Promise((r) => setTimeout(r, 300));

    expect(frames.filter((m) => m === "chat.send")).toHaveLength(1);
    expect(new Set(frames.slice(beforeRestart))).toEqual(new Set(["connect"]));
  });
});

describe("connectErrorOf", () => {
  it("메시지가 빈 AggregateError 는 안의 원인들로 메시지를 만든다", () => {
    const err = new AggregateError([
      new Error("connect ECONNREFUSED ::1:3999"),
      new Error("connect ECONNREFUSED 127.0.0.1:3999"),
    ]);
    expect(connectErrorOf(err).message).toBe("connect ECONNREFUSED ::1:3999; connect ECONNREFUSED 127.0.0.1:3999");
  });

  it("보통 Error 는 그대로, Error 가 아닌 값은 Error 로 감싼다", () => {
    const err = new Error("boom");
    expect(connectErrorOf(err)).toBe(err);
    expect(connectErrorOf("x").message).toBe("x");
  });
});

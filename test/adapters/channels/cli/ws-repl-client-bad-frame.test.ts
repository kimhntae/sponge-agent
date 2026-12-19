/**
 * JSON 이 아니거나 레코드가 아닌 프레임은 경고 후 그 프레임만 버리고 연결은 유지한다 (T-712 D2).
 *
 * 실제 `ws` 서버를 띄워 깨진 프레임을 섞어 보낸다 — 리스너가 던지면 처리되지 않은 예외로 vitest 가 실패한다.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import type { AddressInfo } from "node:net";
import { WsReplClient, type WsReplClientCallbacks } from "../../../../src/adapters/channels/cli/ws-repl-client.js";
import { makeLogger } from "../../../helpers/logger.js";

/** 접속 직후 `beforeHandshake` 를 먼저 보내고, 그다음 connect 요청에 정상으로 답하는 Gateway. */
function startGateway(beforeHandshake: string[] = []): Promise<WebSocketServer> {
  return new Promise((resolve) => {
    const wss: WebSocketServer = new WebSocketServer({ port: 0, host: "127.0.0.1" }, (): void => resolve(wss));
    wss.on("connection", (socket: WebSocket) => {
      for (const raw of beforeHandshake) socket.send(raw);
      socket.on("message", (data) => {
        const frame = JSON.parse(data.toString()) as { id: string; method: string };
        if (frame.method === "connect") socket.send(JSON.stringify({ type: "res", id: frame.id, ok: true, payload: {} }));
      });
    });
  });
}

function stop(wss: WebSocketServer): Promise<void> {
  for (const c of wss.clients) c.terminate();
  return new Promise((resolve) => wss.close(() => resolve()));
}

function broadcast(wss: WebSocketServer, raw: string): void {
  for (const c of wss.clients) c.send(raw);
}

function callbacks() {
  return {
    onConnected: vi.fn(),
    onRunStart: vi.fn(),
    onChunk: vi.fn(),
    onToolStart: vi.fn(),
    onToolDone: vi.fn(),
    onRunEnd: vi.fn(),
    onPermissionChallenge: vi.fn(),
    onError: vi.fn(),
    onClose: vi.fn(),
    onNotice: vi.fn(),
  } as unknown as WsReplClientCallbacks & { onRunStart: ReturnType<typeof vi.fn>; onClose: ReturnType<typeof vi.fn>; onError: ReturnType<typeof vi.fn> };
}

const runStarted = (runId: string): string =>
  JSON.stringify({ type: "event", event: "agent", payload: { stream: "run.started", runId } });

let client: WsReplClient | undefined;
let server: WebSocketServer | undefined;
afterEach(async () => {
  client?.close();
  if (server) await stop(server);
  client = undefined;
  server = undefined;
});

const url = (wss: WebSocketServer): string => `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`;

describe("WsReplClient — 깨진 프레임 (T-712)", () => {
  it("T712-R1 핸드셰이크 전 JSON 이 아닌 프레임을 버리고, 뒤의 핸드셰이크 응답으로 연결을 마친다", async () => {
    server = await startGateway(["garbage"]);
    const cbs = callbacks();
    client = new WsReplClient({ locale: "ko" });
    await client.connect({ url: url(server), callbacks: cbs });
    expect(cbs.onConnected).toHaveBeenCalledTimes(1);
    expect(cbs.onError).not.toHaveBeenCalled();
    expect(cbs.onClose).not.toHaveBeenCalled();
  });

  it("T712-R2 연결 뒤 레코드가 아닌 프레임은 콜백 없이 버리고, 다음 정상 프레임은 처리한다", async () => {
    server = await startGateway();
    const cbs = callbacks();
    client = new WsReplClient({ locale: "ko" });
    await client.connect({ url: url(server), callbacks: cbs });
    for (const raw of ["null", "[1,2]", '"x"']) broadcast(server, raw);
    broadcast(server, runStarted("r1"));
    await vi.waitFor(() => expect(cbs.onRunStart).toHaveBeenCalledWith("r1"));
    expect(cbs.onRunStart).toHaveBeenCalledTimes(1);
    expect(cbs.onClose).not.toHaveBeenCalled();
  });

  it("T712-R3 버린 프레임마다 cli.ws.frame_rejected 를 reason·length 로만 경고한다 — 본문은 싣지 않는다", async () => {
    server = await startGateway(["garbage"]);
    const cbs = callbacks();
    const logger = makeLogger();
    client = new WsReplClient({ locale: "ko" });
    await client.connect({ url: url(server), callbacks: cbs, logger });
    broadcast(server, "null");
    broadcast(server, runStarted("r1"));
    await vi.waitFor(() => expect(cbs.onRunStart).toHaveBeenCalledWith("r1"));

    const rejected = logger.warn.mock.calls.filter((c) => c[0] === "cli.ws.frame_rejected");
    expect(rejected).toEqual([
      ["cli.ws.frame_rejected", { reason: "not-json", length: "garbage".length }],
      ["cli.ws.frame_rejected", { reason: "not-record", length: "null".length }],
    ]);
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain("garbage");
  });

  it.each([[[1, 2]], ["str"], [5]])("T712-R4 agent payload 가 레코드가 아닌 %j 면 던지지 않고 버린다", async (payload) => {
    server = await startGateway();
    const cbs = callbacks();
    client = new WsReplClient({ locale: "ko" });
    await client.connect({ url: url(server), callbacks: cbs });
    broadcast(server, JSON.stringify({ type: "event", event: "agent", payload }));
    broadcast(server, runStarted("r2"));
    await vi.waitFor(() => expect(cbs.onRunStart).toHaveBeenCalledWith("r2"));
    expect(cbs.onRunStart).toHaveBeenCalledTimes(1);
  });

  it("T712-R5 로거 없이도 깨진 프레임 뒤 연결을 마친다", async () => {
    server = await startGateway(["garbage", "[1]"]);
    const cbs = callbacks();
    client = new WsReplClient({ locale: "ko" });
    await client.connect({ url: url(server), callbacks: cbs });
    expect(cbs.onConnected).toHaveBeenCalledTimes(1);
  });
});

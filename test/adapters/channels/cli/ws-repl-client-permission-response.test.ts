/**
 * CLI 가 승인 질문에 보내는 응답 프레임 (T-1547) — 모양은 contracts 의 `buildPermissionResponse` 한 곳이 정하고,
 * 실제 소켓으로 나가는 JSON 이 Gateway 가 읽는 모양과 같아야 한다.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import type { AddressInfo } from "node:net";
import { WsReplClient, type WsReplClientCallbacks } from "../../../../src/adapters/channels/cli/ws-repl-client.js";
import { parsePermissionResponse } from "../../../../src/contracts/gateway/payloads.js";

/** connect 에는 정상으로 답하고, 그 밖의 프레임은 받은 순서대로 모으는 Gateway. */
function startGateway(received: unknown[]): Promise<WebSocketServer> {
  return new Promise((resolve) => {
    const wss: WebSocketServer = new WebSocketServer({ port: 0, host: "127.0.0.1" }, (): void => resolve(wss));
    wss.on("connection", (socket: WebSocket) => {
      socket.on("message", (data) => {
        const frame = JSON.parse(data.toString()) as { id: string; method?: string };
        if (frame.method === "connect") socket.send(JSON.stringify({ type: "res", id: frame.id, ok: true, payload: {} }));
        else received.push(frame);
      });
    });
  });
}

let client: WsReplClient | undefined;
let server: WebSocketServer | undefined;
afterEach(async () => {
  client?.close();
  if (server) {
    for (const c of server.clients) c.terminate();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
  }
  client = undefined;
  server = undefined;
});

async function connected(received: unknown[]): Promise<WsReplClient> {
  server = await startGateway(received);
  const port = (server.address() as AddressInfo).port;
  client = new WsReplClient({ locale: "ko" });
  const callbacks = {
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
  } as unknown as WsReplClientCallbacks;
  await client.connect({ url: `ws://127.0.0.1:${port}`, callbacks });
  return client;
}

describe("WsReplClient.respondPermission — 보내는 응답 프레임", () => {
  it("C4 deny 는 allowed:false 만 보낸다", async () => {
    const received: unknown[] = [];
    (await connected(received)).respondPermission("p-1", "deny");
    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(received[0]).toEqual({ type: "res", id: "p-1", ok: true, payload: { allowed: false } });
    expect(parsePermissionResponse(received[0])).toEqual({ requestId: "p-1", answer: "deny" });
  });

  it.each([["once"], ["session"]] as const)("C5 %s 는 scope 와 함께 보내고 Gateway 가 같은 답으로 읽는다", async (scope) => {
    const received: unknown[] = [];
    (await connected(received)).respondPermission("p-2", scope);
    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(received[0]).toEqual({ type: "res", id: "p-2", ok: true, payload: { allowed: true, scope } });
    expect(parsePermissionResponse(received[0])).toEqual({ requestId: "p-2", answer: scope });
  });
});

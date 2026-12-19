/**
 * 영어 설정의 연결 안내 — 끊김·재연결·보내지 못함·시간 초과.
 *
 * 한국어 문장과 재연결 판정 자체는 `ws-repl-client-disconnect.test.ts`가 지킨다. 여기는 같은 상황에서
 * 영어 설정이 같은 횟수의 안내를 영어로 내는지 본다.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server, type Socket } from "node:net";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import { cliText } from "../../../../src/adapters/channels/cli/cli-text.js";
import { WsReplClient, type WsReplClientCallbacks } from "../../../../src/adapters/channels/cli/ws-repl-client.js";
import { pendingOf } from "./ws-repl-client-harness.js";
import type { Locale } from "../../../../src/contracts/config/locale.js";
import { HANGUL } from "../../../helpers/copy-leaves.js";

/** `chatSendError` 를 주면 `chat.send` 에 그 오류로 RPC 오류 응답(ok:false)을 돌려준다. */
function startGateway(chatSendError?: { code: string; message: string }): Promise<WebSocketServer> {
  return new Promise((resolve) => {
    const wss: WebSocketServer = new WebSocketServer({ port: 0, host: "127.0.0.1" }, (): void => resolve(wss));
    wss.on("connection", (socket: WebSocket) => {
      socket.on("message", (raw) => {
        const frame = JSON.parse(raw.toString()) as { type: string; id: string; method: string };
        if (frame.method === "connect") socket.send(JSON.stringify({ type: "res", id: frame.id, ok: true, payload: {} }));
        if (frame.method === "chat.send" && chatSendError) {
          socket.send(JSON.stringify({ type: "res", id: frame.id, ok: false, error: chatSendError }));
        }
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
  const resetFailures: Array<string | undefined> = [];
  const skipped: string[] = [];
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
    onNotice: (_kind: string, message: string) => notices.push(message),
    onSessionResetFailed: (reason?: string) => resetFailures.push(reason),
    onCompactSkipped: (reason: string) => skipped.push(reason),
  } as unknown as WsReplClientCallbacks;
  return { cbs, notices, resetFailures, skipped };
}

let client: WsReplClient | undefined;
let server: WebSocketServer | undefined;
let silent: Server | undefined;
const silentSockets: Socket[] = [];
afterEach(async () => {
  client?.close();
  if (server) await stop(server);
  // 열린 소켓이 남아 있으면 close 가 끝나지 않는다.
  for (const socket of silentSockets.splice(0)) socket.destroy();
  if (silent) await new Promise<void>((resolve) => silent!.close(() => resolve()));
  client = undefined;
  server = undefined;
  silent = undefined;
});

/** 끊긴 뒤 메시지·`/clear`·그 밖의 요청을 보냈을 때 나온 안내를 모은다. */
async function disconnectScenario(locale: Locale) {
  server = await startGateway();
  const port = (server.address() as AddressInfo).port;
  const seen = callbacks();
  client = new WsReplClient({ locale });
  await client.connect({ url: `ws://127.0.0.1:${port}`, callbacks: seen.cbs });
  await stop(server);
  server = undefined;
  await vi.waitFor(() => expect(seen.notices.length).toBeGreaterThan(0));
  client.sendMessage("hello?", "project:daily:cli:main");
  client.resetSession("project:daily:cli:main");
  client.fetchModels();
  client.close();
  client = undefined;
  return seen;
}

describe("WsReplClient — 연결 안내의 언어", () => {
  it("L-17 영어 설정은 끊김·보내지 못함을 영어로, 한국어 설정과 같은 횟수로 알린다", async () => {
    const en = await disconnectScenario("en");
    const ko = await disconnectScenario("ko");
    const text = cliText("en").connection;

    expect(en.notices).toEqual([text.lost, text.messageNotSent, text.requestNotSent("models.list")]);
    expect(en.resetFailures).toEqual([text.notConnected]);
    expect([...en.notices, ...en.resetFailures].filter((n) => HANGUL.test(n ?? ""))).toEqual([]);

    expect(ko.notices).toHaveLength(en.notices.length);
    expect(ko.resetFailures).toHaveLength(en.resetFailures.length);
    expect(ko.notices[2]).toBe("게이트웨이에 연결되어 있지 않아 요청(models.list)을 보내지 못했습니다.");
  });

  it("L-17 다시 연결하지 못하면 화면과 stderr 양쪽에 그 언어로 한 번씩 알린다", () => {
    for (const locale of ["en", "ko"] as const) {
      const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      try {
        const seen = callbacks();
        const c = new WsReplClient({ locale });
        const internals = c as unknown as {
          callbacks: WsReplClientCallbacks;
          reconnectMeta: unknown;
          _startReconnect(): void;
        };
        internals.callbacks = seen.cbs;
        // 재연결을 시작한 지 제한 시간이 지난 상태.
        internals.reconnectMeta = { url: "ws://127.0.0.1:1", callbacks: seen.cbs, startedAt: 1, attempt: 9 };
        internals._startReconnect();

        const text = cliText(locale).connection;
        expect(seen.notices).toEqual([text.gaveUp]);
        expect(stderr.mock.calls.map((call) => String(call[0]))).toEqual([`${text.gaveUpStderr}\n`]);
        expect(seen.cbs.onClose).toHaveBeenCalledTimes(1);
        expect(HANGUL.test(`${seen.notices[0]}${String(stderr.mock.calls[0]?.[0])}`)).toBe(locale === "ko");
        c.close();
      } finally {
        stderr.mockRestore();
      }
    }
  });

  it("L-18 연결 시간 초과 오류는 그 언어의 문장이고 주소를 담는다", async () => {
    // 접속은 받되 핸드셰이크에 답하지 않는 서버.
    silent = createServer((socket) => silentSockets.push(socket));
    await new Promise<void>((resolve) => silent!.listen(0, "127.0.0.1", resolve));
    const url = `ws://127.0.0.1:${(silent.address() as AddressInfo).port}`;

    for (const locale of ["en", "ko"] as const) {
      const c = new WsReplClient({ locale });
      const error = await c
        .connect({ url, callbacks: callbacks().cbs, connectTimeoutMs: 50 })
        .then(() => undefined, (err: unknown) => err);
      c.close();
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe(cliText(locale).connection.connectTimeout(url));
      expect(HANGUL.test((error as Error).message)).toBe(locale === "ko");
    }
    expect(cliText("ko").connection.connectTimeout(url)).toBe(`WS 연결 타임아웃: ${url}`);
  });

  it("압축을 건너뛴 이유를 Gateway 가 주지 않으면 그 언어의 기본 이유를 쓴다", () => {
    for (const locale of ["en", "ko"] as const) {
      const seen = callbacks();
      const c = new WsReplClient({ locale });
      const internals = c as unknown as {
        callbacks: WsReplClientCallbacks;
        sendFrame: (frame: unknown) => void;
      };
      internals.callbacks = seen.cbs;
      const sent: Array<{ id: string }> = [];
      internals.sendFrame = (frame) => sent.push(frame as { id: string });

      c.compact("project:main:cli:main");
      pendingOf(c).get(sent[0]!.id)?.({ ok: true, compacted: false });

      expect(seen.skipped).toEqual([cliText(locale).connection.compactNotNeeded]);
      expect(HANGUL.test(seen.skipped[0]!)).toBe(locale === "ko");
      c.close();
    }
    expect(cliText("ko").connection.compactNotNeeded).toBe("컨텍스트가 이미 충분히 작습니다");
  });

  it("T-465 L1 chat.send 의 RPC 오류 응답은 그 언어의 경고로 알리고 Gateway 의 영어 오류 문장은 보이지 않는다", async () => {
    const error = { code: "INVALID_REQUEST", message: "invalid chat.send params: ZZ_DETAIL" };
    for (const locale of ["en", "ko"] as const) {
      server = await startGateway(error);
      const port = (server.address() as AddressInfo).port;
      const seen = callbacks();
      client = new WsReplClient({ locale });
      await client.connect({ url: `ws://127.0.0.1:${port}`, callbacks: seen.cbs });
      const onRejected = vi.fn();
      client.sendMessage("hello", "project:daily:cli:main", undefined, undefined, onRejected);
      await vi.waitFor(() => expect(seen.notices).toHaveLength(1));

      expect(seen.notices).toEqual([cliText(locale).connection.messageFailed]);
      expect(seen.notices[0]).not.toContain("ZZ_DETAIL");
      expect(HANGUL.test(seen.notices[0]!)).toBe(locale === "ko");
      expect(onRejected).toHaveBeenCalledWith("rpc-error");
      client.close();
      client = undefined;
      await stop(server);
      server = undefined;
    }
  });
});

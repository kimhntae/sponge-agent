/**
 * 열린 CLI 창이 붙어 있던 Gateway 가 다른 프로토콜 빌드로 바뀌었을 때 — 재연결 시도가 매번 핸드셰이크에서
 * 거절되고, 첫 끊김부터 약 60초 뒤 재연결을 포기한다 (T-902, 폐기한 TC-DAEMON-63 의 자리).
 *
 * 소켓·프레임은 실제 `ws` 서버로 주고받고, 시계(setTimeout·Date)만 가짜로 돌려 백오프(1·2·4·8·16·30s)를 넘긴다.
 * 거절 프레임은 Gateway 와 같은 계약(`contracts/gateway/protocol-mismatch.ts`)으로 만들고 close(1002) 한다.
 * 창이 끝난 뒤의 버전 차이 안내 줄(`sponge gateway restart`)은 `chat-run.test.ts` V-92 가 지킨다.
 *
 * 가짜 시계는 이 파일 안에서만 켜고 afterEach 에서 되돌린다 — unit 워커는 파일끼리 공유된다.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import type { AddressInfo } from "node:net";
import { WsReplClient, type WsReplClientCallbacks } from "../../../../src/adapters/channels/cli/ws-repl-client.js";
import { cliText } from "../../../../src/adapters/channels/cli/cli-text.js";
import { DEFAULT_PROTOCOL_VERSION } from "../../../../src/contracts/gateway/frames.js";
import {
  PROTOCOL_MISMATCH_MESSAGE,
  buildProtocolMismatchDetails,
} from "../../../../src/contracts/gateway/protocol-mismatch.js";

const TEXT = cliText("ko").connection;
/** Backoff before each retry; the sixth failure lands past the 60s give-up limit. */
const DELAYS_MS = [1000, 2000, 4000, 8000, 16000, 30000];

type Mode = "accept" | "reject";

/** A gateway whose build can be swapped: `reject` answers every handshake the way another protocol build does. */
async function startGateway(): Promise<{ wss: WebSocketServer; port: number; setMode(m: Mode): void; handshakes(): number }> {
  let mode: Mode = "accept";
  let handshakes = 0;
  const wss = await new Promise<WebSocketServer>((resolve) => {
    const s: WebSocketServer = new WebSocketServer({ port: 0, host: "127.0.0.1" }, (): void => resolve(s));
  });
  wss.on("connection", (socket: WebSocket) => {
    socket.on("message", (raw) => {
      const frame = JSON.parse(raw.toString()) as { id: string; method: string };
      if (frame.method !== "connect") return;
      handshakes += 1;
      if (mode === "accept") {
        socket.send(JSON.stringify({ type: "res", id: frame.id, ok: true, payload: {} }));
        return;
      }
      socket.send(JSON.stringify({
        type: "res",
        id: frame.id,
        ok: false,
        error: {
          code: "INVALID_REQUEST",
          message: PROTOCOL_MISMATCH_MESSAGE,
          details: buildProtocolMismatchDetails(DEFAULT_PROTOCOL_VERSION + 1, { activeRuns: 0, clients: 0 }),
        },
      }));
      socket.close(1002, PROTOCOL_MISMATCH_MESSAGE);
    });
  });
  return {
    wss,
    port: (wss.address() as AddressInfo).port,
    setMode: (m) => { mode = m; },
    handshakes: () => handshakes,
  };
}

function callbacks() {
  const notices: string[] = [];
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
    onConnectionLost: vi.fn(),
    onNotice: (_kind: string, message: string) => { notices.push(message); },
    onSessionResetFailed: vi.fn(),
  };
  return { cbs, asCallbacks: cbs as unknown as WsReplClientCallbacks, notices };
}

let client: WsReplClient | undefined;
let gateway: Awaited<ReturnType<typeof startGateway>> | undefined;
let stderr: { mock: { calls: unknown[][] }; mockRestore(): void } | undefined;

afterEach(async () => {
  client?.close();
  client = undefined;
  vi.useRealTimers();
  stderr?.mockRestore();
  stderr = undefined;
  if (gateway) {
    for (const c of gateway.wss.clients) c.terminate();
    await new Promise<void>((resolve) => gateway!.wss.close(() => resolve()));
    gateway = undefined;
  }
  // G-5 — the fake clock never outlives this file's tests.
  expect(vi.isFakeTimers()).toBe(false);
});

/**
 * An open window whose gateway is swapped for one that refuses its protocol. Returns once the
 * disconnect has been handled (the first retry is scheduled).
 */
async function openWindowThenSwapBuild() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  gateway = await startGateway();
  const seen = callbacks();
  client = new WsReplClient({ locale: "ko" });
  await client.connect({ url: `ws://127.0.0.1:${gateway.port}`, callbacks: seen.asCallbacks });

  gateway.setMode("reject");
  for (const c of gateway.wss.clients) c.terminate();
  await vi.waitFor(() => expect(seen.cbs.onConnectionLost).toHaveBeenCalledTimes(1));
  return seen;
}

/** Lets the next retry fire and waits (on the real clock) until it was refused and its socket closed. */
async function failNextAttempt(seen: ReturnType<typeof callbacks>, delay: number, attempt: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(delay);
  await vi.waitFor(() => expect(gateway!.handshakes()).toBe(1 + attempt));
  // Every close of a once-connected socket reports the loss, after the refusal has been handled.
  await vi.waitFor(() => expect(seen.cbs.onConnectionLost).toHaveBeenCalledTimes(1 + attempt));
}

const stderrLines = () => (stderr?.mock.calls ?? []).map((call) => String(call[0]));

describe("WsReplClient — 다른 프로토콜 빌드로 바뀐 Gateway 에 재연결 (T-902)", () => {
  it("G-1·G-2 거절이 이어지는 동안 끊김 안내는 한 번, 60초 전에는 포기하지 않고 시도마다 핸드셰이크는 하나다", async () => {
    const seen = await openWindowThenSwapBuild();

    for (let i = 0; i < DELAYS_MS.length - 1; i++) {
      await failNextAttempt(seen, DELAYS_MS[i]!, i + 1);
    }
    // 31s into the outage: five refused attempts, one retry pending, nothing given up.
    expect(gateway!.handshakes()).toBe(1 + 5);
    expect(seen.notices).toEqual([TEXT.lost]);
    expect(stderrLines()).toEqual([]);
    expect(seen.cbs.onClose).not.toHaveBeenCalled();

    // The sixth retry waits the full 30s — none goes out just before it.
    await vi.advanceTimersByTimeAsync(DELAYS_MS[5]! - 1);
    expect(gateway!.handshakes()).toBe(1 + 5);
    expect(seen.cbs.onClose).not.toHaveBeenCalled();
  });

  it("G-3·G-4 첫 끊김부터 60초가 지난 시도가 거절되면 화면·stderr 에 한 번씩 포기를 알리고 창을 닫으며, 더 시도하지 않는다", async () => {
    const seen = await openWindowThenSwapBuild();

    for (let i = 0; i < DELAYS_MS.length - 1; i++) {
      await failNextAttempt(seen, DELAYS_MS[i]!, i + 1);
    }
    // The sixth refusal is past the limit; its socket close comes after the give-up.
    await vi.advanceTimersByTimeAsync(DELAYS_MS[5]!);
    await vi.waitFor(() => expect(gateway!.handshakes()).toBe(1 + DELAYS_MS.length));
    await vi.waitFor(() => expect(seen.cbs.onClose).toHaveBeenCalled());
    // Let the refused socket finish closing, so its close handler has run too.
    await vi.waitFor(() => expect(gateway!.wss.clients.size).toBe(0));
    await new Promise((r) => setImmediate(r));

    expect(seen.notices).toEqual([TEXT.lost, TEXT.gaveUp]);
    expect(stderrLines()).toEqual([`${TEXT.gaveUpStderr}\n`]);
    expect(seen.cbs.onClose).toHaveBeenCalled();

    // Given up: no retry is left, however long the window stays open.
    await vi.advanceTimersByTimeAsync(120_000);
    await new Promise((r) => setImmediate(r));
    expect(gateway!.handshakes()).toBe(1 + DELAYS_MS.length);
    expect(seen.notices).toEqual([TEXT.lost, TEXT.gaveUp]);
    expect(seen.cbs.onConnected).toHaveBeenCalledTimes(1);
  });

  it("T-979 포기한 창의 onClose 는 한 번이다", async () => {
    const seen = await openWindowThenSwapBuild();
    for (let i = 0; i < DELAYS_MS.length - 1; i++) {
      await failNextAttempt(seen, DELAYS_MS[i]!, i + 1);
    }
    await vi.advanceTimersByTimeAsync(DELAYS_MS[5]!);
    await vi.waitFor(() => expect(seen.cbs.onClose).toHaveBeenCalled());
    await vi.waitFor(() => expect(gateway!.wss.clients.size).toBe(0));
    await new Promise((r) => setImmediate(r));
    expect(seen.cbs.onClose).toHaveBeenCalledTimes(1);
  });

  it("대조군 — 거절 몇 번 뒤 같은 빌드가 다시 받으면 포기하지 않고 다시 연결됨을 한 번 알린다", async () => {
    const seen = await openWindowThenSwapBuild();

    await failNextAttempt(seen, DELAYS_MS[0]!, 1);
    await failNextAttempt(seen, DELAYS_MS[1]!, 2);
    gateway!.setMode("accept");
    await vi.advanceTimersByTimeAsync(DELAYS_MS[2]!);
    await vi.waitFor(() => expect(seen.notices).toEqual([TEXT.lost, TEXT.reconnected]));

    expect(stderrLines()).toEqual([]);
    expect(seen.cbs.onClose).not.toHaveBeenCalled();
    expect(seen.cbs.onConnected).toHaveBeenCalledTimes(2);
  });
});

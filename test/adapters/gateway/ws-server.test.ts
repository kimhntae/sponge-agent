import { afterEach, beforeEach, describe, expect, it } from "vitest";
import http from "node:http";
import net from "node:net";
import WebSocket from "ws";
import { InMemoryWsGateway } from "../../../src/adapters/gateway/in-memory-ws-gateway.js";
import { WsServerAdapter } from "../../../src/adapters/gateway/ws-server.js";
import { DEFAULT_PROTOCOL_VERSION } from "../../../src/contracts/gateway/frames.js";
import { createSpongeApp } from "../../helpers/create-app.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";

const testLogger = new InMemoryStructuredLogger();

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function connectParams(overrides: Record<string, unknown> = {}) {
  return {
    minProtocol: DEFAULT_PROTOCOL_VERSION,
    maxProtocol: DEFAULT_PROTOCOL_VERSION,
    client: { id: "test-client", version: "0.1.0", platform: "test", mode: "test" },
    role: "operator",
    caps: [],
    ...overrides,
  };
}

class WsTestClient {
  private ws: WebSocket;
  private readonly received: unknown[] = [];
  private readonly waiters: Array<(frame: unknown) => void> = [];

  constructor(port: number) {
    this.ws = new WebSocket(`ws://127.0.0.1:${port}`);
    this.ws.on("message", (data) => {
      const frame = JSON.parse(data.toString());
      const waiter = this.waiters.shift();
      if (waiter) {
        waiter(frame);
      } else {
        this.received.push(frame);
      }
    });
  }

  waitForOpen(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.ws.readyState === WebSocket.OPEN) {
        resolve();
        return;
      }
      this.ws.once("open", resolve);
      this.ws.once("error", reject);
    });
  }

  waitForFrame(): Promise<unknown> {
    if (this.received.length > 0) {
      return Promise.resolve(this.received.shift()!);
    }
    return new Promise((resolve) => {
      this.waiters.push(resolve);
    });
  }

  waitForClose(): Promise<{ code: number; reason: string }> {
    return new Promise((resolve) => {
      this.ws.once("close", (code, reason) => resolve({ code, reason: reason.toString() }));
    });
  }

  send(frame: unknown): void {
    this.ws.send(JSON.stringify(frame));
  }

  sendRequest(id: string, method: string, params: Record<string, unknown> = {}): void {
    this.send({ type: "req", id, method, params });
  }

  close(): void {
    this.ws.close();
  }

  drain(): unknown[] {
    return this.received.splice(0);
  }
}

// ---------------------------------------------------------------------------
// Setup / teardown
// ---------------------------------------------------------------------------

let gateway: InMemoryWsGateway;
let adapter: WsServerAdapter;

beforeEach(async () => {
  const app = createSpongeApp();
  gateway = new InMemoryWsGateway({ locale: "ko", logger: testLogger, runtime: app.runtime, agentService: app.agentService });
  adapter = new WsServerAdapter({ gateway, port: 0 }); // port 0 = OS picks free port
  await adapter.whenListening(); // 명시적 host 바인딩 완료 대기 (port 조회 전)
});

afterEach(async () => {
  await adapter.close();
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("WsServerAdapter", () => {
  it("연결 시 즉시 connect.challenge 전송", async () => {
    const client = new WsTestClient(adapter.port);
    await client.waitForOpen();

    const challenge = await client.waitForFrame();
    const c = challenge as Record<string, unknown>;
    expect(c["type"]).toBe("event");
    expect(c["event"]).toBe("connect.challenge");
    expect(typeof (c["payload"] as Record<string, unknown>)["nonce"]).toBe("string");

    client.close();
  });

  it("핸드셰이크 완료 후 hello-ok 반환", async () => {
    const client = new WsTestClient(adapter.port);
    await client.waitForOpen();
    await client.waitForFrame(); // consume challenge

    client.sendRequest("connect-1", "connect", connectParams());
    const res = await client.waitForFrame() as Record<string, unknown>;

    expect(res["ok"]).toBe(true);
    const payload = res["payload"] as Record<string, unknown>;
    expect(payload["type"]).toBe("hello-ok");
    expect((payload["features"] as Record<string, unknown[]>)["methods"]).toContain("agent");

    client.close();
  });

  it("첫 번째 프레임이 connect 아니면 연결 닫음", async () => {
    const client = new WsTestClient(adapter.port);
    await client.waitForOpen();
    await client.waitForFrame(); // consume challenge

    client.sendRequest("bad-1", "agent", { message: "hello" });
    const res = await client.waitForFrame() as Record<string, unknown>;

    expect(res["ok"]).toBe(false);
    expect(((res["error"] as Record<string, unknown>))["code"]).toBe("INVALID_REQUEST");

    const { code } = await client.waitForClose();
    expect(code).toBe(1008);
  });

  it("JSON 아닌 메시지 거부 후 연결 닫음", async () => {
    const client = new WsTestClient(adapter.port);
    await client.waitForOpen();
    await client.waitForFrame(); // consume challenge

    (client as unknown as { ws: WebSocket }).ws.send("not-json");

    const { code } = await client.waitForClose();
    expect(code).toBe(1008);
  });

  it("연결 후 요청 처리 (system.ping)", async () => {
    const client = new WsTestClient(adapter.port);
    await client.waitForOpen();
    await client.waitForFrame(); // consume challenge

    client.sendRequest("connect-1", "connect", connectParams());
    await client.waitForFrame(); // consume hello-ok

    client.sendRequest("ping-1", "system.ping");
    const res = await client.waitForFrame() as Record<string, unknown>;

    expect(res["ok"]).toBe(true);
    expect(res["id"]).toBe("ping-1");
    expect(((res["payload"] as Record<string, unknown>))["pong"]).toBe(true);

    client.close();
  });

  it("연결된 모든 클라이언트에 agent 이벤트 브로드캐스트", async () => {
    const c1 = new WsTestClient(adapter.port);
    const c2 = new WsTestClient(adapter.port);
    await c1.waitForOpen();
    await c2.waitForOpen();

    // Handshake both clients
    await c1.waitForFrame(); // challenge
    c1.sendRequest("connect-1", "connect", connectParams());
    await c1.waitForFrame(); // hello-ok

    await c2.waitForFrame(); // challenge
    c2.sendRequest("connect-1", "connect", connectParams());
    await c2.waitForFrame(); // hello-ok

    // Trigger a broadcast
    gateway.broadcast("agent", { runId: "test-run", status: "started" });

    const e1 = await c1.waitForFrame() as Record<string, unknown>;
    const e2 = await c2.waitForFrame() as Record<string, unknown>;

    expect(e1["type"]).toBe("event");
    expect(e1["event"]).toBe("agent");
    expect(e2["type"]).toBe("event");
    expect(e2["event"]).toBe("agent");

    c1.close();
    c2.close();
  });

  it("연결 해제 시 registry에서 연결 제거", async () => {
    const client = new WsTestClient(adapter.port);
    await client.waitForOpen();
    await client.waitForFrame(); // challenge

    client.sendRequest("connect-1", "connect", connectParams());
    await client.waitForFrame(); // hello-ok

    expect(gateway.connections.size).toBe(1);
    client.close();

    // Wait for server to process close
    await new Promise((r) => setTimeout(r, 20));
    expect(gateway.connections.size).toBe(0);
  });

  it("timeout 후 핸드셰이크 안 된 연결 닫음", async () => {
    const fastAdapter = new WsServerAdapter({
      gateway,
      port: 0,
      handshakeTimeoutMs: 50,
    });
    await fastAdapter.whenListening();

    const client = new WsTestClient(fastAdapter.port);
    await client.waitForOpen();
    await client.waitForFrame(); // challenge — but don't send connect

    const { code } = await client.waitForClose();
    expect(code).toBe(1008);

    await fastAdapter.close();
  });
});

// ── HTTP 는 404 · Origin 검사 (T-2091: 대시보드를 걷어 Gateway 는 HTTP 로 아무것도 내주지 않는다) ──────────

describe("WsServerAdapter — HTTP 요청은 모두 404", () => {
  function httpRequest(port: number, urlPath: string, method = "GET", body?: string): Promise<{ status: number; contentType: string; body: string }> {
    return new Promise((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port, path: urlPath, method },
        (res) => {
          let text = "";
          res.on("data", (c) => { text += String(c); });
          res.on("end", () =>
            resolve({
              status: res.statusCode ?? 0,
              contentType: String(res.headers["content-type"] ?? ""),
              body: text,
            }),
          );
        },
      );
      req.on("error", reject);
      if (body !== undefined) req.write(body);
      req.end();
    });
  }

  it("H-1 GET / 는 404 text/plain 이다", async () => {
    const res = await httpRequest(adapter.port, "/");
    expect(res.status).toBe(404);
    expect(res.contentType.startsWith("text/plain")).toBe(true);
  });

  it("H-2 옛 대시보드 경로와 다른 경로도 404 다", async () => {
    for (const p of ["/dashboard.html", "/index.html", "/favicon.ico", "/../package.json", "/etc/passwd", "/any"]) {
      const res = await httpRequest(adapter.port, p);
      expect(res.status, p).toBe(404);
      expect(res.contentType.startsWith("text/plain"), p).toBe(true);
    }
  });

  it("H-3 POST / 와 HEAD / 도 404 다", async () => {
    const post = await httpRequest(adapter.port, "/", "POST", "{\"x\":1}");
    expect(post.status).toBe(404);
    const head = await httpRequest(adapter.port, "/", "HEAD");
    expect(head.status).toBe(404);
    expect(head.body).toBe("");
  });

  /**
   * H-4: ws 에 `{ port }` 를 주면 ws 가 http 서버를 감춰 bind 실패·종료를 우리가 다룰 수 없다.
   * http 서버를 우리가 소유하고 ws 는 업그레이드만 가로채는지 — HTTP 요청 뒤 같은 포트로 WS 가 되는지로 고정한다.
   */
  it("H-4 HTTP 요청 뒤에도 같은 포트로 WS 핸드셰이크가 된다", async () => {
    const res = await httpRequest(adapter.port, "/");
    expect(res.status).toBe(404);

    const client = new WsTestClient(adapter.port);
    await client.waitForOpen();
    const challenge = (await client.waitForFrame()) as Record<string, unknown>;
    expect(challenge["event"]).toBe("connect.challenge");
    client.close();
  });
});

describe("WsServerAdapter — Origin 검사 (Origin 이 있으면 거부)", () => {
  function connectWithOrigin(port: number, origin?: string): Promise<{ closed: boolean; code: number; reason: string; frames: number }> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${String(port)}`, {
        ...(origin === undefined ? {} : { headers: { origin } }),
      });
      let frames = 0;
      const timer = setTimeout(() => { ws.close(); reject(new Error("timeout")); }, 3000);
      ws.on("close", (code: number, reason: Buffer) => {
        clearTimeout(timer);
        resolve({ closed: true, code, reason: reason.toString(), frames });
      });
      ws.on("message", () => {
        // challenge 가 왔다 = 연결이 열렸다.
        frames += 1;
        clearTimeout(timer);
        ws.close();
        resolve({ closed: false, code: 0, reason: "", frames });
      });
      ws.on("error", () => { /* close 가 뒤따른다 */ });
    });
  }

  it("O-1 Origin 없는 연결(CLI)은 challenge 를 받고 핸드셰이크를 마친다", async () => {
    const r = await connectWithOrigin(adapter.port);
    expect(r.closed).toBe(false);

    const client = new WsTestClient(adapter.port);
    await client.waitForOpen();
    const challenge = (await client.waitForFrame()) as Record<string, unknown>;
    expect(challenge["event"]).toBe("connect.challenge");
    client.sendRequest("c1", "connect", connectParams());
    const res = (await client.waitForFrame()) as Record<string, unknown>;
    expect(res["ok"]).toBe(true);
    expect((res["payload"] as Record<string, unknown>)["type"]).toBe("hello-ok");
    client.close();
  });

  /** O-2: 옛 "자기 포트에서 서빙한 대시보드는 허용" 을 뒤집는다 — 서빙하는 페이지가 없어 허용할 브라우저가 없다. */
  it("O-2 자기 포트의 loopback Origin 도 1008 로 거부되고 연결이 등록되지 않는다", async () => {
    const before = gateway.connections.size;
    const r = await connectWithOrigin(adapter.port, `http://127.0.0.1:${String(adapter.port)}`);
    expect(r).toMatchObject({ closed: true, code: 1008, reason: "origin not allowed", frames: 0 });
    expect(gateway.connections.size).toBe(before);
  });

  /**
   * O-3: 사용자가 열어둔 다른 탭의 임의 웹페이지가 이 포트로 접속하는 것을 막는다.
   * **연결을 열기 전에** 거부해야 한다 — 열고 나서 닫으면 게이트웨이 레지스트리에
   * 잠깐이라도 등록되고 그 사이 프레임을 받을 수 있다.
   */
  it("O-3 다른 사이트의 Origin 은 1008 로 거부되고 연결이 등록되지 않는다", async () => {
    const before = gateway.connections.size;
    const r = await connectWithOrigin(adapter.port, "https://evil.example");
    expect(r).toMatchObject({ closed: true, code: 1008, reason: "origin not allowed", frames: 0 });
    expect(gateway.connections.size).toBe(before);
  });
});

// 2026-09-28 F-9 — `ws` 8의 wss.close()는 열린 연결을 닫지 않고 기다린다. CLI가 붙은 채 SIGTERM을 받은
// 게이트웨이가 크론만 멈춘 반쪽 상태로 계속 요청을 받았다. close()가 연결된 클라이언트가 있어도 끝나야 한다.
describe("WsServerAdapter.close — 연결된 클라이언트가 있어도 끝난다 (F-9)", () => {
  it("핸드셰이크한 클라이언트에 1001을 보내고 제한 시간 안에 resolve한다", async () => {
    const own = new WsServerAdapter({ gateway, port: 0 });
    await own.whenListening();
    const client = new WsTestClient(own.port);
    await client.waitForOpen();
    await client.waitForFrame(); // challenge
    client.sendRequest("connect-1", "connect", connectParams());
    await client.waitForFrame(); // hello-ok
    const closed = client.waitForClose();

    const started = Date.now();
    await own.close();
    expect(Date.now() - started).toBeLessThan(2_000);
    expect((await closed).code).toBe(1001);
  });

  it("close 프레임에 답하지 않는 소켓도 유예 뒤 끊고 끝난다", async () => {
    const own = new WsServerAdapter({ gateway, port: 0 });
    await own.whenListening();
    // 날소켓으로 업그레이드만 하고 close 프레임에는 답하지 않는 클라이언트
    const raw = new WebSocket(`ws://127.0.0.1:${own.port}`, { autoPong: false } as never);
    await new Promise((r) => raw.once("open", r));
    (raw as unknown as { _socket: { pause(): void } })._socket.pause();

    const started = Date.now();
    await own.close();
    expect(Date.now() - started).toBeLessThan(2_000);
    raw.terminate();
  });
});

describe("WsServerAdapter — 바인딩 결과 (D5)", () => {
  /** 포트 하나를 먼저 잡아 둔 서버. */
  async function occupy(): Promise<{ port: number; close: () => Promise<void> }> {
    const blocker = net.createServer();
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", () => resolve()));
    const address = blocker.address();
    if (typeof address !== "object" || address === null) throw new Error("no address");
    return { port: address.port, close: () => new Promise<void>((resolve) => blocker.close(() => resolve())) };
  }

  /** 프로세스 수준의 삼켜지지 않은 오류를 모은다. */
  function watchProcess(): { seen: unknown[]; stop: () => void } {
    const seen: unknown[] = [];
    const onError = (error: unknown): void => void seen.push(error);
    process.on("unhandledRejection", onError);
    process.on("uncaughtException", onError);
    return {
      seen,
      stop: () => {
        process.off("unhandledRejection", onError);
        process.off("uncaughtException", onError);
      },
    };
  }

  const turn = () => new Promise<void>((resolve) => setTimeout(resolve, 30));

  it("T-23 W2 빈 포트면 whenListening이 resolve한다", async () => {
    await expect(adapter.whenListening()).resolves.toBeUndefined();
  });

  it("T-24 W2·D5 이미 쓰는 포트면 whenListening이 EADDRINUSE로 reject한다", async () => {
    const taken = await occupy();
    const failing = new WsServerAdapter({ gateway, port: taken.port });
    await expect(failing.whenListening()).rejects.toMatchObject({ code: "EADDRINUSE" });
    await failing.close();
    await taken.close();
  });

  it("T-25 W2 실패를 아무도 기다리지 않아도 unhandledRejection·uncaughtException이 없다", async () => {
    const taken = await occupy();
    const watch = watchProcess();
    const failing = new WsServerAdapter({ gateway, port: taken.port });
    await turn();
    watch.stop();
    expect(watch.seen).toEqual([]);
    await failing.close();
    await taken.close();
  });

  it("T-26 성공·실패 뒤에 여러 번 불러도 같은 결과다", async () => {
    await adapter.whenListening();
    await expect(adapter.whenListening()).resolves.toBeUndefined();

    const taken = await occupy();
    const failing = new WsServerAdapter({ gateway, port: taken.port });
    const early = failing.whenListening(); // 결과가 나오기 전에 부른 것
    await expect(early).rejects.toMatchObject({ code: "EADDRINUSE" });
    const first = await failing.whenListening().catch((error: unknown) => error);
    const second = await failing.whenListening().catch((error: unknown) => error);
    expect(first).toBe(second);
    await failing.close();
    await taken.close();
  });

  it.each(["EACCES", "EADDRNOTAVAIL"])("T-27 %s도 code 그대로 reject한다", async (code) => {
    // 실제로는 낼 수 없는 오류 — 바인딩 전에 서버가 그 오류를 낸 것으로 만든다.
    const original = http.Server.prototype.listen;
    http.Server.prototype.listen = function fakeListen(this: http.Server) {
      setImmediate(() => this.emit("error", Object.assign(new Error(`listen ${code}`), { code })));
      return this;
    } as typeof http.Server.prototype.listen;
    try {
      const failing = new WsServerAdapter({ gateway, port: 0 });
      await expect(failing.whenListening()).rejects.toMatchObject({ code });
      await failing.close();
    } finally {
      http.Server.prototype.listen = original;
    }
  });

  it("T-28 바인딩에 실패한 서버를 close해도 예외가 없다", async () => {
    const taken = await occupy();
    const failing = new WsServerAdapter({ gateway, port: taken.port });
    await failing.whenListening().catch(() => undefined);
    await expect(failing.close()).resolves.toBeUndefined();
    await taken.close();
  });

  /** The http server the adapter owns — `ws` re-emits its `error` on the WebSocketServer. */
  const httpOf = (server: WsServerAdapter): http.Server => (server as unknown as { httpServer: http.Server }).httpServer;

  it("T-26 바인딩 뒤의 서버 오류는 gateway.ws.server_error warn 으로 남고 서버는 계속 받는다", async () => {
    const logger = new InMemoryStructuredLogger();
    const own = new WsServerAdapter({ gateway, port: 0, logger });
    await own.whenListening();
    const watched = watchProcess();
    try {
      httpOf(own).emit("error", new Error("boom after bind"));
      await turn();
      expect(watched.seen).toEqual([]);
    } finally {
      watched.stop();
    }
    const logged = logger.snapshot().filter((e) => e.event === "gateway.ws.server_error");
    expect(logged).toHaveLength(1);
    expect(logged[0]?.level).toBe("warn");
    const client = new WsTestClient(own.port);
    await client.waitForOpen();
    expect(await client.waitForFrame()).toMatchObject({ event: "connect.challenge" });
    client.close();
    await own.close();
  });

  it("T-27 바인드 실패는 whenListening 이 알리므로 server_error 로 한 번 더 남기지 않는다", async () => {
    const taken = await occupy();
    const logger = new InMemoryStructuredLogger();
    const failing = new WsServerAdapter({ gateway, port: taken.port, logger });
    await failing.whenListening().catch(() => undefined);
    await turn();
    expect(logger.snapshot().filter((e) => e.event === "gateway.ws.server_error")).toHaveLength(0);
    await failing.close();
    await taken.close();
  });
});

describe("WsServerAdapter — 조용한 클라이언트의 프레임이 Gateway 에 쌓이지 않는다 (T-539)", () => {
  it("말없이 지켜보는 클라이언트에 이벤트가 계속 가도 서버 연결의 outbox 는 비어 있다", async () => {
    const c = new WsTestClient(adapter.port);
    await c.waitForOpen();
    await c.waitForFrame(); // challenge
    c.sendRequest("connect-1", "connect", connectParams());
    await c.waitForFrame(); // hello-ok

    for (let i = 0; i < 50; i += 1) gateway.broadcast("agent", { runId: "watch", seq: i });
    for (let i = 0; i < 50; i += 1) {
      const frame = (await c.waitForFrame()) as Record<string, unknown>;
      expect(frame["event"]).toBe("agent");
    }

    const conns = [...gateway.connections];
    expect(conns).toHaveLength(1);
    expect(conns[0]?.drainOutbox()).toEqual([]);
    c.close();
  });
});

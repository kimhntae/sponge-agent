import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { GatewayProtocolMismatchError, GatewayRpcTimeoutError, gatewayOneShotRequest } from "../../../../src/adapters/channels/cli/gateway-rpc.js";
import { makeLogger } from "../../../helpers/logger.js";

type Frame = Record<string, unknown>;

/**
 * 핸드셰이크와 요청 하나에 답하는 최소 Gateway. `answer`가 false면 요청에 답하지 않는다.
 * `connectError` 가 있으면 핸드셰이크를 그 오류로 거절한다.
 */
async function fakeGateway(answer = true, connectError?: unknown) {
  const frames: Frame[] = [];
  const sockets: WebSocket[] = [];
  let closed = 0;
  // 닫힌 소켓 수가 목표에 닿기를 기다리는 쪽 — 고정 시간이 아니라 서버의 close 이벤트로 깨운다.
  const closeWaiters: Array<{ count: number; resolve: () => void }> = [];
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  server.on("connection", (socket) => {
    sockets.push(socket);
    socket.on("close", () => {
      closed += 1;
      for (const waiter of closeWaiters.filter((w) => closed >= w.count)) {
        closeWaiters.splice(closeWaiters.indexOf(waiter), 1);
        waiter.resolve();
      }
    });
    socket.on("message", (data) => {
      const frame = JSON.parse(data.toString()) as Frame;
      frames.push(frame);
      if (frame["method"] === "connect") {
        socket.send(
          JSON.stringify(
            connectError === undefined
              ? { type: "res", id: frame["id"], ok: true, payload: {} }
              : { type: "res", id: frame["id"], ok: false, error: connectError },
          ),
        );
      }
      else if (answer) socket.send(JSON.stringify({ type: "res", id: frame["id"], ok: true, payload: { current: "alpha" } }));
    });
  });
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("no address");
  return {
    url: `ws://127.0.0.1:${String(address.port)}`,
    frames,
    closedCount: () => closed,
    /** 서버가 받은 닫힘이 `count` 개가 되면 풀린다. 이미 그만큼 닫혔으면 바로 풀린다. */
    waitClosed: (count: number) =>
      new Promise<void>((resolve) => {
        if (closed >= count) resolve();
        else closeWaiters.push({ count, resolve });
      }),
    stop: () => new Promise<void>((resolve) => {
      for (const socket of sockets) socket.terminate();
      server.close(() => resolve());
    }),
  };
}

describe("gatewayOneShotRequest — 단발 연결 (D7)", () => {
  let gateway: Awaited<ReturnType<typeof fakeGateway>>;

  afterEach(async () => {
    await gateway.stop();
  });

  const modeOf = (frames: Frame[]): unknown => ((frames[0]!["params"] as Frame)["client"] as Frame)["mode"];

  it("T-140 probe로 부르면 핸드셰이크의 mode가 probe이고, 답을 받은 뒤 소켓을 닫는다", async () => {
    gateway = await fakeGateway();
    const payload = await gatewayOneShotRequest(gateway.url, "project.new", { name: "alpha" }, { probe: true });
    expect(payload).toEqual({ current: "alpha" });
    expect(modeOf(gateway.frames)).toBe("probe");
    expect(gateway.frames[1]).toMatchObject({ method: "project.new", params: { name: "alpha" } });
    await gateway.waitClosed(1);
    expect(gateway.closedCount()).toBe(1);
  });

  it("T-140 표시 없이 부르면 mode는 cli다 — 기존 호출의 뜻은 그대로다", async () => {
    gateway = await fakeGateway();
    await gatewayOneShotRequest(gateway.url, "status", {});
    expect(modeOf(gateway.frames)).toBe("cli");
  });

  it("T-140 답이 없어 시간 초과해도 소켓을 닫는다", async () => {
    gateway = await fakeGateway(false);
    // T5·T6 시간 초과는 타입으로 구분한다 — 문장은 화면에 찍는 쪽이 언어에 맞춰 만든다(`sponge project new`).
    const error: unknown = await gatewayOneShotRequest(gateway.url, "status", {}, { timeoutMs: 80, probe: true }).then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(error).toBeInstanceOf(GatewayRpcTimeoutError);
    expect((error as GatewayRpcTimeoutError).method).toBe("status");
    expect((error as GatewayRpcTimeoutError).message).toBe("gateway RPC timed out: status");
    await gateway.waitClosed(1);
    expect(gateway.closedCount()).toBe(1);
  });

  const failureOf = (connectError: unknown): Promise<unknown> =>
    fakeGateway(true, connectError).then((fake) => {
      gateway = fake;
      return gatewayOneShotRequest(fake.url, "status", {}, { probe: true }).then(
        () => undefined,
        (err: unknown) => err,
      );
    });

  it("C3-1 새 모양 불일치 → GatewayProtocolMismatchError 에 번호·활동이 실린다", async () => {
    const error = await failureOf({
      code: "INVALID_REQUEST",
      message: "protocol mismatch",
      details: { expectedProtocol: 2, activity: { activeRuns: 1, clients: 0 } },
    });
    expect(error).toBeInstanceOf(GatewayProtocolMismatchError);
    expect((error as GatewayProtocolMismatchError).gatewayProtocol).toBe(2);
    expect((error as GatewayProtocolMismatchError).activity).toEqual({ activeRuns: 1, clients: 0 });
  });

  it("C3-2 옛 모양 불일치(expectedProtocol 만) → 같은 오류, activity 는 없다", async () => {
    const error = await failureOf({ code: "INVALID_REQUEST", message: "protocol mismatch", details: { expectedProtocol: 2 } });
    expect(error).toBeInstanceOf(GatewayProtocolMismatchError);
    expect((error as GatewayProtocolMismatchError).activity).toBeUndefined();
  });

  it("C3-3 인증 실패 등 다른 핸드셰이크 오류는 불일치가 아니다", async () => {
    const error = await failureOf({ code: "UNAUTHORIZED", message: "unauthorized" });
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(GatewayProtocolMismatchError);
    expect((error as Error).message).toContain("gateway handshake failed");
  });

  it("C3-4 메시지는 맞는데 details 가 모양이 아니면 불일치가 아니다", async () => {
    const error = await failureOf({ code: "INVALID_REQUEST", message: "protocol mismatch", details: { expectedProtocol: "2" } });
    expect(error).not.toBeInstanceOf(GatewayProtocolMismatchError);
  });
});

/**
 * 핸드셰이크는 받아 주고, 요청에는 `reply(id)` 가 돌려준 원문 프레임들을 차례로 보내는 Gateway.
 * 프레임은 문자열 그대로 보낸다 — 객체가 아닌 JSON(`null`·`5`)도 보낼 수 있게.
 */
async function rawGateway(reply: (id: unknown) => string[]) {
  const sockets: WebSocket[] = [];
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  server.on("connection", (socket) => {
    sockets.push(socket);
    socket.on("message", (data) => {
      const frame = JSON.parse(data.toString()) as Frame;
      if (frame["method"] === "connect") {
        socket.send(JSON.stringify({ type: "res", id: frame["id"], ok: true, payload: {} }));
        return;
      }
      for (const raw of reply(frame["id"])) socket.send(raw);
    });
  });
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("no address");
  return {
    url: `ws://127.0.0.1:${String(address.port)}`,
    stop: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.terminate();
        server.close(() => resolve());
      }),
  };
}

describe("T-692 gatewayOneShotRequest — 요청 답 프레임을 단언 없이 읽는다", () => {
  let gateway: Awaited<ReturnType<typeof rawGateway>>;

  afterEach(async () => {
    await gateway.stop();
  });

  const answerWith = async (answer: Frame, before: string[] = []): Promise<unknown> => {
    gateway = await rawGateway((id) => [...before, JSON.stringify({ type: "res", id, ...answer })]);
    return gatewayOneShotRequest(gateway.url, "project.new", {}, { timeoutMs: 2_000 });
  };
  const failureMessage = (answer: Frame): Promise<unknown> =>
    answerWith({ ok: false, ...answer }).then(
      () => "resolved",
      (err: unknown) => (err instanceof Error ? err.message : err),
    );

  it("C1 실패 답의 문자열 message 를 그대로 쓴다", async () => {
    expect(await failureMessage({ error: { code: "X", message: "boom" } })).toBe("boom");
  });

  it("C2 error 가 없는 실패 답은 `<method> failed` 다", async () => {
    expect(await failureMessage({})).toBe("project.new failed");
  });

  it.each([null, "", 0])("C3 falsy error(%j) 도 실패 분기라 폴백이다", async (error) => {
    expect(await failureMessage({ error })).toBe("project.new failed");
  });

  it("C4 문자열이 아닌 message 는 새지 않고 폴백이다", async () => {
    expect(await failureMessage({ error: { message: 42 } })).toBe("project.new failed");
  });

  it.each(["문자열", []])("C4b 객체가 아닌 error(%j) 는 폴백이다", async (error) => {
    expect(await failureMessage({ error })).toBe("project.new failed");
  });

  it("C5 객체 payload 는 그대로 돌려준다", async () => {
    expect(await answerWith({ ok: true, payload: { a: 1, b: "x" } })).toEqual({ a: 1, b: "x" });
  });

  it("C6 payload 가 없으면 빈 객체다", async () => {
    expect(await answerWith({ ok: true })).toEqual({});
  });

  it.each(["str", [1, 2]])("C7 객체가 아닌 payload(%j) 는 빈 객체다", async (payload) => {
    expect(await answerWith({ ok: true, payload })).toEqual({});
  });

  it("C8 객체가 아닌 프레임은 무시하고 뒤따른 답으로 끝난다", async () => {
    const before = ["null", "[]", "5", JSON.stringify("x")];
    expect(await answerWith({ ok: true, payload: {} }, before)).toEqual({});
  });

  it("C9 res 가 아닌 객체 프레임은 무시한다", async () => {
    const before = [JSON.stringify({ type: "event", event: "agent", payload: {} })];
    expect(await answerWith({ ok: true, payload: {} }, before)).toEqual({});
  });
});

describe("T-712 깨진 프레임 — 경고 후 그 프레임만 버리고 답을 기다린다", () => {
  let gateway: Awaited<ReturnType<typeof rawGateway>>;

  afterEach(async () => {
    await gateway.stop();
  });

  const brokenThenAnswer = (id: unknown): string[] => [
    "garbage",
    "[1]",
    JSON.stringify({ type: "res", id, ok: true, payload: {} }),
  ];

  it("T712-G1 JSON 이 아닌·레코드가 아닌 프레임 뒤의 답으로 끝난다", async () => {
    gateway = await rawGateway(brokenThenAnswer);
    expect(await gatewayOneShotRequest(gateway.url, "project.new", {}, { timeoutMs: 2_000 })).toEqual({});
  });

  it("T712-G2 주입한 logger 에 cli.rpc_oneshot.frame_rejected 를 reason·length 로만 남긴다", async () => {
    gateway = await rawGateway(brokenThenAnswer);
    const logger = makeLogger();
    await gatewayOneShotRequest(gateway.url, "project.new", {}, { timeoutMs: 2_000, logger });
    expect(logger.warn.mock.calls).toEqual([
      ["cli.rpc_oneshot.frame_rejected", { reason: "not-json", length: "garbage".length }],
      ["cli.rpc_oneshot.frame_rejected", { reason: "not-record", length: "[1]".length }],
    ]);
  });

  it("T712-G3 logger 없이도 던지지 않고 답으로 끝난다", async () => {
    gateway = await rawGateway(brokenThenAnswer);
    await expect(gatewayOneShotRequest(gateway.url, "project.new", {}, { timeoutMs: 2_000 })).resolves.toEqual({});
  });

  it("T712-G4 깨진 프레임만 오면 기존 시간 초과 오류다", async () => {
    gateway = await rawGateway(() => ["garbage"]);
    await expect(gatewayOneShotRequest(gateway.url, "project.new", {}, { timeoutMs: 300 })).rejects.toBeInstanceOf(GatewayRpcTimeoutError);
  });
});

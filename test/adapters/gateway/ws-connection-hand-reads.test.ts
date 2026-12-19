/**
 * T-1580 — 손 읽기(`as Record`)를 contracts 가드로 바꿔도 동작이 같은지 고정하는 특성화 테스트.
 * 깨진 요청 프레임의 거부 응답 id · 핸들러 오류의 gatewayError 응답 · receive/broadcast/run 이벤트 로그 필드.
 */
import { describe, it, expect } from "vitest";
import { DEFAULT_PROTOCOL_VERSION } from "../../../src/contracts/gateway/frames.js";
import { InMemoryWsConnection } from "../../../src/adapters/gateway/ws-connection.js";
import { ErrorCodes } from "../../../src/contracts/gateway/frames.js";
import { configWriteRefused, gatewayError } from "../../../src/adapters/gateway/handlers/gateway-error.js";
import { createAgentGateway } from "../../helpers/create-app.js";

type Frame = Record<string, unknown>;

function setup() {
  const app = createAgentGateway();
  const conn = new InMemoryWsConnection(app.gateway);
  conn.receive({
    type: "req",
    id: "connect-1",
    method: "connect",
    params: {
      minProtocol: DEFAULT_PROTOCOL_VERSION,
      maxProtocol: DEFAULT_PROTOCOL_VERSION,
      client: { id: "test", version: "1.0.0", platform: "test", mode: "cli" },
    },
  });
  conn.drainOutbox();
  return { ...app, conn };
}

const flush = (): Promise<void> => new Promise((res) => setTimeout(res, 0));

function receiveLogs(logger: ReturnType<typeof setup>["logger"]): Frame[] {
  return logger.snapshot().filter((e) => e.event === "gateway.connection.receive") as Frame[];
}

describe("T-1580 깨진 요청 프레임의 거부 응답 id", () => {
  const cases: Array<[string, unknown, string]> = [
    ["문자열 id 는 그대로", { type: "req", id: "abc" }, "abc"],
    ["숫자 id 는 invalid", { type: "req", id: 123 }, "invalid"],
    ["id 없음은 invalid", { type: "req" }, "invalid"],
    ["배열은 invalid", ["req", "abc"], "invalid"],
    ["null 은 invalid", null, "invalid"],
    ["문자열 프레임은 invalid", "abc", "invalid"],
  ];
  for (const [name, frame, id] of cases) {
    it(name, () => {
      const { conn } = setup();
      conn.receive(frame);
      const [res] = conn.drainOutbox() as Frame[];
      expect(res?.["id"]).toBe(id);
      expect(res?.["ok"]).toBe(false);
      expect((res?.["error"] as Frame)["code"]).toBe(ErrorCodes.INVALID_REQUEST);
    });
  }
});

describe("T-1580 핸들러 오류 응답", () => {
  async function callThrowing(thrown: unknown): Promise<Frame> {
    const { conn, gateway } = setup();
    gateway.methodHandlers.set("system.ping", () => Promise.reject(thrown));
    conn.receive({ type: "req", id: "r1", method: "system.ping", params: {} });
    await flush();
    return (conn.drainOutbox() as Frame[])[0]!;
  }

  it("gatewayError 를 실은 오류는 그 본문이 그대로 응답 error 가 된다", async () => {
    const res = await callThrowing(gatewayError(ErrorCodes.FORBIDDEN, "no"));
    expect(res["error"]).toEqual({ code: ErrorCodes.FORBIDDEN, message: "no" });
  });

  it("T-1729 W1 configWriteRefused 오류는 CONFIG_WRITE_REFUSED 와 사유 문장 그대로 나간다 — UNAVAILABLE 로 덮이지 않는다", async () => {
    const res = await callThrowing(configWriteRefused("저장하지 않았습니다", new Error("cause")));
    expect(res["error"]).toEqual({ code: ErrorCodes.CONFIG_WRITE_REFUSED, message: "저장하지 않았습니다" });
  });

  it("Error 가 아닌 객체도 gatewayError 가 있으면 그대로 실린다", async () => {
    const res = await callThrowing({ gatewayError: { code: "X", message: "m" } });
    expect(res["error"]).toEqual({ code: "X", message: "m" });
  });

  it("gatewayError 가 없는 Error 는 UNAVAILABLE 로 감싼다", async () => {
    const res = await callThrowing(new Error("boom"));
    expect((res["error"] as Frame)["code"]).toBe(ErrorCodes.UNAVAILABLE);
    expect((res["error"] as Frame)["message"]).toBe("boom");
  });

  for (const [name, thrown] of [
    ["falsy gatewayError", { gatewayError: 0 }],
    ["null", null],
    ["문자열", "boom"],
  ] as Array<[string, unknown]>) {
    it(`${name} 를 던지면 UNAVAILABLE`, async () => {
      const res = await callThrowing(thrown);
      expect((res["error"] as Frame)["code"]).toBe(ErrorCodes.UNAVAILABLE);
    });
  }
});

describe("T-1580 receive 로그 필드", () => {
  it("객체 프레임은 method·type 이 실린다", () => {
    const { conn, logger } = setup();
    conn.receive({ type: "req", id: "x", method: "system.ping", params: {} });
    const last = receiveLogs(logger).at(-1)!;
    expect(last["method"]).toBe("system.ping");
    expect(last["type"]).toBe("req");
  });

  for (const [name, frame] of [["null", null], ["문자열", "abc"], ["배열", ["req"]]] as Array<[string, unknown]>) {
    it(`${name} 프레임은 필드 없이 로그되고 예외가 없다`, () => {
      const { conn, logger } = setup();
      expect(() => conn.receive(frame)).not.toThrow();
      const last = receiveLogs(logger).at(-1)!;
      expect(last["method"]).toBeUndefined();
      expect(last["type"]).toBeUndefined();
    });
  }
});

// broadcast 로그는 이벤트 이름 gateway.broadcast 로 찾고, 방송한 이벤트는 필드 wsEvent 에 있다(T-1643 — pushRunEvent 와 같게).
const broadcastLogs = (logger: ReturnType<typeof setup>["logger"]): Frame[] =>
  logger.snapshot().filter((e) => e.event === "gateway.broadcast") as Frame[];

describe("T-1580 broadcast·run 이벤트 로그 필드", () => {
  it("broadcast 는 payload 의 runId 를 로그에 싣는다", () => {
    const { gateway, logger } = setup();
    gateway.broadcast("some.event", { runId: "run-1" });
    const entry = broadcastLogs(logger).at(-1)!;
    expect(entry["runId"]).toBe("run-1");
  });

  it("T-1643 broadcast 로그의 이벤트 이름은 gateway.broadcast 로 남고 방송한 이벤트는 wsEvent 다", () => {
    const { gateway, logger } = setup();
    gateway.broadcast("some.event", { runId: "r1", extra: 1 });
    const entry = broadcastLogs(logger).at(-1)!;
    expect(entry).toMatchObject({ event: "gateway.broadcast", wsEvent: "some.event", runId: "r1" });
    expect(logger.snapshot().filter((e) => e.event === "some.event")).toHaveLength(0);
  });

  for (const [name, payload] of [["undefined", undefined], ["null", null], ["문자열", "x"], ["배열", ["run-1"]]] as Array<[string, unknown]>) {
    it(`broadcast payload 가 ${name} 이면 runId 없이 로그된다`, () => {
      const { gateway, logger } = setup();
      expect(() => gateway.broadcast("some.event", payload)).not.toThrow();
      const entry = broadcastLogs(logger).at(-1)!;
      expect(entry["runId"]).toBeUndefined();
    });
  }

  it("연결이 없는 run 이벤트 로그에 payload 의 sessionKey·stream 이 실린다", () => {
    const { gateway, logger } = setup();
    gateway.pushRunEvent("run-x", "agent:none:main", undefined, "agent", { sessionKey: "sk", stream: "assistant" });
    const entry = logger.snapshot().filter((e) => e.event === "gateway.push.no_conn").at(-1) as Frame;
    expect(entry["sessionKey"]).toBe("sk");
    expect(entry["stream"]).toBe("assistant");
  });

  for (const [name, payload] of [["null", null], ["문자열", "x"], ["배열", ["sk"]]] as Array<[string, unknown]>) {
    it(`run 이벤트 payload 가 ${name} 이면 sessionKey·stream 없이 로그된다`, () => {
      const { gateway, logger } = setup();
      gateway.pushRunEvent("run-x", "agent:none:main", undefined, "agent", payload);
      const entry = logger.snapshot().filter((e) => e.event === "gateway.push.no_conn").at(-1) as Frame;
      expect(entry["sessionKey"]).toBeUndefined();
      expect(entry["stream"]).toBeUndefined();
    });
  }
});

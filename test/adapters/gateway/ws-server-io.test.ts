import { expect, it } from "vitest";
import {
  DEFAULT_PROTOCOL_VERSION,
  InMemoryWsGateway,
} from "../../../src/adapters/gateway/in-memory-ws-gateway.js";
import { createSpongeApp } from "../../helpers/create-app.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";

const testLogger = new InMemoryStructuredLogger();

function makeGatewayStubs() {
  const app = createSpongeApp();
  return { runtime: app.runtime, agentService: app.agentService, logger: testLogger };
}

function connectFrame(overrides: Record<string, unknown> = {}) {
  return {
    type: "req",
    id: "connect-1",
    method: "connect",
    params: {
      minProtocol: DEFAULT_PROTOCOL_VERSION,
      maxProtocol: DEFAULT_PROTOCOL_VERSION,
      client: {
        id: "sponge-test-client",
        version: "0.1.0",
        platform: "test",
        mode: "test",
      },
      role: "operator",
      caps: [],
      ...overrides,
    },
  };
}

it("ws 연결 시 connect.challenge 이벤트 발생", () => {
  const gateway = new InMemoryWsGateway({ ...makeGatewayStubs(), locale: "ko" });
  const conn = gateway.openConnection();

  const frames = conn.drainOutbox();
  expect(frames).toHaveLength(1);
  expect((frames[0] as Record<string, unknown>)["type"]).toBe("event");
  expect((frames[0] as Record<string, unknown>)["event"]).toBe("connect.challenge");
  expect(typeof ((frames[0] as Record<string, unknown>)["payload"] as Record<string, unknown>)["nonce"]).toBe("string");
});

it("첫 번째 프레임은 connect 요청이어야 함", () => {
  const gateway = new InMemoryWsGateway({ ...makeGatewayStubs(), locale: "ko" });
  const conn = gateway.openConnection();
  conn.drainOutbox();

  conn.receive({ type: "req", id: "bad-1", method: "health", params: {} });
  const frames = conn.drainOutbox();

  expect(frames).toHaveLength(1);
  expect((frames[0] as Record<string, unknown>)["ok"]).toBe(false);
  expect(((frames[0] as Record<string, unknown>)["error"] as Record<string, unknown>)["code"]).toBe("INVALID_REQUEST");
  expect(((frames[0] as Record<string, unknown>)["error"] as Record<string, unknown>)["message"]).toMatch(/first request must be connect/);
  expect(conn.isClosed()).toBe(true);
});

it("connect 성공 시 features.methods와 함께 hello-ok 반환 — events(T-590)·snapshot·policy(T-667) 칸은 없다", () => {
  const gateway = new InMemoryWsGateway({ ...makeGatewayStubs(), locale: "ko" });
  const conn = gateway.openConnection();
  conn.drainOutbox();

  conn.receive(connectFrame());
  const frames = conn.drainOutbox();

  expect(frames).toHaveLength(1);
  expect((frames[0] as Record<string, unknown>)["ok"]).toBe(true);
  const payload = (frames[0] as Record<string, unknown>)["payload"] as Record<string, unknown>;
  expect(payload["type"]).toBe("hello-ok");
  expect(payload).not.toHaveProperty("snapshot");
  expect(payload).not.toHaveProperty("policy");
  expect((payload["features"] as Record<string, unknown[]>)["methods"]!.includes("agent")).toBe(true);
  expect((payload["features"] as Record<string, unknown[]>)["methods"]!.includes("agent.wait")).toBe(true);
  expect(payload["features"]).not.toHaveProperty("events");
});

it("핸드셰이크 중 프로토콜 불일치 거부", () => {
  const gateway = new InMemoryWsGateway({ ...makeGatewayStubs(), locale: "ko", protocolVersion: 3 });
  const conn = gateway.openConnection();
  conn.drainOutbox();

  conn.receive(connectFrame({ minProtocol: 1, maxProtocol: 2 }));
  const frames = conn.drainOutbox();

  expect(frames).toHaveLength(1);
  expect((frames[0] as Record<string, unknown>)["ok"]).toBe(false);
  expect(((frames[0] as Record<string, unknown>)["error"] as Record<string, unknown>)["code"]).toBe("INVALID_REQUEST");
  expect(((frames[0] as Record<string, unknown>)["error"] as Record<string, unknown>)["message"]).toMatch(/protocol mismatch/);
  expect(((frames[0] as Record<string, unknown>)["error"] as Record<string, unknown>)["details"]).toMatchObject({ expectedProtocol: 3 });
  expect(conn.isClosed()).toBe(true);
});

it("연결 후 req/res 흐름 동작, 유효하지 않은 프레임 거부", async () => {
  const gateway = new InMemoryWsGateway({ ...makeGatewayStubs(), locale: "ko" });
  const conn = gateway.openConnection();
  conn.drainOutbox();

  conn.receive(connectFrame());
  conn.drainOutbox();

  conn.receive({ foo: "bar" });
  let frames = conn.drainOutbox();
  expect(frames).toHaveLength(1);
  expect((frames[0] as Record<string, unknown>)["ok"]).toBe(false);
  expect((frames[0] as Record<string, unknown>)["id"]).toBe("invalid");
  expect(((frames[0] as Record<string, unknown>)["error"] as Record<string, unknown>)["message"]).toMatch(/invalid request frame/);

  conn.receive({ type: "req", id: "ping-1", method: "system.ping", params: {} });
  await new Promise((resolve) => setTimeout(resolve, 0));
  frames = conn.drainOutbox();

  expect(frames).toHaveLength(1);
  expect((frames[0] as Record<string, unknown>)["ok"]).toBe(true);
  expect((frames[0] as Record<string, unknown>)["id"]).toBe("ping-1");
  expect(((frames[0] as Record<string, unknown>)["payload"] as Record<string, unknown>)["pong"]).toBe(true);
  expect(typeof ((frames[0] as Record<string, unknown>)["payload"] as Record<string, unknown>)["ts"]).toBe("number");
});

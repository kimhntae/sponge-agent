import { describe, it, expect } from "vitest";
import { createAgentGateway } from "../../helpers/create-app.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";

/**
 * T-233 — 같은 세션 키를 연 창 모두가 run 이벤트를 받는다. 이벤트당 창마다 한 번. 연결이 낸 run 만이라는 조건은 T-950 D2 로 사라졌다.
 */
const K = normalizeStoreSessionKey("project:p1:cli:main");
const K2 = normalizeStoreSessionKey("project:p2:cli:main");

type Gateway = ReturnType<typeof createAgentGateway>["gateway"];

function open(gateway: Gateway, sessionKey?: typeof K) {
  const conn = gateway.openConnection();
  conn.connected = true;
  if (sessionKey) conn.attachSession(sessionKey);
  conn.drainOutbox(); // connect.challenge 제거
  return conn;
}

const runEvent = (runId: string, stream: string, sessionKey = K) => ({ runId, sessionKey, stream });
const push = (gateway: Gateway, runId: string, stream: string, sessionKey = K) =>
  gateway.pushRunEvent(runId, sessionKey, undefined, "agent", runEvent(runId, stream, sessionKey));
const streamsOf = (conn: ReturnType<typeof open>) =>
  conn.drainOutbox().map((f) => ((f as { payload: { stream: string } }).payload).stream);

describe("InMemoryWsGateway.pushRunEvent — 세션의 창 모두에 (T-233)", () => {
  it("G1 같은 세션 키의 두 창이 낸 창의 run 이벤트를 같은 순서로 받는다", () => {
    const { gateway } = createAgentGateway();
    const a = open(gateway, K);
    const b = open(gateway, K);
    gateway.registerRun("r1", a.connId);

    for (const stream of ["run.started", "chunk", "run.completed"]) push(gateway, "r1", stream);

    expect(streamsOf(a)).toEqual(["run.started", "chunk", "run.completed"]);
    expect(streamsOf(b)).toEqual(["run.started", "chunk", "run.completed"]);
  });

  it("G2 낸 창이 같은 세션 키를 열었어도 이벤트당 정확히 한 프레임이다", () => {
    const { gateway } = createAgentGateway();
    const a = open(gateway, K);
    const b = open(gateway, K);
    gateway.registerRun("r1", a.connId);

    push(gateway, "r1", "chunk");

    expect(a.drainOutbox()).toHaveLength(1);
    expect(b.drainOutbox()).toHaveLength(1);
  });

  it("G3 연결이 내지 않은 run(Telegram 모양)도 같은 세션 키를 연 창에는 간다 (T-950 D2)", () => {
    const { gateway } = createAgentGateway();
    const a = open(gateway, K);
    const b = open(gateway, K);
    const other = open(gateway, K2);

    push(gateway, "unsubmitted-run", "chunk");

    expect(streamsOf(a)).toEqual(["chunk"]);
    expect(streamsOf(b)).toEqual(["chunk"]);
    expect(other.drainOutbox()).toHaveLength(0);
  });

  it("G4 다른 세션 키의 창과 세션을 기록하지 않은 창은 받지 않는다", () => {
    const { gateway } = createAgentGateway();
    const a = open(gateway, K);
    const c = open(gateway, K2);
    const d = open(gateway);
    gateway.registerRun("r1", a.connId);

    push(gateway, "r1", "chunk");

    expect(c.drainOutbox()).toHaveLength(0);
    expect(d.drainOutbox()).toHaveLength(0);
  });

  it("G5 낸 창의 세션 키가 이벤트의 키와 달라도 낸 창은 받는다", () => {
    const { gateway } = createAgentGateway();
    const a = open(gateway, K2);
    const unrecorded = open(gateway);
    gateway.registerRun("r1", a.connId);
    gateway.registerRun("r2", unrecorded.connId);

    push(gateway, "r1", "chunk");
    push(gateway, "r2", "chunk");

    expect(streamsOf(a)).toEqual(["chunk"]);
    expect(streamsOf(unrecorded)).toEqual(["chunk"]);
  });

  it("G6 run 도중 /project 로 다른 세션에 옮긴 창은 옮긴 뒤부터 받지 않고, 낸 창은 계속 받는다", () => {
    const { gateway } = createAgentGateway();
    const a = open(gateway, K);
    const b = open(gateway, K);
    gateway.registerRun("r1", a.connId);
    push(gateway, "r1", "run.started");

    b.attachSession(K2);
    push(gateway, "r1", "chunk");

    expect(streamsOf(a)).toEqual(["run.started", "chunk"]);
    expect(streamsOf(b)).toEqual(["run.started"]);
  });

  it("G7 run 도중 새로 붙은 창은 붙은 뒤의 이벤트만 받는다", () => {
    const { gateway } = createAgentGateway();
    const a = open(gateway, K);
    gateway.registerRun("r1", a.connId);
    push(gateway, "r1", "run.started");

    const e = open(gateway, K);
    push(gateway, "r1", "chunk");

    expect(streamsOf(e)).toEqual(["chunk"]);
  });

  it("G8 attachSession 만 한 연결도 그 키의 프로젝트 바깥 메시지를 받고, 다른 프로젝트 것은 받지 않는다", () => {
    const { gateway } = createAgentGateway();
    const a = open(gateway, K);

    expect(gateway.pushToProject("p1", "cronResult", { sessionKey: K, text: "x" })).toBe(1);
    expect(gateway.pushToProject("p2", "cronResult", { sessionKey: K2, text: "x" })).toBe(0);
    expect(a.drainOutbox()).toHaveLength(1);
  });

  it("G9 닫힌 창은 건너뛰고 예외가 없다", () => {
    const { gateway } = createAgentGateway();
    const a = open(gateway, K);
    const b = open(gateway, K);
    gateway.registerRun("r1", a.connId);
    b.close(1000, "bye");

    expect(() => push(gateway, "r1", "chunk")).not.toThrow();
    expect(streamsOf(a)).toEqual(["chunk"]);
  });

  it("G10 낸 창이 닫혀도 같은 세션의 다른 창은 받고, 낸 창을 못 찾았다는 warn 은 남는다", () => {
    const { gateway, logger } = createAgentGateway();
    const a = open(gateway, K);
    const b = open(gateway, K);
    gateway.registerRun("r1", a.connId);
    a.close(1006, "lost");

    push(gateway, "r1", "chunk");

    expect(streamsOf(b)).toEqual(["chunk"]);
    const logged = logger.snapshot() as Array<Record<string, unknown>>;
    expect(logged.some((e) => e["event"] === "gateway.pushToConnId.conn-not-found" && e["level"] === "warn" && e["runId"] === "r1")).toBe(true);
  });

  it("G11 run 등록이 풀린 뒤 같은 runId 로 늦게 온 이벤트는 세션의 창에도 가지 않는다", () => {
    const { gateway } = createAgentGateway();
    const a = open(gateway, K);
    const b = open(gateway, K);
    gateway.registerRun("r1", a.connId);
    gateway.unregisterRun("r1");

    push(gateway, "r1", "chunk");

    expect(a.drainOutbox()).toHaveLength(0);
    expect(b.drainOutbox()).toHaveLength(0);
  });
});

describe("InMemoryWsConnection.attachSession (T-233)", () => {
  it("S1 세션 키와 그 키의 프로젝트를 함께 기록한다", () => {
    const { gateway } = createAgentGateway();
    const a = open(gateway, K);
    expect(a.sessionKey).toBe(K);
    expect(a.projectId).toBe("p1");
  });

  it("S2 다시 부르면 두 값 모두 덮어쓴다", () => {
    const { gateway } = createAgentGateway();
    const a = open(gateway, K);
    a.attachSession(K2);
    expect(a.sessionKey).toBe(K2);
    expect(a.projectId).toBe("p2");
  });
});

import { describe, it, expect } from "vitest";
import { createAgentGateway } from "../../helpers/create-app.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { InMemorySessionStore } from "../../helpers/in-memory-session-store.js";

// Each window holds its own session in the project, so run events never reach it by key (T-233 mirror).
let windowSeq = 0;
const windowKey = (projectId: string) => normalizeStoreSessionKey(`project:${projectId}:cli:win${++windowSeq}`);

function open(gateway: ReturnType<typeof createAgentGateway>["gateway"], projectId?: string) {
  const conn = gateway.openConnection();
  conn.connected = true;
  if (projectId) conn.attachSession(windowKey(projectId));
  conn.drainOutbox(); // connect.challenge 제거
  return conn;
}

const events = (conn: ReturnType<typeof open>) =>
  conn.drainOutbox().map((f) => (f as { event: string }).event);

describe("InMemoryWsGateway.pushRunEvent — 폴백 없음 (R1)", () => {
  it("W1 미등록 run(Telegram·크론 대용)의 이벤트는 어느 연결에도 가지 않고 debug 로그만 남는다", () => {
    const { gateway, logger } = createAgentGateway();
    const a = open(gateway, "p1");
    const b = open(gateway, "p1");

    gateway.pushRunEvent("run-tg", "project:p1:tg:1", undefined, "agent", { runId: "run-tg", sessionKey: "project:p1:tg:1", stream: "chunk" });

    expect(a.drainOutbox()).toHaveLength(0);
    expect(b.drainOutbox()).toHaveLength(0);
    const logged = logger.snapshot() as Array<Record<string, unknown>>;
    const entry = logged.find((e) => e["event"] === "gateway.push.no_conn");
    expect(entry).toMatchObject({ level: "debug", runId: "run-tg", sessionKey: "project:p1:tg:1", stream: "chunk" });
  });

  it("W1 등록된 run은 제출한 연결에만 간다 — 같은 프로젝트의 다른 창에도 가지 않는다 (R1-3)", () => {
    const { gateway } = createAgentGateway();
    const a = open(gateway, "p1");
    const b = open(gateway, "p1");
    gateway.registerRun("run-1", a.connId);

    gateway.pushRunEvent("run-1", "project:p1:cli:main", undefined, "agent", { runId: "run-1", stream: "chunk" });

    expect(events(a)).toEqual(["agent"]);
    expect(b.drainOutbox()).toHaveLength(0);
  });

  it("run 종료 이벤트까지 등록된 연결에 도달하고 그 뒤 등록이 해제된다 (R1-5)", () => {
    const { gateway } = createAgentGateway();
    const a = open(gateway, "p1");
    gateway.registerRun("run-1", a.connId);

    gateway.pushRunEvent("run-1", "project:p1:cli:main", undefined, "agent", { runId: "run-1", stream: "run.completed" });
    expect(events(a)).toEqual(["agent"]);

    gateway.unregisterRun("run-1");
    gateway.pushRunEvent("run-1", "project:p1:cli:main", undefined, "agent", { runId: "run-1", stream: "chunk" });
    expect(a.drainOutbox()).toHaveLength(0);
  });

  it("CL-23 T-188 D5 연결이 끊긴 뒤 다시 붙은 창에는 끊기기 전 run 의 이벤트가 가지 않는다", () => {
    const { gateway, logger } = createAgentGateway();
    const a = open(gateway, "p1");
    gateway.registerRun("run-1", a.connId);
    a.close(1006, "lost");
    const b = open(gateway, "p1");
    expect(b.connId).not.toBe(a.connId);

    expect(() => gateway.pushRunEvent("run-1", "project:p1:cli:main", undefined, "agent", { runId: "run-1", stream: "chunk" })).not.toThrow();

    expect(b.drainOutbox()).toHaveLength(0);
    const logged = logger.snapshot() as Array<Record<string, unknown>>;
    expect(logged.some((e) => e["event"] === "gateway.pushToConnId.conn-not-found" && e["runId"] === "run-1")).toBe(true);
  });

  it("연결이 사라진 등록 run은 기존 conn-not-found warn을 유지한다", () => {
    const { gateway, logger } = createAgentGateway();
    gateway.registerRun("run-x", "ghost-conn");
    gateway.pushRunEvent("run-x", "project:p1:cli:main", undefined, "agent", { runId: "run-x" });
    const logged = logger.snapshot() as Array<Record<string, unknown>>;
    expect(logged.some((e) => e["event"] === "gateway.pushToConnId.conn-not-found" && e["level"] === "warn")).toBe(true);
  });
});

describe("InMemoryWsGateway.pushToProject (R2)", () => {
  it("W2 같은 프로젝트를 연 모든 창에만 보내고 보낸 수를 돌려준다 (R2-2·R2-3)", () => {
    const { gateway } = createAgentGateway();
    const a = open(gateway, "p1");
    const b = open(gateway, "p1");
    const c = open(gateway, "p2");
    const unattached = open(gateway);

    const delivered = gateway.pushToProject("p1", "cronResult", { sessionKey: "project:p1:cli:main", text: "x" });

    expect(delivered).toBe(2);
    expect(events(a)).toEqual(["cronResult"]);
    expect(events(b)).toEqual(["cronResult"]);
    expect(c.drainOutbox()).toHaveLength(0);
    expect(unattached.drainOutbox()).toHaveLength(0);
  });

  it("창이 없으면 0 — 호출부가 보관함에 쌓는다", () => {
    const { gateway } = createAgentGateway();
    open(gateway, "p2");
    expect(gateway.pushToProject("p1", "cronResult", { sessionKey: "k", text: "x" })).toBe(0);
  });

  it("프로젝트를 바꿔 attach하면 이후 알림은 새 프로젝트 기준이다 (R2-8)", () => {
    const { gateway } = createAgentGateway();
    const a = open(gateway, "p1");
    a.attachSession(windowKey("p2"));

    expect(gateway.pushToProject("p1", "cronResult", { sessionKey: "k", text: "x" })).toBe(0);
    expect(gateway.pushToProject("p2", "cronResult", { sessionKey: "k", text: "x" })).toBe(1);
  });

  it("끊어진 연결은 세지 않는다", () => {
    const { gateway } = createAgentGateway();
    const a = open(gateway, "p1");
    a.closed = true;
    expect(gateway.pushToProject("p1", "cronResult", { sessionKey: "k", text: "x" })).toBe(0);
  });
});

describe("InMemoryWsGateway — 상주 사유 수집기 전달 (D2)", () => {
  it("U-32 getKeepAliveReasons가 method handler까지 전달돼 status에서 불린다", async () => {
    let calls = 0;
    const { gateway } = createAgentGateway({
      gatewayOptions: {
        sessionStore: new InMemorySessionStore(),
        getKeepAliveReasons: () => {
          calls += 1;
          return [{ kind: "maintenance", jobs: 1 }];
        },
      },
    });
    const result = (await gateway.methodHandlers.get("status")!(undefined)) as Record<string, unknown>;
    expect(calls).toBe(1);
    expect(result["keepAlive"]).toEqual([{ kind: "maintenance", jobs: 1 }]);
    expect(result["pid"]).toBe(process.pid);
  });
});

/**
 * T-422 — Gateway 가 보는 CLI 창: 창 키로 그 창의 프로젝트를 찾고(`windowProject`), 열린 창들의 프로젝트를 모은다
 * (`openProjects`). 살아 있고 세션이 붙은 연결만 센다 — 닫힌 연결·세션 전 연결은 삭제를 막지 않는다.
 */
import { describe, expect, it } from "vitest";
import { createAgentGateway } from "../../helpers/create-app.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";

type Gateway = ReturnType<typeof createAgentGateway>["gateway"];

function open(gateway: Gateway, project?: string, windowKey?: string) {
  const conn = gateway.openConnection();
  conn.connected = true;
  conn.drainOutbox();
  if (project) conn.attachSession(normalizeStoreSessionKey(`project:${project}:cli:main`));
  if (windowKey) conn.attachWindow(windowKey);
  return conn;
}

describe("InMemoryWsGateway — CLI 창 (T-422)", () => {
  it("C5 창 키로 그 연결이 연 프로젝트를 찾고, 열린 프로젝트에 넣는다", () => {
    const { gateway } = createAgentGateway();
    open(gateway, "p", "cli:w-a");
    open(gateway, "q", "cli:w-b");
    expect(gateway.windowProject("cli:w-a")).toBe("p");
    expect(gateway.windowProject("cli:w-b")).toBe("q");
    expect(gateway.windowProject("cli:w-zz")).toBeUndefined();
    expect([...gateway.openProjects()].sort()).toEqual(["p", "q"]);
  });

  it("C6 닫힌 연결은 세지 않는다", () => {
    const { gateway } = createAgentGateway();
    const a = open(gateway, "p", "cli:w-a");
    a.close(1000, "bye");
    expect(gateway.windowProject("cli:w-a")).toBeUndefined();
    expect(gateway.openProjects().has("p")).toBe(false);
  });

  it("C7 핸드셰이크 전·세션 전 연결은 아무것도 더하지 않는다", () => {
    const { gateway } = createAgentGateway();
    const before = gateway.openConnection();
    before.attachSession(normalizeStoreSessionKey("project:p:cli:main"));
    open(gateway, undefined, "cli:w-b");
    expect(gateway.openProjects().size).toBe(0);
    expect(gateway.windowProject("cli:w-b")).toBeUndefined();
  });

  it("C8 창 키 없는 옛 CLI 창도 열린 프로젝트로 센다", () => {
    const { gateway } = createAgentGateway();
    open(gateway, "p");
    expect(gateway.openProjects().has("p")).toBe(true);
  });

  it("요청한 연결은 빼고 센다 — 그 창의 프로젝트는 그 창의 연결이 판단한다", () => {
    const { gateway } = createAgentGateway();
    const a = open(gateway, "p", "cli:w-a");
    open(gateway, "q", "cli:w-b");
    expect([...gateway.openProjects(a.connId)]).toEqual(["q"]);
  });
});

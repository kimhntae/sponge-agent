import { describe, it, expect } from "vitest";
import path from "node:path";
import os from "node:os";
import { DEFAULT_PROTOCOL_VERSION, type GatewayOptions } from "../../../src/adapters/gateway/in-memory-ws-gateway.js";
import type { InMemoryWsConnection } from "../../../src/adapters/gateway/ws-connection.js";
import { createAgentGateway } from "../../helpers/create-app.js";

/**
 * hello-ok의 `features.methods`(광고)는 등록된 핸들러 맵에서 파생된다 — 손으로 적은 목록이 없다.
 * 광고와 호출 가능성이 어긋나면(핸들러는 있는데 광고에 없다 / 광고하는데 호출이 unknown method) 여기서 빨개진다.
 */

type Frame = Record<string, unknown>;

/** 의존성이 필요한 그룹(sessions.*·project.*·skill*·grants.*·bypass.* 등)을 모두 켜는 옵션 — 핸들러는 만들어지기만 하고 호출되지 않는다. */
function fullDependencies(): Partial<GatewayOptions> {
  return {
    configPath: path.join(os.tmpdir(), "sponge-advertised-methods-test.json"),
    sessionStore: {} as never,
    skillLoader: {} as never,
    skillDraftService: {} as never,
    ownerCommands: { available: { grants: true, bypass: true, structure: true, project: true } } as never,
  };
}

/** 핸드셰이크를 마치고 hello-ok의 `features.methods`를 돌려준다. */
function openAndHello(gateway: ReturnType<typeof createAgentGateway>["gateway"]): {
  conn: InMemoryWsConnection;
  advertised: string[];
} {
  const conn = gateway.openConnection({ remoteTrusted: true });
  conn.drainOutbox(); // connect.challenge
  conn.receive({
    type: "req",
    id: "connect-1",
    method: "connect",
    params: {
      minProtocol: DEFAULT_PROTOCOL_VERSION,
      maxProtocol: DEFAULT_PROTOCOL_VERSION,
      client: { id: "sponge-test-client", version: "0.1.0", platform: "test", mode: "test" },
      role: "operator",
      caps: [],
    },
  });
  const [hello] = conn.drainOutbox() as Frame[];
  const payload = hello?.["payload"] as Frame;
  expect(payload["type"]).toBe("hello-ok");
  const features = payload["features"] as { methods: string[] };
  return { conn, advertised: features.methods };
}

async function call(conn: InMemoryWsConnection, method: string): Promise<Frame> {
  conn.receive({ type: "req", id: `req-${method}`, method, params: {} });
  await new Promise((resolve) => setTimeout(resolve, 0));
  return conn.drainOutbox()[0] as Frame;
}

describe("InMemoryWsGateway — 광고 목록은 등록된 핸들러에서 만든다", () => {
  it("A1 광고 = connect + 핸들러 맵 키 — 양방향으로 같다(광고에만 있는 것도, 맵에만 있는 것도 없다)", () => {
    const { gateway } = createAgentGateway({ gatewayOptions: fullDependencies() });
    const { advertised } = openAndHello(gateway);

    const expected = new Set(["connect", ...gateway.methodHandlers.keys()]);
    const actual = new Set(advertised);
    expect([...actual].filter((name) => !expected.has(name))).toEqual([]);
    expect([...expected].filter((name) => !actual.has(name))).toEqual([]);
    // 손 목록이 놓쳤던 이름이 맵에 실제로 있는지 — 이 케이스가 의미 있는 입력으로 돈다는 확인.
    for (const name of ["grants.list", "grants.revoke", "bypass.get", "bypass.set", "skill.trash", "skill.restore"]) {
      expect(advertised, name).toContain(name);
    }
    // N1 구조 점검의 메서드 넷 (명세 WM-04, run 20261014_project-structure-review §5 N1)
    for (const name of ["structure.show", "structure.apply", "structure.reject", "structure.undo"]) {
      expect(advertised, name).toContain(name);
    }
  });

  it("A2 connect는 정확히 한 번, 맨 앞이다", () => {
    const { gateway } = createAgentGateway({ gatewayOptions: fullDependencies() });
    const { advertised } = openAndHello(gateway);

    expect(advertised[0]).toBe("connect");
    expect(advertised.filter((name) => name === "connect")).toHaveLength(1);
  });

  it("A3 생성자로 주입한 핸들러(진입점의 session.init 모양)가 광고된다", () => {
    const { gateway } = createAgentGateway({
      gatewayOptions: { methodHandlers: { "session.init": async () => ({}) } },
    });
    const { advertised } = openAndHello(gateway);

    expect(gateway.methodHandlers.has("session.init")).toBe(true);
    expect(advertised).toContain("session.init");
    expect(gateway.methods).toContain("session.init");
  });

  it("A4 registerMethod 이후에 연 연결의 광고와 gateway.methods에 반영된다 — 이미 보낸 hello-ok는 그대로", () => {
    const { gateway } = createAgentGateway();
    const first = openAndHello(gateway);
    expect(first.advertised).not.toContain("test.late");

    gateway.registerMethod("test.late", async () => ({}));
    const second = openAndHello(gateway);

    expect(second.advertised).toContain("test.late");
    expect(gateway.methods).toContain("test.late");
    expect(first.advertised).not.toContain("test.late");
    for (const name of first.advertised) expect(second.advertised, name).toContain(name);
  });

  it("A5 connect 이름의 핸들러를 등록해도 광고에 중복되지 않는다", () => {
    const { gateway } = createAgentGateway();
    gateway.registerMethod("connect", async () => ({}));
    gateway.registerMethod("test.dup-probe", async () => ({}));
    const { advertised } = openAndHello(gateway);

    expect(advertised).toContain("test.dup-probe");
    expect(advertised[0]).toBe("connect");
    expect(new Set(advertised).size).toBe(advertised.length);
  });

  it("A6 반환된 배열을 바꿔도 다음 광고가 오염되지 않는다", () => {
    const { gateway } = createAgentGateway();
    const before = [...gateway.methods];

    const handedOut = gateway.methods;
    handedOut.push("evil");
    handedOut.length = 0;
    expect(gateway.methods).toEqual(before);
    expect(gateway.methods).not.toBe(gateway.methods);

    const first = openAndHello(gateway);
    first.advertised.push("evil");
    first.advertised.length = 0;
    expect(openAndHello(gateway).advertised).toEqual(before);
  });

  it("A7 의존성이 없는 Gateway — 광고하지 않는 조건부 메서드는 호출해도 unknown method다(광고 = 호출 가능성)", async () => {
    const { gateway } = createAgentGateway();
    const { conn, advertised } = openAndHello(gateway);

    expect(advertised).toContain("agent");
    expect(advertised).toContain("agent.wait");
    for (const name of ["grants.list", "bypass.get", "skill.trash", "structure.show"]) {
      expect(gateway.methodHandlers.has(name), name).toBe(false);
      expect(advertised, name).not.toContain(name);
      const response = await call(conn, name);
      expect(response["ok"], name).toBe(false);
      expect((response["error"] as Frame)["message"], name).toMatch(/unknown method/);
    }
  });
});

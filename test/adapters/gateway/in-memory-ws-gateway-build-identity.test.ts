/**
 * Gateway 가 자기 빌드 식별을 `hello-ok`·`status` 에 싣는다 (T-1734) — design §5 A-1~4.
 */
import { describe, expect, it } from "vitest";
import { InMemoryWsGateway } from "../../../src/adapters/gateway/in-memory-ws-gateway.js";
import { SPONGE_VERSION } from "../../../src/contracts/gateway/client-hello.js";
import { parseProtocolMismatch } from "../../../src/contracts/gateway/protocol-mismatch.js";
import { parseGatewayStatus, type KeepAliveReason } from "../../../src/contracts/gateway/payloads.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { createSpongeApp } from "../../helpers/create-app.js";
import { InMemorySessionStore } from "../../helpers/in-memory-session-store.js";

function assemble(options: { buildIdentity?: string; reasons?: () => KeepAliveReason[] } = {}) {
  const app = createSpongeApp();
  const gateway = new InMemoryWsGateway({
    runtime: app.runtime,
    agentService: app.agentService,
    logger: new InMemoryStructuredLogger(),
    locale: "ko",
    protocolVersion: 1,
    sessionStore: new InMemorySessionStore(),
    getKeepAliveReasons: options.reasons ?? (() => []),
    ...(options.buildIdentity !== undefined ? { buildIdentity: options.buildIdentity } : {}),
  });
  let seq = 0;
  const connect = (mode: string, protocol = 1) => {
    const conn = gateway.openConnection();
    conn.drainOutbox();
    conn.receive({
      type: "req",
      id: `connect-${String((seq += 1))}`,
      method: "connect",
      params: { minProtocol: protocol, maxProtocol: protocol, client: { id: "t", version: "1", platform: "test", mode } },
    });
    return conn;
  };
  const hello = (conn: ReturnType<typeof connect>): Record<string, unknown> => {
    const frames = conn.drainOutbox() as Record<string, unknown>[];
    return frames.find((f) => f["type"] === "res")!["payload"] as Record<string, unknown>;
  };
  const status = async (conn: ReturnType<typeof connect>): Promise<Record<string, unknown>> => {
    conn.receive({ type: "req", id: `status-${String((seq += 1))}`, method: "status" });
    for (let i = 0; i < 50; i += 1) {
      const res = (conn.drainOutbox() as Record<string, unknown>[]).find((f) => f["type"] === "res");
      if (res) return res["payload"] as Record<string, unknown>;
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    throw new Error("no status response");
  };
  return { gateway, connect, hello, status };
}

describe("빌드 식별 — hello-ok·status (T-1734 D4)", () => {
  it("A-1 식별을 주입하면 status 의 build 가 그 값이다", async () => {
    const app = assemble({ buildIdentity: "v+c" });
    const probe = app.connect("probe");
    app.hello(probe);
    const payload = await app.status(probe);
    expect(payload["build"]).toBe("v+c");
    expect(parseGatewayStatus(payload)?.build).toBe("v+c");
  });

  it("A-2 주입하지 않으면 status 에 build 키가 없고 hello-ok 의 server.version 은 패키지 버전", async () => {
    const app = assemble();
    const probe = app.connect("probe");
    expect((app.hello(probe)["server"] as Record<string, unknown>)["version"]).toBe(SPONGE_VERSION);
    expect(await app.status(probe)).not.toHaveProperty("build");
  });

  it("A-3 식별을 주입하면 hello-ok 의 server.version 이 그 값이다 — 고정 글자 sponge-dev 가 아니다", () => {
    const app = assemble({ buildIdentity: "v+c" });
    const server = app.hello(app.connect("cli"))["server"] as Record<string, unknown>;
    expect(server["version"]).toBe("v+c");
    expect(server["version"]).not.toBe("sponge-dev");
  });

  it("A-4 status 의 activity 는 run 수·붙은 클라이언트 수 — 묻는 probe 는 세지 않고, 같은 상태의 불일치 거절과 같은 값", async () => {
    const app = assemble({ buildIdentity: "v+c", reasons: () => [{ kind: "run", runs: 1 }] });
    app.connect("cli");
    app.connect("repl");
    const probe = app.connect("probe");
    app.hello(probe);
    const payload = await app.status(probe);
    expect(payload["activity"]).toEqual({ activeRuns: 1, clients: 2 });
    const rejected = app.connect("cli", 99);
    const frames = rejected.drainOutbox() as Record<string, unknown>[];
    expect(parseProtocolMismatch(frames[0]!["error"])?.activity).toEqual(payload["activity"]);
  });
});

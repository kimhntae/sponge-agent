import { describe, expect, it } from "vitest";
import { InMemoryWsGateway } from "../../../src/adapters/gateway/in-memory-ws-gateway.js";
import { parseProtocolMismatch } from "../../../src/contracts/gateway/protocol-mismatch.js";
import type { KeepAliveReason } from "../../../src/contracts/gateway/payloads.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { createSpongeApp } from "../../helpers/create-app.js";

/** 프로토콜 1 Gateway. `reasons` 를 주면 keep-alive 수집기가 주입된다. */
function assemble(reasons?: () => KeepAliveReason[]) {
  const app = createSpongeApp();
  const gateway = new InMemoryWsGateway({
    runtime: app.runtime,
    agentService: app.agentService,
    logger: new InMemoryStructuredLogger(),
    locale: "ko",
    protocolVersion: 1,
    ...(reasons ? { getKeepAliveReasons: reasons } : {}),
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
  return { gateway, connect };
}

describe("activitySnapshot — 불일치 거절에 싣는 진행 중 작업 (T-131 D2)", () => {
  it("C2-1 빈 Gateway 는 run 0 · 연결 0", () => {
    expect(assemble(() => []).gateway.activitySnapshot()).toEqual({ activeRuns: 0, clients: 0 });
  });

  it("C2-2 핸드셰이크를 마친 연결만 센다 — probe·핸드셰이크 전 연결은 빠진다", () => {
    const app = assemble(() => []);
    app.connect("cli");
    app.connect("repl");
    app.connect("probe");
    app.gateway.openConnection();
    expect(app.gateway.activitySnapshot()).toEqual({ activeRuns: 0, clients: 2 });
  });

  it("C2-4 run 수는 keep-alive 이유의 run 항목에서 — 다른 이유만 있으면 0", () => {
    expect(assemble(() => [{ kind: "run", runs: 3 }, { kind: "telegram" }]).gateway.activitySnapshot()).toEqual({
      activeRuns: 3,
      clients: 0,
    });
    expect(assemble(() => [{ kind: "service" }, { kind: "cron", jobs: 2 }]).gateway.activitySnapshot()).toEqual({
      activeRuns: 0,
      clients: 0,
    });
  });

  it("C2-5 수집기가 없으면 알 수 없다(undefined)", () => {
    expect(assemble().gateway.activitySnapshot()).toBeUndefined();
  });

  it("C2-3·C2-6 불일치로 거절되는 연결은 자기 자신을 세지 않고, details 가 계약 파서를 통과한다", () => {
    const app = assemble(() => [{ kind: "run", runs: 1 }]);
    app.connect("cli");
    const rejected = app.connect("cli", 99);
    const frames = rejected.drainOutbox() as Record<string, unknown>[];
    expect(frames).toHaveLength(1);
    expect(parseProtocolMismatch(frames[0]!["error"])).toEqual({
      expectedProtocol: 1,
      activity: { activeRuns: 1, clients: 1 },
    });
    expect(rejected.isClosed()).toBe(true);
  });

  it("C2-6 수집기 없는 Gateway 의 거절에는 activity 키가 없다", () => {
    const rejected = assemble().connect("cli", 99);
    const frames = rejected.drainOutbox() as Record<string, unknown>[];
    const details = (frames[0]!["error"] as Record<string, unknown>)["details"] as Record<string, unknown>;
    expect(details).toEqual({ expectedProtocol: 1 });
  });
});

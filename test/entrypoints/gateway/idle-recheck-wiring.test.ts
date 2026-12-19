import { describe, expect, it } from "vitest";
import { DEFAULT_PROTOCOL_VERSION } from "../../../src/contracts/gateway/frames.js";
import { createAgentGateway } from "../../helpers/create-app.js";
import {
  createIdleHandler,
  createIdleRecheck,
  createKeepAliveCollector,
  isRunEndedEvent,
} from "../../../src/entrypoints/gateway/keep-alive.js";
import type { IdleTrigger } from "../../../src/adapters/gateway/in-memory-ws-gateway.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Gateway 진입점과 같은 방식으로 재판정까지 조립한다. */
function assemble() {
  const state = { telegram: false, user: 0, runs: 0, distilling: 0 };
  const logger = new InMemoryStructuredLogger();
  let shutdowns = 0;
  const collect = createKeepAliveCollector({
    serviceManaged: false,
    channelsActive: () => state.telegram,
    userCronJobs: () => state.user,
    activeRuns: () => state.runs,
    systemJobsInFlight: () => state.distilling,
  });
  const { gateway } = createAgentGateway({
    gatewayOptions: { onIdle: createIdleHandler({ collect, logger, shutdown: () => { shutdowns += 1; } }) },
  });
  const open = (gateway as unknown as { connections: Set<unknown> }).connections;
  open.clear();
  const connect = (mode: "cli" | "probe") => {
    const conn = gateway.openConnection();
    conn.receive({
      type: "req",
      id: "connect-1",
      method: "connect",
      params: { minProtocol: DEFAULT_PROTOCOL_VERSION, maxProtocol: DEFAULT_PROTOCOL_VERSION, client: { id: "t", version: "1", platform: "test", mode } },
    });
    return conn;
  };
  const recheck = createIdleRecheck((trigger) => gateway.checkIdle(trigger));
  const keptAlive = () =>
    (logger.snapshot() as Array<Record<string, unknown>>).filter((e) => e["event"] === "gateway.idle.kept-alive");
  return { state, gateway, connect, recheck, keptAlive, shutdowns: () => shutdowns };
}

const POINTS: IdleTrigger[] = ["run-ended", "job-removed", "maintenance-ended"];

describe.each(POINTS)("재판정 지점 %s (D3)", (point) => {
  /** 사유(예약 1건) 때문에 남은 채 CLI가 나간 상태. */
  function leftWithReason() {
    const app = assemble();
    app.state.user = 1;
    app.connect("cli").close(1000, "bye");
    expect(app.shutdowns()).toBe(0);
    return app;
  }

  it("V-23 연결도 사유도 없어진 순간이면 종료한다", async () => {
    const app = leftWithReason();
    app.state.user = 0;
    app.recheck(point);
    await flush();
    expect(app.shutdowns()).toBe(1);
  });

  it("V-24 CLI가 붙어 있으면 사유가 없어도 종료하지 않는다", async () => {
    const app = leftWithReason();
    app.state.user = 0;
    app.connect("cli");
    app.recheck(point);
    await flush();
    expect(app.shutdowns()).toBe(0);
  });

  it.each([
    ["사용자 예약", { user: 1 }, "cron"],
    ["다른 run", { runs: 1 }, "run"],
    ["telegram", { telegram: true }, "telegram"],
    ["다른 증류", { distilling: 1 }, "maintenance"],
  ] as const)("V-25 %s가 남아 있으면 종료하지 않고 남은 사유를 로그에 남긴다", async (_label, remaining, kind) => {
    const app = leftWithReason();
    Object.assign(app.state, { user: 0 }, remaining);
    app.recheck(point);
    await flush();
    expect(app.shutdowns()).toBe(0);
    expect(app.keptAlive().at(-1)).toMatchObject({ trigger: point, reasons: [kind] });
  });

  it("V-26 probe 연결만 있으면 연결이 없는 것으로 보고 종료한다", async () => {
    const app = leftWithReason();
    app.state.user = 0;
    app.connect("probe");
    app.recheck(point);
    await flush();
    expect(app.shutdowns()).toBe(1);
  });
});

describe("재판정 시점 (W3)", () => {
  it("V-27 종료 이벤트가 나간 자리에서는 판정하지 않고, 처리 뒤에 줄어든 건수로 판정한다", async () => {
    const app = assemble();
    app.state.runs = 1;
    app.connect("cli").close(1000, "bye");
    // 이벤트 발행 시점 — run 저장소는 아직 그 run을 활성으로 들고 있다.
    app.recheck("run-ended");
    expect(app.shutdowns()).toBe(0);
    expect(app.keptAlive()).toHaveLength(1); // 연결 종료 때의 한 번뿐 — 재판정은 아직 안 돌았다
    app.state.runs = 0; // 이벤트 처리가 끝나며 감소
    await flush();
    expect(app.shutdowns()).toBe(1);
  });

  it("V-28 run 종료 이벤트 셋만 재판정 대상이다", () => {
    for (const stream of ["run.completed", "run.failed", "run.aborted"]) expect(isRunEndedEvent({ stream })).toBe(true);
    for (const stream of ["run.started", "assistant", "tool", "chunk"]) expect(isRunEndedEvent({ stream })).toBe(false);
  });

  it("V-29 run 둘 중 하나만 끝나면 남고, 마지막이 끝나면 종료한다", async () => {
    const app = assemble();
    app.state.runs = 2;
    app.connect("cli").close(1000, "bye");
    app.state.runs = 1;
    app.recheck("run-ended");
    await flush();
    expect(app.shutdowns()).toBe(0);
    app.state.runs = 0;
    app.recheck("run-ended");
    await flush();
    expect(app.shutdowns()).toBe(1);
  });

  it("V-30 CLI가 붙어 있는 동안의 세 지점은 종료로 이어지지 않고, CLI가 나갈 때 판정한다", async () => {
    const app = assemble();
    const cli = app.connect("cli");
    for (const point of POINTS) app.recheck(point);
    await flush();
    expect(app.shutdowns()).toBe(0);
    cli.close(1000, "bye");
    expect(app.shutdowns()).toBe(1);
  });

  it("D8 CLI가 한 번도 붙지 않은 Gateway는 세 지점에서 종료하지 않는다", async () => {
    const app = assemble();
    for (const point of POINTS) app.recheck(point);
    await flush();
    expect(app.shutdowns()).toBe(0);
  });
});

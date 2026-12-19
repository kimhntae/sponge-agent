import { describe, expect, it } from "vitest";
import { DEFAULT_PROTOCOL_VERSION } from "../../../src/contracts/gateway/frames.js";
import { createAgentGateway } from "../../helpers/create-app.js";
import { InMemorySessionStore } from "../../helpers/in-memory-session-store.js";
import { CronScheduler } from "../../../src/app/cron/scheduler.js";
import {
  createIdleHandler,
  createKeepAliveCollector,
} from "../../../src/entrypoints/gateway/keep-alive.js";
import { isServiceManagedEnv } from "../../../src/core/daemon/service-definition.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";

const everyMinute = { kind: "every" as const, everyMs: 60_000 };

/** Gateway 진입점과 같은 방식으로 조립한다 — 수집기 하나를 onIdle과 status 양쪽에 넘긴다. */
function assemble(options: { serviceManaged?: boolean } = {}) {
  const state = { telegram: false, user: 0, runs: 0, distilling: 0 };
  const logger = new InMemoryStructuredLogger();
  let shutdowns = 0;
  const shutdownTriggers: string[] = [];
  const collect = createKeepAliveCollector({
    serviceManaged: options.serviceManaged ?? false,
    channelsActive: () => state.telegram,
    userCronJobs: () => state.user,
    activeRuns: () => state.runs,
    systemJobsInFlight: () => state.distilling,
  });
  const { gateway } = createAgentGateway({
    gatewayOptions: {
      sessionStore: new InMemorySessionStore(),
      getKeepAliveReasons: collect,
      onIdle: createIdleHandler({
        collect,
        logger,
        shutdown: (trigger) => {
          shutdowns += 1;
          shutdownTriggers.push(trigger);
        },
      }),
    },
  });
  const status = async () =>
    ((await gateway.methodHandlers.get("status")!(undefined)) as { keepAlive: unknown }).keepAlive;
  // 테스트 헬퍼가 만든 클라이언트 연결까지 전부 끊어 "마지막 연결이 끊긴" 순간을 만든다.
  const disconnectLast = () => {
    const open = (gateway as unknown as { connections: Set<Parameters<typeof gateway.removeConnection>[0]> }).connections;
    // 붙어 있던 CLI — 핸드셰이크를 마친 연결이어야 "CLI가 나갔다"가 된다(핸드셰이크 전에 끊긴 연결은 세지 않는다).
    gateway.openConnection().receive({
      type: "req",
      id: "connect-last",
      method: "connect",
      params: { minProtocol: DEFAULT_PROTOCOL_VERSION, maxProtocol: DEFAULT_PROTOCOL_VERSION, client: { id: "t", version: "1", platform: "test", mode: "cli" } },
    });
    for (const connection of [...open]) gateway.removeConnection(connection);
  };
  const logs = (event: string) =>
    (logger.snapshot() as Array<Record<string, unknown>>).filter((e) => e["event"] === event);
  return { state, status, disconnectLast, logs, shutdowns: () => shutdowns, shutdownTriggers, gateway };
}

describe("상주 사유 — 판정과 표시의 단일 원천 (D2)", () => {
  it("사유가 없으면 status는 빈 배열이고 마지막 연결이 끊길 때 종료한다", async () => {
    const app = assemble();
    expect(await app.status()).toEqual([]);
    app.disconnectLast();
    expect(app.shutdowns()).toBe(1);
  });

  it.each([
    ["telegram", (s: ReturnType<typeof assemble>["state"]) => { s.telegram = true; }, { kind: "telegram" }],
    ["사용자 예약", (s: ReturnType<typeof assemble>["state"]) => { s.user = 2; }, { kind: "cron", jobs: 2 }],
    ["실행 중 run", (s: ReturnType<typeof assemble>["state"]) => { s.runs = 1; }, { kind: "run", runs: 1 }],
    ["진행 중 증류", (s: ReturnType<typeof assemble>["state"]) => { s.distilling = 1; }, { kind: "maintenance", jobs: 1 }],
  ] as const)("V-13·V-14·V-16 %s — status와 idle 판정이 함께 바뀐다", async (_label, turnOn, reason) => {
    const app = assemble();
    turnOn(app.state);
    expect(await app.status()).toEqual([reason]);
    app.disconnectLast();
    expect(app.shutdowns()).toBe(0);

    Object.assign(app.state, { telegram: false, user: 0, runs: 0, distilling: 0 });
    expect(await app.status()).toEqual([]);
    app.disconnectLast();
    expect(app.shutdowns()).toBe(1);
  });

  it("V-15·V-16 서비스가 띄운 Gateway는 다른 사유가 없어도 남고 status에 service가 보인다", async () => {
    const app = assemble({ serviceManaged: isServiceManagedEnv({ SPONGE_GATEWAY_SERVICE: "1" }) });
    expect(await app.status()).toEqual([{ kind: "service" }]);
    app.disconnectLast();
    app.gateway.checkIdle("run-ended");
    expect(app.shutdowns()).toBe(0);
  });

  it("V-17 판정 결과와 사유·계기가 구조화 로그에 남는다", () => {
    const app = assemble();
    app.state.telegram = true;
    app.state.user = 1;
    app.disconnectLast();
    expect(app.logs("gateway.idle.kept-alive")).toEqual([
      expect.objectContaining({ reasons: ["telegram", "cron"], trigger: "disconnect" }),
    ]);
    app.state.telegram = false;
    app.state.user = 0;
    app.gateway.checkIdle("job-removed");
    // 종료 로그는 종료 절차가 남긴다(shutdown.test.ts) — 판정은 계기만 넘긴다. 여기서도 남기면 두 줄이 된다.
    expect(app.shutdownTriggers).toEqual(["job-removed"]);
    expect(app.logs("gateway.shutdown")).toEqual([]);
  });

  it("V-22 종료 절차는 한 번만 시작한다 — 계기가 겹쳐도 shutdown을 다시 부르지 않는다", () => {
    const app = assemble();
    app.disconnectLast();
    app.gateway.checkIdle("run-ended");
    app.gateway.checkIdle("maintenance-ended");
    expect(app.shutdowns()).toBe(1);
  });
});

// 2026-10-25 (T-172): 유지보수는 시스템 작업 큐로 옮겨 갔다 — 스케줄러에는 사용자 예약만 있고,
// 시스템 작업은 등록만으로는 사유가 아니며 실행 중일 때만(systemJobsInFlight) 사유다.
describe("실제 스케줄러 — 사용자 예약만 cron 사유다 (D2)", () => {
  it("V-12 사용자 예약 1건이면 사유는 cron(1) 하나다", () => {
    const scheduler = new CronScheduler({ locale: "ko", pipeline: { submit: () => undefined } as never, logger: new InMemoryStructuredLogger() });
    scheduler.start([]);
    const collect = createKeepAliveCollector({
      serviceManaged: false,
      channelsActive: () => false,
      userCronJobs: () => scheduler.jobCounts.user,
      activeRuns: () => 0,
      systemJobsInFlight: () => 0,
    });
    expect(collect()).toEqual([]);
    scheduler.addJob({ id: "u1", name: "u1", enabled: true, schedule: everyMinute, message: "MSG", sessionKey: "project:daily:cron:u1" });
    expect(collect()).toEqual([{ kind: "cron", jobs: 1 }]);
    scheduler.stop();
  });
});

describe("은퇴한 gateway.idleShutdown (D4 · T-559 에서 경고도 지움)", () => {
  it.each(["never", "auto", "foo"])("V-89 값이 %j여도 판정은 키가 없을 때와 같다", (value) => {
    // 수집기는 설정을 입력으로 받지 않는다 — 같은 상태면 같은 사유다.
    void value;
    const make = (user: number) =>
      createKeepAliveCollector({
        serviceManaged: false,
        channelsActive: () => false,
        userCronJobs: () => user,
        activeRuns: () => 0,
        systemJobsInFlight: () => 0,
      })();
    expect(make(0)).toEqual([]);
    expect(make(1)).toEqual([{ kind: "cron", jobs: 1 }]);
  });
});

describe("상태 조회(probe) 연결은 idle 판정을 일으키지 않는다", () => {
  function connectAndClose(mode: string): number {
    let idles = 0;
    const { gateway } = createAgentGateway({ gatewayOptions: { onIdle: () => { idles += 1; } } });
    const open = (gateway as unknown as { connections: Set<Parameters<typeof gateway.removeConnection>[0]> }).connections;
    // 테스트 헬퍼가 만든 클라이언트 연결을 치워 "다른 연결이 없는" 상태로 만든다.
    for (const connection of [...open]) open.delete(connection);

    const conn = gateway.openConnection();
    conn.receive({
      type: "req",
      id: "connect-1",
      method: "connect",
      params: { minProtocol: DEFAULT_PROTOCOL_VERSION, maxProtocol: DEFAULT_PROTOCOL_VERSION, client: { id: "t", version: "1", platform: "test", mode } },
    });
    conn.close(1000, "done");
    return idles;
  }

  it("probe 모드 연결이 마지막으로 끊겨도 onIdle이 불리지 않는다 — 조회가 Gateway를 꺼뜨리지 않는다", () => {
    expect(connectAndClose("probe")).toBe(0);
  });

  it("그 외 모드(cli)는 기존대로 마지막 연결이 끊길 때 onIdle이 불린다", () => {
    expect(connectAndClose("cli")).toBe(1);
  });
});

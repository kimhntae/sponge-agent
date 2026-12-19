import { describe, expect, it } from "vitest";
import { buildHealthHandlers } from "../../../../src/adapters/gateway/handlers/health-handlers.js";
import { InMemorySessionStore } from "../../../helpers/in-memory-session-store.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { parseGatewayStatus, type KeepAliveReason } from "../../../../src/contracts/gateway/payloads.js";
import { parseGatewayHealth } from "../../../helpers/gateway-health-parse.js";
import { buildGatewayMethodHandlers } from "../../../../src/adapters/gateway/method-handlers.js";
import type { ModelProfileEntry } from "../../../../src/contracts/gateway/payloads.js";
import { InMemoryWsGateway } from "../../../../src/adapters/gateway/in-memory-ws-gateway.js";
import { createSpongeApp } from "../../../helpers/create-app.js";

const logger = new InMemoryStructuredLogger();

const profiles: ModelProfileEntry[] = [
  { profileId: "claude-sonnet-5", provider: "anthropic", model: "claude-sonnet-5", isDefault: true },
  { profileId: "gpt-4o", provider: "openai", model: "gpt-4o", isDefault: false },
];

describe("health-handlers — health", () => {
  it("uptime, nodeVersion, memoryMb, activeSessions, registeredProviders 필드 포함", async () => {
    const sessionStore = new InMemorySessionStore();
    const handlers = buildHealthHandlers({ sessionStore, modelProfiles: profiles, logger });
    const result = await handlers["health"]!(undefined) as Record<string, unknown>;
    expect(typeof result["uptime"]).toBe("number");
    expect(result["uptime"]).toBeGreaterThanOrEqual(0);
    expect(typeof result["nodeVersion"]).toBe("string");
    expect(typeof result["memoryMb"]).toBe("number");
    expect(typeof result["activeSessions"]).toBe("number");
    expect(Array.isArray(result["registeredProviders"])).toBe(true);
  });

  it("activeSessions가 sessionStore 카운트와 일치", async () => {
    const sessionStore = new InMemorySessionStore();
    sessionStore.getOrCreateSession("project:main:chat1");
    sessionStore.getOrCreateSession("project:main:chat2");
    const handlers = buildHealthHandlers({ sessionStore, logger });
    const result = await handlers["health"]!(undefined) as Record<string, unknown>;
    expect(result["activeSessions"]).toBe(2);
  });

  it("modelProfiles 없으면 registeredProviders 빈 배열", async () => {
    const sessionStore = new InMemorySessionStore();
    const handlers = buildHealthHandlers({ sessionStore, logger });
    const result = await handlers["health"]!(undefined) as Record<string, unknown>;
    expect(result["registeredProviders"]).toEqual([]);
  });
});

describe("health-handlers — status", () => {
  it("ok: true, uptime, activeSessions, defaultModel 반환", async () => {
    const sessionStore = new InMemorySessionStore();
    const handlers = buildHealthHandlers({ sessionStore, modelProfiles: profiles, logger });
    const result = await handlers["status"]!(undefined) as Record<string, unknown>;
    expect(result["ok"]).toBe(true);
    expect(typeof result["uptime"]).toBe("number");
    expect(typeof result["activeSessions"]).toBe("number");
    expect(result["defaultModel"]).toBe("claude-sonnet-5");
  });

  it("modelProfiles 없으면 defaultModel: undefined", async () => {
    const sessionStore = new InMemorySessionStore();
    const handlers = buildHealthHandlers({ sessionStore, logger });
    const result = await handlers["status"]!(undefined) as Record<string, unknown>;
    expect(result["defaultModel"]).toBeUndefined();
  });
});

describe("health-handlers — status 의 channels (T-1250)", () => {
  it("PW-10 health 와 status 가 같은 getChannelHealth 값을 싣는다", async () => {
    const channels = { telegram: { polling: "failed" as const, restarts: 4, lastError: "409" } };
    let calls = 0;
    const handlers = buildHealthHandlers({
      sessionStore: new InMemorySessionStore(),
      logger,
      getChannelHealth: () => {
        calls += 1;
        return channels;
      },
    });
    const h = (await handlers["health"]!(undefined)) as Record<string, unknown>;
    const s = (await handlers["status"]!(undefined)) as Record<string, unknown>;
    expect(s["channels"]).toEqual(h["channels"]);
    expect(s["channels"]).toEqual(channels);
    expect(calls).toBe(2);
  });

  it("PW-11 빈 채널이면 둘 다 빈 값이고, 주입이 없으면 둘 다 칸이 없다", async () => {
    const empty = buildHealthHandlers({ sessionStore: new InMemorySessionStore(), logger, getChannelHealth: () => ({}) });
    expect(((await empty["status"]!(undefined)) as Record<string, unknown>)["channels"]).toEqual({});
    const none = buildHealthHandlers({ sessionStore: new InMemorySessionStore(), logger });
    expect("channels" in ((await none["status"]!(undefined)) as Record<string, unknown>)).toBe(false);
    expect("channels" in ((await none["health"]!(undefined)) as Record<string, unknown>)).toBe(false);
  });
});

describe("health-handlers — status 의 projectRegistryUnreadable (T-1520)", () => {
  const statusOf = async (handlers: ReturnType<typeof buildHealthHandlers>) =>
    (await handlers["status"]!(undefined)) as Record<string, unknown>;

  it("H1 못 읽으면 status 에 projectRegistryUnreadable: true", async () => {
    const handlers = buildHealthHandlers({ sessionStore: new InMemorySessionStore(), logger, getProjectRegistryUnreadable: () => true });
    expect((await statusOf(handlers))["projectRegistryUnreadable"]).toBe(true);
  });

  it("H2 읽히거나 주입이 없으면 칸 자체가 없다", async () => {
    const readable = buildHealthHandlers({ sessionStore: new InMemorySessionStore(), logger, getProjectRegistryUnreadable: () => false });
    expect("projectRegistryUnreadable" in (await statusOf(readable))).toBe(false);
    const none = buildHealthHandlers({ sessionStore: new InMemorySessionStore(), logger });
    expect("projectRegistryUnreadable" in (await statusOf(none))).toBe(false);
  });
});

describe("health-handlers — status 의 newerFormatFiles (T-1760)", () => {
  const statusOf = async (handlers: ReturnType<typeof buildHealthHandlers>) =>
    (await handlers["status"]!(undefined)) as Record<string, unknown>;

  it("T-1760 HH-1 있으면 목록 그대로 싣는다", async () => {
    const files = [
      { path: "/s/cron.json", kind: "version" as const },
      { path: "/s/skill-approvals.json", kind: "fields" as const, consequence: "project_skills_off" as const },
    ];
    const handlers = buildHealthHandlers({
      sessionStore: new InMemorySessionStore(),
      logger,
      getNewerFormatFiles: async () => files,
    });
    expect((await statusOf(handlers))["newerFormatFiles"]).toEqual(files);
  });

  it("T-1760 HH-2 비어 있거나 주입이 없으면 칸 자체가 없다", async () => {
    const empty = buildHealthHandlers({ sessionStore: new InMemorySessionStore(), logger, getNewerFormatFiles: async () => [] });
    expect("newerFormatFiles" in (await statusOf(empty))).toBe(false);
    const none = buildHealthHandlers({ sessionStore: new InMemorySessionStore(), logger });
    expect("newerFormatFiles" in (await statusOf(none))).toBe(false);
  });
});

describe("health-handlers — status 의 store write errors (T-1544)", () => {
  const statusOf = async (handlers: ReturnType<typeof buildHealthHandlers>) =>
    (await handlers["status"]!(undefined)) as Record<string, unknown>;
  const withCounts = (transcript: number, sessionStore: number) =>
    buildHealthHandlers({
      sessionStore: new InMemorySessionStore(),
      logger,
      getStoreWriteErrors: () => ({ transcript, sessionStore, profileStore: 0 }),
    });

  it("SW-30 주입하지 않으면 두 키 모두 없다", async () => {
    const result = await statusOf(buildHealthHandlers({ sessionStore: new InMemorySessionStore(), logger }));
    expect("transcriptWriteErrors" in result).toBe(false);
    expect("sessionStoreWriteErrors" in result).toBe(false);
  });

  it("SW-31 둘 다 0 이면 두 키 모두 없다", async () => {
    const result = await statusOf(withCounts(0, 0));
    expect("transcriptWriteErrors" in result).toBe(false);
    expect("sessionStoreWriteErrors" in result).toBe(false);
  });

  it("SW-32 0 이 아닌 쪽 키만 그 값으로 실린다", async () => {
    const transcriptOnly = await statusOf(withCounts(3, 0));
    expect(transcriptOnly["transcriptWriteErrors"]).toBe(3);
    expect("sessionStoreWriteErrors" in transcriptOnly).toBe(false);
    const storeOnly = await statusOf(withCounts(0, 4));
    expect(storeOnly["sessionStoreWriteErrors"]).toBe(4);
    expect("transcriptWriteErrors" in storeOnly).toBe(false);
  });

  it("SW-33 다른 경고 칸과 함께 실려도 서로를 지우지 않고 계약 파서를 통과한다", async () => {
    const handlers = buildHealthHandlers({
      sessionStore: new InMemorySessionStore(),
      logger,
      getKeepAliveReasons: () => [],
      getLogWriteErrors: () => 2,
      getProjectRegistryUnreadable: () => true,
      getStoreWriteErrors: () => ({ transcript: 3, sessionStore: 4, profileStore: 0 }),
    });
    const parsed = parseGatewayStatus(await statusOf(handlers));
    expect(parsed).toMatchObject({
      logWriteErrors: 2,
      projectRegistryUnreadable: true,
      transcriptWriteErrors: 3,
      sessionStoreWriteErrors: 4,
    });
  });

  it("SW-34 health 에는 새 키가 실리지 않는다", async () => {
    const result = (await withCounts(3, 4)["health"]!(undefined)) as Record<string, unknown>;
    expect("transcriptWriteErrors" in result).toBe(false);
    expect("sessionStoreWriteErrors" in result).toBe(false);
  });
});

describe("health-handlers — status 의 profileStoreWriteErrors (T-1582)", () => {
  const statusOf = async (handlers: ReturnType<typeof buildHealthHandlers>) =>
    (await handlers["status"]!(undefined)) as Record<string, unknown>;
  const withCounts = (transcript: number, sessionStore: number, profileStore: number) =>
    buildHealthHandlers({
      sessionStore: new InMemorySessionStore(),
      logger,
      getStoreWriteErrors: () => ({ transcript, sessionStore, profileStore }),
    });

  it("PSW-20 0 이거나 주입하지 않으면 키가 없다", async () => {
    expect("profileStoreWriteErrors" in (await statusOf(withCounts(0, 0, 0)))).toBe(false);
    expect("profileStoreWriteErrors" in (await statusOf(withCounts(3, 4, 0)))).toBe(false);
    const bare = await statusOf(buildHealthHandlers({ sessionStore: new InMemorySessionStore(), logger }));
    expect("profileStoreWriteErrors" in bare).toBe(false);
  });

  it("PSW-21 다른 두 칸을 지우지 않는다 — 0 이 아닌 칸만 값 그대로, 다른 경고 칸과 함께 계약 파서를 통과한다", async () => {
    const mixed = await statusOf(withCounts(2, 0, 5));
    expect(mixed["transcriptWriteErrors"]).toBe(2);
    expect("sessionStoreWriteErrors" in mixed).toBe(false);
    expect(mixed["profileStoreWriteErrors"]).toBe(5);

    const handlers = buildHealthHandlers({
      sessionStore: new InMemorySessionStore(),
      logger,
      getKeepAliveReasons: () => [],
      getLogWriteErrors: () => 2,
      getProjectRegistryUnreadable: () => true,
      getStoreWriteErrors: () => ({ transcript: 3, sessionStore: 4, profileStore: 6 }),
    });
    expect(parseGatewayStatus(await statusOf(handlers))).toMatchObject({
      logWriteErrors: 2,
      projectRegistryUnreadable: true,
      transcriptWriteErrors: 3,
      sessionStoreWriteErrors: 4,
      profileStoreWriteErrors: 6,
    });
  });

  it("PSW-22 health 에는 실리지 않는다", async () => {
    const result = (await withCounts(0, 0, 5)["health"]!(undefined)) as Record<string, unknown>;
    expect("profileStoreWriteErrors" in result).toBe(false);
  });
});

describe("health-handlers — status의 pid·keepAlive (D2·W1)", () => {
  it("U-29 수집기를 주입하면 기존 4필드는 그대로이고 pid·keepAlive가 붙으며 계약 파서를 통과한다", async () => {
    const reasons: KeepAliveReason[] = [{ kind: "telegram" }, { kind: "cron", jobs: 2 }];
    const handlers = buildHealthHandlers({
      sessionStore: new InMemorySessionStore(),
      modelProfiles: profiles,
      logger,
      getKeepAliveReasons: () => reasons,
    });
    const result = await handlers["status"]!(undefined) as Record<string, unknown>;

    expect(result["ok"]).toBe(true);
    expect(typeof result["uptime"]).toBe("number");
    expect(typeof result["activeSessions"]).toBe("number");
    expect(result["defaultModel"]).toBe("claude-sonnet-5");
    expect(result["pid"]).toBe(process.pid);
    expect(result["keepAlive"]).toEqual(reasons);
    // 와이어를 건넌 뒤에도 계약을 만족해야 한다 (undefined 필드는 JSON에서 빠진다).
    expect(parseGatewayStatus(JSON.parse(JSON.stringify(result)))).toMatchObject({ pid: process.pid, keepAlive: reasons });
  });

  it("U-30 수집기가 없으면 기존 4필드만 나오고 키가 늘지 않는다", async () => {
    const handlers = buildHealthHandlers({ sessionStore: new InMemorySessionStore(), modelProfiles: profiles, logger });
    const result = await handlers["status"]!(undefined) as Record<string, unknown>;
    expect(Object.keys(result).sort()).toEqual(["activeSessions", "defaultModel", "ok", "uptime"]);
  });

  it("U-31 사유가 없으면 keepAlive는 빈 배열이다 (필드 누락이 아니다)", async () => {
    const handlers = buildHealthHandlers({
      sessionStore: new InMemorySessionStore(),
      logger,
      getKeepAliveReasons: () => [],
    });
    const result = await handlers["status"]!(undefined) as Record<string, unknown>;
    expect(result["keepAlive"]).toEqual([]);
    expect(parseGatewayStatus(JSON.parse(JSON.stringify(result)))?.keepAlive).toEqual([]);
  });
});

describe("health-handlers — health 의 lanes", () => {
  const LANES = { running: 1, queued: 2, maxQueued: 2 };

  it("H-10 주입이 있으면 기존 다섯 칸에 lanes 를 더하고 계약 파서를 통과한다", async () => {
    const handlers = buildHealthHandlers({ sessionStore: new InMemorySessionStore(), logger, getLaneHealth: () => ({ ...LANES }) });
    const result = await handlers["health"]!(undefined) as Record<string, unknown>;
    expect(Object.keys(result).sort()).toEqual(
      ["activeSessions", "lanes", "memoryMb", "nodeVersion", "registeredProviders", "uptime"],
    );
    expect(result["lanes"]).toEqual(LANES);
    expect(parseGatewayHealth(result)).toBeDefined();
  });

  it("H-11 주입이 없으면 키가 정확히 기존 다섯 개 — undefined 인 lanes 키도 없다", async () => {
    const handlers = buildHealthHandlers({ sessionStore: new InMemorySessionStore(), logger });
    const result = await handlers["health"]!(undefined) as Record<string, unknown>;
    expect("lanes" in result).toBe(false);
    expect(Object.keys(result).sort()).toEqual(["activeSessions", "memoryMb", "nodeVersion", "registeredProviders", "uptime"]);
    expect(parseGatewayHealth(result)).toBeDefined();
  });

  it("H-12 메서드 테이블을 거쳐도 lanes 가 주입값과 같다", async () => {
    const handlers = buildGatewayMethodHandlers({
      locale: "ko",
      logger,
      agentService: {} as never,
      sessionStore: new InMemorySessionStore(),
      getLaneHealth: () => ({ ...LANES }),
    });
    const result = await handlers["health"]!(undefined) as Record<string, unknown>;
    expect(result["lanes"]).toEqual(LANES);
  });
});

describe("health-handlers — health·status 의 logWriteErrors (T-513)", () => {
  async function both(handlers: Record<string, (params: unknown) => unknown>) {
    const health = await handlers["health"]!(undefined) as Record<string, unknown>;
    const status = await handlers["status"]!(undefined) as Record<string, unknown>;
    return { health, status };
  }

  it("LW-20 주입하면 health·status 둘 다 같은 이름으로 싣고 각 계약 파서를 통과한다", async () => {
    const handlers = buildHealthHandlers({
      sessionStore: new InMemorySessionStore(),
      logger,
      getKeepAliveReasons: () => [],
      getLogWriteErrors: () => 3,
    });
    const { health, status } = await both(handlers);
    expect(health["logWriteErrors"]).toBe(3);
    expect(status["logWriteErrors"]).toBe(3);
    expect(parseGatewayHealth(JSON.parse(JSON.stringify(health)))?.logWriteErrors).toBe(3);
    expect(parseGatewayStatus(JSON.parse(JSON.stringify(status)))?.logWriteErrors).toBe(3);
  });

  it("LW-21 주입하지 않으면 health·status 의 키 집합이 기존과 같다 — undefined 인 키도 없다", async () => {
    const { health, status } = await both(buildHealthHandlers({ sessionStore: new InMemorySessionStore(), modelProfiles: profiles, logger }));
    expect("logWriteErrors" in health).toBe(false);
    expect("logWriteErrors" in status).toBe(false);
    expect(Object.keys(health).sort()).toEqual(["activeSessions", "memoryMb", "nodeVersion", "registeredProviders", "uptime"]);
    expect(Object.keys(status).sort()).toEqual(["activeSessions", "defaultModel", "ok", "uptime"]);
  });

  it("LW-22 메서드 테이블을 거쳐도 값은 호출할 때 읽힌다 — 생성 시점에 굳지 않는다", async () => {
    let count = 1;
    const handlers = buildGatewayMethodHandlers({
      locale: "ko",
      logger,
      agentService: {} as never,
      sessionStore: new InMemorySessionStore(),
      getLogWriteErrors: () => count,
    });
    expect((await both(handlers)).health["logWriteErrors"]).toBe(1);
    count = 2;
    const second = await both(handlers);
    expect(second.health["logWriteErrors"]).toBe(2);
    expect(second.status["logWriteErrors"]).toBe(2);
  });

  it("LW-23 주입 함수가 0 이면 health·status 에 0 을 싣는다 (기계가 읽는 값)", async () => {
    const { health, status } = await both(
      buildHealthHandlers({ sessionStore: new InMemorySessionStore(), logger, getLogWriteErrors: () => 0 }),
    );
    expect(health["logWriteErrors"]).toBe(0);
    expect(status["logWriteErrors"]).toBe(0);
  });
});

describe("health-handlers — health 의 channels (T-1204)", () => {
  const TELEGRAM = { polling: "restarting" as const, restarts: 2, lastError: "409: Conflict" };

  it("CH-10 주입한 채널 상태를 싣고 계약을 통과한다", async () => {
    const handlers = buildHealthHandlers({ sessionStore: new InMemorySessionStore(), logger, getChannelHealth: () => ({ telegram: TELEGRAM }) });
    const result = await handlers["health"]!(undefined) as Record<string, unknown>;
    expect(result["channels"]).toEqual({ telegram: TELEGRAM });
    expect(parseGatewayHealth(result)).toBeDefined();
  });

  it("CH-11 주입하지 않으면 키 집합이 기존과 같다 — undefined 인 channels 키도 없다", async () => {
    const handlers = buildHealthHandlers({ sessionStore: new InMemorySessionStore(), logger });
    const result = await handlers["health"]!(undefined) as Record<string, unknown>;
    expect("channels" in result).toBe(false);
    expect(Object.keys(result).sort()).toEqual(["activeSessions", "memoryMb", "nodeVersion", "registeredProviders", "uptime"]);
  });

  it("CH-12 메서드 테이블과 InMemoryWsGateway 를 거쳐도 channels 가 주입값과 같다", async () => {
    const viaTable = buildGatewayMethodHandlers({
      locale: "ko",
      logger,
      agentService: {} as never,
      sessionStore: new InMemorySessionStore(),
      getChannelHealth: () => ({ telegram: TELEGRAM }),
    });
    expect(((await viaTable["health"]!(undefined)) as Record<string, unknown>)["channels"]).toEqual({ telegram: TELEGRAM });

    const app = createSpongeApp();
    const gateway = new InMemoryWsGateway({
      runtime: app.runtime,
      agentService: app.agentService,
      logger: new InMemoryStructuredLogger(),
      locale: "ko",
      sessionStore: new InMemorySessionStore(),
      getChannelHealth: () => ({ telegram: TELEGRAM }),
    });
    const health = gateway.methodHandlers.get("health");
    expect(health).toBeDefined();
    expect(((await health!(undefined)) as Record<string, unknown>)["channels"]).toEqual({ telegram: TELEGRAM });
  });
});

describe("health-handlers — status notices (T-1824)", () => {
  const NOTICES = [
    { id: "projectRegistry", text: "  ⚠ 프로젝트 목록" },
    { id: "sessionStore", text: "  ⚠ 세션 파일 쓰기 실패 1회" },
  ];
  const statusOf = async (handlers: Record<string, (params: unknown) => unknown>) =>
    (await handlers["status"]!(undefined)) as Record<string, unknown>;

  it("SN-H1 getNotices 를 주입하지 않으면 status 에 notices 키 자체가 없다", async () => {
    const result = await statusOf(buildHealthHandlers({ sessionStore: new InMemorySessionStore(), logger }));
    expect("notices" in result).toBe(false);
  });

  it("SN-H2 주입했지만 빈 목록이면 키가 없다", async () => {
    const result = await statusOf(
      buildHealthHandlers({ sessionStore: new InMemorySessionStore(), logger, getNotices: async () => [] }),
    );
    expect("notices" in result).toBe(false);
  });

  it("SN-H3 항목이 있으면 순서 그대로 싣고, 옛 건강 칸도 지금처럼 싣는다 — 파서를 통과한다", async () => {
    const result = await statusOf(
      buildHealthHandlers({
        sessionStore: new InMemorySessionStore(),
        logger,
        getKeepAliveReasons: () => [],
        getLogWriteErrors: () => 2,
        getProjectRegistryUnreadable: () => true,
        getStoreWriteErrors: () => ({ transcript: 0, sessionStore: 1, profileStore: 0 }),
        getNotices: async () => NOTICES,
      }),
    );
    expect(result["notices"]).toEqual(NOTICES);
    expect(result).toMatchObject({ logWriteErrors: 2, projectRegistryUnreadable: true, sessionStoreWriteErrors: 1 });
    expect(parseGatewayStatus(result)?.notices).toEqual(NOTICES);
  });

  it("SN-H4 메서드 테이블과 InMemoryWsGateway 를 거쳐도 notices 가 주입값과 같다", async () => {
    const viaTable = buildGatewayMethodHandlers({
      locale: "ko",
      logger,
      agentService: {} as never,
      sessionStore: new InMemorySessionStore(),
      getNotices: async () => NOTICES,
    });
    expect((await statusOf(viaTable))["notices"]).toEqual(NOTICES);

    const app = createSpongeApp();
    const gateway = new InMemoryWsGateway({
      runtime: app.runtime,
      agentService: app.agentService,
      logger: new InMemoryStructuredLogger(),
      locale: "ko",
      sessionStore: new InMemorySessionStore(),
      getNotices: async () => NOTICES,
    });
    const status = gateway.methodHandlers.get("status")!;
    expect(((await status({}, { remoteTrusted: true })) as Record<string, unknown>)["notices"]).toEqual(NOTICES);
  });
});

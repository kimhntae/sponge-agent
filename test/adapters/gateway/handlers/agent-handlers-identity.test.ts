/**
 * agent.identity.get — moved from model-handlers to agent-handlers with the `agents.*` CRUD it reads alongside (T-556 D14).
 * The cases and expectations are the ones that lived in model-handlers.test.ts.
 */
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import path from "node:path";
import {
  createAgentProfile,
  updateAgentProfile,
  deleteAgentProfile,
} from "../../../../src/platform/config/agent-profiles.js";
import { makeTempDir, cleanupDir } from "../../../helpers/temp-dir.js";
import { buildAgentHandlers } from "../../../../src/adapters/gateway/handlers/agent-handlers.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { makeAgentService } from "../../../helpers/mock-agent-service.js";
import { buildModelHandlers } from "../../../../src/adapters/gateway/handlers/model-handlers.js";
import { buildGatewayMethodHandlers } from "../../../../src/adapters/gateway/method-handlers.js";

const logger = new InMemoryStructuredLogger();

describe("T-556 D14 agent.identity.get 의 자리", () => {
  it("C-ID1 configPath 없이 조립한 Gateway 메서드 표에도 agent.identity.get 이 있고 폴백을 돌려준다", async () => {
    const handlers = buildGatewayMethodHandlers({ agentService: makeAgentService(), logger, locale: "ko" });
    expect(Object.keys(handlers)).toContain("agent.identity.get");
    const result = (await handlers["agent.identity.get"]!({})) as Record<string, unknown>;
    expect(result).toMatchObject({ agentId: "main", name: "main", avatar: "A" });
  });

  it("C-ID2 model-handlers 는 models.list·model.set 만, agent-handlers 는 agent.identity.get 을 갖는다", () => {
    const model = buildModelHandlers({ locale: "ko", modelProfiles: [], logger });
    expect(Object.keys(model).sort()).toEqual(["model.set", "models.list"]);
    const agent = buildAgentHandlers({ locale: "en", agentService: makeAgentService(), logger });
    expect(Object.keys(agent)).toContain("agent.identity.get");
  });
});

describe("agent-handlers — agent.identity.get", () => {
  it("params 없으면 agentId: 'main' 기본값 반환", async () => {
    const handlers = buildAgentHandlers({ locale: "en", agentService: makeAgentService(), logger });
    const result = await handlers["agent.identity.get"]!({}) as Record<string, unknown>;
    expect(result["agentId"]).toBe("main");
    expect(result["name"]).toBe("main");
    expect(result["avatar"]).toBe("A");
  });

  it("sessionKey에서 agentId 추출", async () => {
    const handlers = buildAgentHandlers({ locale: "en", agentService: makeAgentService(), logger });
    const result = await handlers["agent.identity.get"]!({ sessionKey: "project:assistant:chat1" }) as Record<string, unknown>;
    expect(result["agentId"]).toBe("assistant");
  });

  it("I1~I4 sessionKey 는 core 파서 규칙으로 읽는다 — 정규화하고, project 키가 아니면 main (T-205)", async () => {
    const handlers = buildAgentHandlers({ locale: "en", agentService: makeAgentService(), logger });
    const agentIdOf = async (params: Record<string, unknown>) =>
      ((await handlers["agent.identity.get"]!(params)) as Record<string, unknown>)["agentId"];
    expect(await agentIdOf({ sessionKey: "project:Bot:x" })).toBe("bot");
    expect(await agentIdOf({ sessionKey: "project:bot" })).toBe("main");
    expect(await agentIdOf({ sessionKey: "daily:x" })).toBe("main");
    expect(await agentIdOf({ agentId: "a", sessionKey: "project:Bot:x" })).toBe("a");
  });

  it("agentId 명시 시 해당 값 반환", async () => {
    const handlers = buildAgentHandlers({ locale: "en", agentService: makeAgentService(), logger });
    const result = await handlers["agent.identity.get"]!({ agentId: "worker" }) as Record<string, unknown>;
    expect(result["agentId"]).toBe("worker");
  });

  it("잘못된 params 타입 시 INVALID_REQUEST 오류", async () => {
    const handlers = buildAgentHandlers({ locale: "en", agentService: makeAgentService(), logger });
    await expect(handlers["agent.identity.get"]!("not-an-object")).rejects.toMatchObject({
      gatewayError: { code: "INVALID_REQUEST" },
    });
  });

  it("T-033 C15 문자열이 아닌 agentId 는 프로필을 찾기 전에 거절한다", async () => {
    const handlers = buildAgentHandlers({ locale: "en", agentService: makeAgentService(), logger });
    await expect(handlers["agent.identity.get"]!({ agentId: 1 })).rejects.toMatchObject({
      gatewayError: {
        code: "INVALID_REQUEST",
        message: "invalid agent.identity.get params: agent.identity.get agentId must be a string",
      },
    });
  });

  // -------------------------------------------------------------------------
  // TC-2 (★핵심) — 쓰기 직후 읽기가 **재시작 없이** 최신값이어야 한다.
  //
  // 원 버그: `AgentIdentityConfig`가 게이트웨이 부팅 시 1회 로드한 스냅샷을 들고 있어,
  // `agents.*` CRUD로 만든 에이전트가 재시작 전까지 `{name:<id>, avatar:"A"}` 폴백으로만
  // 보였다. 아래는 **핸들러 인스턴스 하나**로 create→read→update→read→delete→read를 한다 —
  // 핸들러를 다시 만들면 스냅샷 버그를 재현할 수 없으므로 이 구성이 회귀 방지의 본체다.
  // -------------------------------------------------------------------------
  describe("agent.identity.get — CRUD 결과가 재시작 없이 반영된다", () => {
    let dir: string;
    let configPath: string;

    beforeEach(() => {
      dir = makeTempDir("sponge-identity-");
      configPath = path.join(dir, "sponge.config.json");
    });

    afterEach(() => cleanupDir(dir));

    it("create → update → delete가 같은 핸들러에서 즉시 보인다", async () => {
      const handlers = buildAgentHandlers({ locale: "en", agentService: makeAgentService(), configPath, logger });
      const read = async () =>
        (await handlers["agent.identity.get"]!({ agentId: "bot" })) as Record<string, unknown>;

      // TC-2-a — 생성 직후
      await createAgentProfile(configPath, "bot", { identity: { name: "코코", avatar: "🐤" } });
      expect(await read()).toMatchObject({ name: "코코", avatar: "🐤" });

      // TC-2-b — 수정 직후
      await updateAgentProfile(configPath, "bot", { identity: { name: "루루" } });
      expect(await read()).toMatchObject({ name: "루루" });

      // TC-2-c — 삭제 후에는 폴백
      await deleteAgentProfile(configPath, "bot");
      expect(await read()).toMatchObject({ agentId: "bot", name: "bot", avatar: "A" });
    });

    // TC-2-d
    it("없는 agentId는 폴백", async () => {
      const handlers = buildAgentHandlers({ locale: "en", agentService: makeAgentService(), configPath, logger });
      const result = (await handlers["agent.identity.get"]!({ agentId: "nobody" })) as Record<string, unknown>;
      expect(result).toMatchObject({ agentId: "nobody", name: "nobody", avatar: "A" });
    });

    // TC-2-e — 폴백의 사유가 로그로 구분된다.
    it("조회 로그에 found가 담긴다", async () => {
      const localLogger = new InMemoryStructuredLogger();
      const handlers = buildAgentHandlers({ locale: "en", agentService: makeAgentService(), configPath, logger: localLogger });

      await handlers["agent.identity.get"]!({ agentId: "bot" });
      await createAgentProfile(configPath, "bot", { identity: { name: "코코" } });
      await handlers["agent.identity.get"]!({ agentId: "bot" });

      const entries = localLogger.snapshot().filter((e) => e.event === "gateway.agent.identity.get");
      expect(entries.map((e) => e["found"])).toEqual([false, true]);
    });

    // TC-3 — sessionKey에서 agentId를 파생하는 기존 동작 회귀.
    it("sessionKey에서 agentId를 파생한다", async () => {
      const handlers = buildAgentHandlers({ locale: "en", agentService: makeAgentService(), configPath, logger });
      await createAgentProfile(configPath, "daily", { identity: { name: "데일리" } });
      const result = (await handlers["agent.identity.get"]!({
        sessionKey: "project:daily:cli:main",
      })) as Record<string, unknown>;
      expect(result).toMatchObject({ agentId: "daily", name: "데일리" });
    });
  });
});

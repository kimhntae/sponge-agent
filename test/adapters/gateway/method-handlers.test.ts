import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildGatewayMethodHandlers } from "../../../src/adapters/gateway/method-handlers.js";
import { MANUAL_RESPONSE } from "../../../src/adapters/gateway/handler-types.js";
import { buildFinalAgentPayload, mapRuntimeWaitToGatewayWait } from "../../../src/adapters/gateway/payloads.js";
import { flush } from "../../helpers/async.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { UsageAggregator } from "../../../src/platform/observability/usage.js";
import {
  ConfigCorruptError,
  ConfigNewerError,
  describeConfigWriteRefusal,
} from "../../../src/platform/config/config-file.js";

const testLogger = new InMemoryStructuredLogger();

function makeMinimalAgentService(): Parameters<typeof buildGatewayMethodHandlers>[0]["agentService"] {
  return {
    runAgent() { throw new Error("not used"); },
    startAgentRequest() { throw new Error("not used"); },
    async waitForRun() { return { runId: "x", status: "not_found" }; },
    abortRun() { return { runId: "x", status: "not_found", aborted: false }; },
    getSession() { return null; },
    getChatHistory() { return { status: "not_found", sessionKey: "x", messages: [] }; },
  } as unknown as Parameters<typeof buildGatewayMethodHandlers>[0]["agentService"];
}

describe("게이트웨이 메서드 핸들러", () => {
  it("project: 잘못된 params → INVALID_REQUEST 게이트웨이 에러", async () => {
    const handlers = buildGatewayMethodHandlers({ locale: "ko", logger: testLogger,
      agentService: makeMinimalAgentService(),
    });

    await expect(handlers["agent"]!({ message: "" })).rejects.toMatchObject({
      gatewayError: {
        code: "INVALID_REQUEST",
      },
      message: "invalid agent params: agent requires message",
    });
  });

  it("project: 동일 request id에 accepted 후 최종 응답 전송", async () => {
    const pushed: unknown[] = [];
    const handlers = buildGatewayMethodHandlers({ locale: "ko", logger: testLogger,
      agentService: {
        runAgent() { throw new Error("not used"); },
        startAgentRequest() {
          return {
            accepted: {
              runId: "run-1",
              acceptedAt: "2026-03-15T12:00:00.000Z",
              sessionId: "session-1",
              sessionKey: "project:main:main",
            },
            finalSnapshotPromise: Promise.resolve({
              runId: "run-1",
              status: "complete",
              startedAt: "2026-03-15T12:00:01.000Z",
              completedAt: "2026-03-15T12:00:02.000Z",
              result: { text: "done", attempt: 1, model: "default" },
            }),
          };
        },
        async waitForRun() { return { runId: "run-1", status: "not_found" }; },
        abortRun() { return { runId: "run-1", status: "not_found", aborted: false }; },
        getSession() { return null; },
        getChatHistory() { return { status: "not_found", sessionKey: "x", messages: [] }; },
      } as unknown as Parameters<typeof buildGatewayMethodHandlers>[0]["agentService"],
    });

    const result = await handlers["agent"]!(
      {
        message: "hello",
        sessionKey: "project:main:main",
      },
      {
        requestId: "req-1",
        connection: {
          connId: "conn-1",
          gateway: { registerRun() {} },
          push(frame: unknown) {
            pushed.push(frame);
          },
        } as unknown as import("../../../src/adapters/gateway/in-memory-ws-gateway.js").InMemoryWsConnection,
      },
    );

    expect(result).toBe(MANUAL_RESPONSE);
    expect(pushed[0]).toMatchObject({
      type: "res",
      id: "req-1",
      ok: true,
      payload: {
        runId: "run-1",
        status: "accepted",
      },
    });

    await flush();

    expect(pushed[1]).toMatchObject({
      type: "res",
      id: "req-1",
      ok: true,
      payload: {
        runId: "run-1",
        status: "ok",
        summary: "completed",
        result: {
          payloads: [{ text: "done" }],
        },
      },
    });
  });

  it("agent.wait: 런타임 스냅샷을 gateway wait payload로 변환", async () => {
    const handlers = buildGatewayMethodHandlers({ locale: "ko", logger: testLogger,
      agentService: {
        runAgent() { throw new Error(); },
        startAgentRequest() { throw new Error(); },
        async waitForRun(runId: string) {
          return {
            runId,
            status: "complete",
            startedAt: "2026-03-15T12:00:01.000Z",
            completedAt: "2026-03-15T12:00:02.000Z",
          };
        },
        abortRun() { return { runId: "x", status: "not_found", aborted: false }; },
        getSession() { return null; },
        getChatHistory() { return { status: "not_found", sessionKey: "x", messages: [] }; },
      } as unknown as Parameters<typeof buildGatewayMethodHandlers>[0]["agentService"],
    });

    await expect(handlers["agent.wait"]!({ runId: "run-2" })).resolves.toEqual({
      runId: "run-2",
      status: "ok",
      startedAt: "2026-03-15T12:00:01.000Z",
      endedAt: "2026-03-15T12:00:02.000Z",
    });
  });

  it("timeout·aborted·error 스냅샷 → gateway payload 변환", () => {
    expect(mapRuntimeWaitToGatewayWait({ runId: "run-3", status: "not_found" } as Parameters<typeof mapRuntimeWaitToGatewayWait>[0])).toEqual({
      runId: "run-3",
      status: "timeout",
    });

    expect(
      mapRuntimeWaitToGatewayWait({
        runId: "run-3b",
        status: "aborted",
        abortReason: "aborted",
        startedAt: "2026-03-15T12:00:01.000Z",
        completedAt: "2026-03-15T12:00:02.000Z",
        error: "run aborted",
      } as Parameters<typeof mapRuntimeWaitToGatewayWait>[0]),
    ).toEqual({
      runId: "run-3b",
      status: "aborted",
      startedAt: "2026-03-15T12:00:01.000Z",
      endedAt: "2026-03-15T12:00:02.000Z",
      summary: "run aborted",
    });

    expect(
      buildFinalAgentPayload({
        runId: "run-3c",
        status: "aborted",
        abortReason: "timeout",
        error: "run timed out",
      } as Parameters<typeof buildFinalAgentPayload>[0]),
    ).toEqual({
      ok: true,
      payload: {
        runId: "run-3c",
        status: "timeout",
        summary: "run timed out",
      },
    });

    expect(
      buildFinalAgentPayload({
        runId: "run-4",
        status: "error",
        startedAt: "2026-03-15T12:00:01.000Z",
        completedAt: "2026-03-15T12:00:02.000Z",
        error: "boom",
      } as Parameters<typeof buildFinalAgentPayload>[0]),
    ).toMatchObject({
      ok: false,
      payload: {
        runId: "run-4",
        status: "error",
        summary: "boom",
      },
      error: {
        code: "UNAVAILABLE",
      },
    });
  });

  it("agent.abort: params 검증 후 런타임 abort 응답 전달", async () => {
    const handlers = buildGatewayMethodHandlers({ locale: "ko", logger: testLogger,
      agentService: {
        runAgent() { throw new Error(); },
        startAgentRequest() { throw new Error(); },
        async waitForRun() { return { runId: "x", status: "not_found" }; },
        abortRun(runId: string) {
          return { runId, status: "aborted", aborted: true, reason: "aborted" };
        },
        getSession() { return null; },
        getChatHistory() { return { status: "not_found", sessionKey: "x", messages: [] }; },
      } as unknown as Parameters<typeof buildGatewayMethodHandlers>[0]["agentService"],
    });

    await expect(handlers["agent.abort"]!({ runId: "run-5" })).resolves.toEqual({
      runId: "run-5",
      status: "aborted",
      aborted: true,
      reason: "aborted",
    });

    await expect(handlers["agent.abort"]!({ runId: "" })).rejects.toMatchObject({
      gatewayError: {
        code: "INVALID_REQUEST",
      },
      message: "invalid agent.abort params: agent.abort requires runId",
    });
  });
});

describe("게이트웨이 메서드 핸들러 — models.list", () => {
  it("주입된 모델 프로파일 반환", async () => {
    const profiles = [
      { profileId: "claude-sonnet-5", provider: "anthropic", model: "claude-sonnet-5", isDefault: true },
      { profileId: "gpt-4o", provider: "openai", model: "gpt-4o", isDefault: false },
    ];
    const handlers = buildGatewayMethodHandlers({ locale: "ko", logger: testLogger, agentService: makeMinimalAgentService(), modelProfiles: profiles });
    const result = await handlers["models.list"]!({});
    expect(result).toEqual({ models: profiles, defaultModelMismatch: { matched: true } });
  });
});

describe("게이트웨이 메서드 핸들러 — agent.identity.get", () => {
  it("configPath의 프로필에서 identity를 반환한다 (CRUD와 같은 소스)", async () => {
    const { createAgentProfile } = await import("../../../src/platform/config/agent-profiles.js");
    const { makeTempDir, cleanupDir } = await import("../../helpers/temp-dir.js");
    const pathMod = await import("node:path");

    const dir = makeTempDir("sponge-mh-identity-");
    const configPath = pathMod.join(dir, "sponge.config.json");
    try {
      const handlers = buildGatewayMethodHandlers({ locale: "ko",
        logger: testLogger,
        agentService: makeMinimalAgentService(),
        configPath,
      });
      // 핸들러를 만든 **뒤에** 써도 보여야 한다 — 부팅 스냅샷이 없다는 뜻이다.
      await createAgentProfile(configPath, "main", { identity: { name: "My Bot", avatar: "🤖" } });

      const result = await handlers["agent.identity.get"]!({ agentId: "main" }) as Record<string, unknown>;
      expect(result["name"]).toBe("My Bot");
      expect(result["avatar"]).toBe("🤖");
    } finally {
      cleanupDir(dir);
    }
  });
});

describe("게이트웨이 메서드 핸들러 — send", () => {
  function makeAdapter() {
    const sent: Array<{ text: string; ctx: unknown }> = [];
    const adapter = {
      sendText: async (text: string, ctx: unknown) => { sent.push({ text, ctx }); },
      sendTyping: async () => {},
      start: async () => {},
      stop: async () => {},
    };
    return { adapter, sent };
  }

  it("sessionKey 제공 시 agentService의 appendAssistantMessage 호출", async () => {
    const { adapter } = makeAdapter();
    const channels = new Map([["telegram", adapter]]);
    const appendCalls: unknown[] = [];
    const agentService = {
      runAgent: () => { throw new Error("not used"); },
      startAgentRequest: () => { throw new Error("not used"); },
      waitForRun: async () => ({ runId: "x", status: "not_found" }),
      abortRun: () => ({ runId: "x", status: "not_found", aborted: false }),
      getSession: () => null,
      getChatHistory: () => ({ status: "not_found", sessionKey: "x", messages: [] }),
      appendAssistantMessage: async (sk: string, text: string, meta: unknown) => {
        appendCalls.push({ sk, text, meta });
      },
    } as unknown as Parameters<typeof buildGatewayMethodHandlers>[0]["agentService"];
    const handlers = buildGatewayMethodHandlers({ locale: "ko", logger: testLogger, agentService, channels });
    await handlers["send"]!({
      to: "user-123",
      message: "hi",
      idempotencyKey: "idem-mirror",
      sessionKey: "project:main:chat1",
    });
    expect(appendCalls).toHaveLength(1);
    expect((appendCalls[0] as Record<string, unknown>)["sk"]).toBe("project:main:chat1");
  });
});

// ── agents.* CRUD + sessions.patch (2026-08-29) ─────────────────────────────

describe("게이트웨이 메서드 핸들러 — agents.* CRUD", () => {
  function makeHandlers(configPath: string) {
    return buildGatewayMethodHandlers({ locale: "ko",
      logger: testLogger,
      agentService: makeMinimalAgentService(),
      configPath,
    });
  }

  it("create → list → update → delete 왕복", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-agents-rpc-"));
    const configPath = path.join(dir, "sponge.config.json");
    try {
      const h = makeHandlers(configPath);

      await h["agents.create"]!({ agentId: "writer", identity: { name: "글쓰기" } });
      expect(await h["agents.list"]!({})).toEqual({
        agents: [{ id: "writer", identity: { name: "글쓰기" } }],
      });

      await h["agents.update"]!({ agentId: "writer", identity: { name: "작가" } });
      expect(await h["agents.list"]!({})).toEqual({
        agents: [{ id: "writer", identity: { name: "작가" } }],
      });

      expect(await h["agents.delete"]!({ agentId: "writer" })).toEqual({ ok: true, id: "writer" });
      expect(await h["agents.list"]!({})).toEqual({ agents: [] });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  /** 없는 id에 ok를 돌려주면 UI가 "지웠다"고 표시하는데 아무 일도 없었던 상태가 된다. */
  it("없는 agentId 수정·삭제는 오류", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-agents-rpc-"));
    const configPath = path.join(dir, "sponge.config.json");
    try {
      const h = makeHandlers(configPath);
      await expect(h["agents.delete"]!({ agentId: "ghost" })).rejects.toMatchObject({
        gatewayError: { code: "INVALID_REQUEST", message: "unknown agentId: ghost" },
      });
      await expect(h["agents.update"]!({ agentId: "ghost", identity: { name: "x" } })).rejects.toMatchObject({
        gatewayError: { code: "INVALID_REQUEST", message: "unknown agentId: ghost" },
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("알 수 없는 필드는 거부한다 (TypeBox 경계)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-agents-rpc-"));
    const configPath = path.join(dir, "sponge.config.json");
    try {
      const h = makeHandlers(configPath);
      await expect(
        h["agents.create"]!({ agentId: "writer", bogusField: 1 }),
      ).rejects.toMatchObject({ gatewayError: { code: "INVALID_REQUEST" } });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ["newer", JSON.stringify({ version: 2 }), ConfigNewerError],
    ["corrupt", "[]", ConfigCorruptError],
  ] as const)("T-1637 C11 %s 설정이면 create·update·delete 가 ko 문장으로 거부하고 파일을 그대로 둔다", async (_name, raw, errorClass) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-agents-rpc-"));
    const configPath = path.join(dir, "sponge.config.json");
    try {
      fs.writeFileSync(configPath, raw, "utf-8");
      const h = makeHandlers(configPath);

      for (const call of [
        () => h["agents.create"]!({ agentId: "new" }),
        () => h["agents.update"]!({ agentId: "a", identity: { name: "m" } }),
        () => h["agents.delete"]!({ agentId: "a" }),
      ]) {
        const error = await call().then(
          () => { throw new Error("expected rejection"); },
          (e: unknown) => e as Error,
        );
        expect(error.cause).toBeInstanceOf(errorClass);
        const refusal = error.cause as ConfigNewerError | ConfigCorruptError;
        expect(error.message).toBe(describeConfigWriteRefusal(refusal, "ko"));
        expect(error.message).toMatch(/[가-힣]/);
        expect(fs.readFileSync(configPath, "utf-8")).toBe(raw);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  /** 쓸 곳을 모르는 채 노출하면 조용히 실패한다. */
  it("configPath 미주입이면 agents.*를 등록하지 않는다", () => {
    const h = buildGatewayMethodHandlers({ locale: "ko",
      logger: testLogger,
      agentService: makeMinimalAgentService(),
    });
    expect(h["agents.list"]).toBeUndefined();
  });

  /** T-277: 형태가 틀린 항목이 있으면 쓰기를 거절하고 어느 항목이 왜 틀렸는지 알린다. */
  it("G1·G2 형태가 틀린 항목이 있으면 create·update·delete 를 거절하고 항목을 알린다(파일 무수정)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-agents-rpc-"));
    const configPath = path.join(dir, "sponge.config.json");
    try {
      const raw = JSON.stringify({ agents: { list: [{ id: "a" }, { id: "hand", nickname: "x" }] } });
      fs.writeFileSync(configPath, raw, "utf-8");
      const h = makeHandlers(configPath);

      for (const call of [
        () => h["agents.create"]!({ agentId: "new" }),
        () => h["agents.update"]!({ agentId: "a", identity: { name: "m" } }),
        () => h["agents.delete"]!({ agentId: "a" }),
      ]) {
        const error = await call().then(
          () => { throw new Error("expected rejection"); },
          (e: unknown) => e as { gatewayError: { code: string; message: string; details?: { invalidEntries: unknown[] } } },
        );
        expect(error.gatewayError.code).toBe("INVALID_REQUEST");
        expect(error.gatewayError.message).toContain("malformed entries");
        expect(error.gatewayError.message).toContain("agents.list[1]");
        expect(error.gatewayError.message).not.toContain("already exists");
        expect(error.gatewayError.message).not.toContain("unknown agentId");
        expect(error.gatewayError.details?.invalidEntries).toEqual([
          expect.objectContaining({ location: "agents.list[1]", id: "hand" }),
        ]);
      }
      expect(fs.readFileSync(configPath, "utf-8")).toBe(raw);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("G3 정상 설정의 중복 create 는 기존 문구 그대로", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-agents-rpc-"));
    const configPath = path.join(dir, "sponge.config.json");
    try {
      const h = makeHandlers(configPath);
      await h["agents.create"]!({ agentId: "writer" });
      await expect(h["agents.create"]!({ agentId: "writer" })).rejects.toMatchObject({
        gatewayError: { code: "INVALID_REQUEST", message: "agent already exists: writer" },
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("T-336 primaryCandidate 가 chat.send 의 불일치 안내까지 닿는다", () => {
  it("저장된 모델이 목록에 없으면 chat.send 차단 응답의 대체 모델이 primary", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "method-handlers-t336-"));
    const configPath = path.join(dir, "sponge.config.json");
    fs.writeFileSync(configPath, JSON.stringify({ defaultModel: "gone/x" }), "utf-8");
    const profiles = [
      { profileId: "anthropic/a", provider: "anthropic", model: "a", isDefault: false },
      { profileId: "openai/b", provider: "openai", model: "b", isDefault: false },
    ];
    try {
      const handlers = buildGatewayMethodHandlers({
        locale: "ko",
        logger: testLogger,
        agentService: makeMinimalAgentService(),
        configPath,
        profilesAccessor: {
          // The accessor's decision (it holds models.primary): the substitute is the primary (T-346).
          getProfiles: async () => ({
            profiles,
            defaultModelMismatch: { matched: false, savedProfileId: "gone/x", fallbackProfileId: "openai/b" },
          }),
          getCachedProfiles: () => undefined,
          getContextWindow: () => undefined,
          pickerProfiles: (profiles) => [...profiles],
          refreshForPicker: async () => undefined,
          refreshIfStale: async () => undefined,
        },
      });
      const result = await handlers["chat.send"]!({ sessionKey: "s1", message: "hello" });
      expect(result).toMatchObject({ reason: "default-model-mismatch", fallbackProfileId: "openai/b" });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("T-423 isProjectRegistered 가 chat.send·agent 까지 닿는다", () => {
  it("C11 조립된 표로 보낸 chat.send·agent 가 지운 프로젝트의 세션이면 run 없이 거부된다", async () => {
    const handlers = buildGatewayMethodHandlers({
      locale: "en",
      logger: testLogger,
      // Runs would throw here, so a refusal is the only way these calls can resolve.
      agentService: makeMinimalAgentService(),
      isProjectRegistered: (id) => id !== "news",
    });

    const chat = await handlers["chat.send"]!({ sessionKey: "project:news:cli:main", message: "hello" });
    const agent = await handlers["agent"]!({ sessionKey: "project:news:cli:main", message: "hello" });

    for (const result of [chat, agent]) {
      expect(result).toMatchObject({ ok: false, reason: "project-deleted", projectId: "news" });
      expect((result as { text: string }).text).toContain("/project use");
    }
  });
});

describe("D19 (T-576) usage.get 은 세션 키를 sessionKey 로 싣는다", () => {
  it("집계 행마다 sessionKey 가 있고 옛 이름 profileId 는 없다", async () => {
    const usageAggregator = new UsageAggregator();
    usageAggregator.record({ sessionKey: "project:main:cli:main", model: "m1", inputTokens: 10, outputTokens: 5, recordedAt: 1 });
    const handlers = buildGatewayMethodHandlers({ locale: "ko", logger: testLogger, agentService: makeMinimalAgentService(), usageAggregator });

    const payload = (await handlers["usage.get"]!({})) as { aggregates: Array<Record<string, unknown>> };
    expect(payload.aggregates).toHaveLength(1);
    expect(payload.aggregates[0]).toMatchObject({ sessionKey: "project:main:cli:main", model: "m1", totalInputTokens: 10 });
    expect(payload.aggregates[0]).not.toHaveProperty("profileId");
  });
});

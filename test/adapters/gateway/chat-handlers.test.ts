import { describe, expect, vi, it } from "vitest";
import { buildChatHandlers } from "../../../src/adapters/gateway/handlers/chat-handlers.js";
import { MANUAL_RESPONSE } from "../../../src/adapters/gateway/handler-types.js";
import type { AgentServiceLike } from "../../../src/contracts/runtime.js";
import type { ProfilesAccessor } from "../../../src/contracts/models/profiles-accessor.js";
import { flush } from "../../helpers/async.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { saveDefaultModel } from "../../../src/platform/config/model-config.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildModelHandlers } from "../../../src/adapters/gateway/handlers/model-handlers.js";
import { createProfilesAccessor } from "../../../src/platform/models/profiles-accessor.js";
import { SHOWN_6, claude13, idsOf } from "../../helpers/claude-models.js";

function makeAgentService(overrides: Partial<AgentServiceLike> = {}): AgentServiceLike {
  return {
    runAgent: vi.fn().mockReturnValue({
      runId: "run-1",
      acceptedAt: "2026-03-28T00:00:00.000Z",
      sessionId: "session-1",
      sessionKey: "project:main:test-session",
    }),
    startAgentRequest: vi.fn().mockReturnValue({
      accepted: {
        runId: "run-1",
        acceptedAt: "2026-03-28T00:00:00.000Z",
        sessionId: "session-1",
        sessionKey: "project:main:test-session",
      },
      finalSnapshotPromise: Promise.resolve({
        runId: "run-1",
        status: "complete",
        result: { text: "hello", attempt: 1, model: "default" },
      }),
    }),
    waitForRun: vi.fn().mockResolvedValue({ runId: "run-1", status: "not_found" }),
    abortRun: vi.fn().mockReturnValue({ runId: "run-1", status: "not_found", aborted: false }),
    getSession: vi.fn().mockReturnValue(null),
    getChatHistory: vi.fn().mockReturnValue({ status: "not_found", sessionKey: "test-session", messages: [] }),
    appendAssistantMessage: vi.fn().mockResolvedValue(undefined),
    appendUserMessage: vi.fn().mockResolvedValue(undefined),
    abortSession: vi.fn().mockReturnValue({ aborted: false, runId: null }),
    ...overrides,
  } as AgentServiceLike;
}

const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  child: vi.fn().mockReturnThis(),
};

describe("chat.send", () => {
  it("sessionKey 누락 시 검증", async () => {
    const handlers = buildChatHandlers({ agentService: makeAgentService(), logger: logger as never });
    await expect(handlers["chat.send"]!({ message: "hi" })).rejects.toMatchObject({
      gatewayError: { code: "INVALID_REQUEST" },
    });
  });

  it("message 누락 시 검증", async () => {
    const handlers = buildChatHandlers({ agentService: makeAgentService(), logger: logger as never });
    await expect(handlers["chat.send"]!({ sessionKey: "s1", message: "" })).rejects.toMatchObject({
      gatewayError: { code: "INVALID_REQUEST" },
    });
  });

  it("T-2229 C4·T-2394 H12 보관소 참조를 끼운 pictures 는 거절하고 실행기에 닿지 않는다", async () => {
    const agentService = makeAgentService();
    const handlers = buildChatHandlers({ agentService, logger: logger as never });
    await expect(
      handlers["chat.send"]!({ sessionKey: "s1", message: "hi", pictures: [{ id: "2026-12-24/x.png", data: "AAAA" }] }),
    ).rejects.toMatchObject({ gatewayError: { code: "INVALID_REQUEST" } });
    expect(agentService.runAgent).not.toHaveBeenCalled();
    expect(agentService.startAgentRequest).not.toHaveBeenCalled();
  });

  it("T-033 C14 문자열 배열이 아닌 models 는 실행기에 넘기지 않고 거절한다", async () => {
    const agentService = makeAgentService();
    const handlers = buildChatHandlers({ agentService, logger: logger as never });
    await expect(handlers["chat.send"]!({ sessionKey: "s1", message: "hi", models: [1] })).rejects.toMatchObject({
      gatewayError: {
        code: "INVALID_REQUEST",
        message: "invalid chat.send params: chat.send models must be an array of strings",
      },
    });
    expect(agentService.runAgent).not.toHaveBeenCalled();
    expect(agentService.startAgentRequest).not.toHaveBeenCalled();
  });

  it("connection 없음: runAgent 호출 후 accepted payload 반환", async () => {
    const agentService = makeAgentService();
    const handlers = buildChatHandlers({ agentService, logger: logger as never });

    const result = await handlers["chat.send"]!({ sessionKey: "s1", message: "hello" });

    expect(agentService.runAgent).toHaveBeenCalledWith(expect.objectContaining({
      sessionKey: "s1",
      message: "hello",
    }));
    expect(result).toMatchObject({ runId: "run-1", status: "accepted" });
  });

  it("connection 있음: 2단계 응답 — accepted 후 최종", async () => {
    const pushed: unknown[] = [];
    const connection = {
      push: (frame: unknown) => pushed.push(frame),
      connId: "test-conn-1",
      gateway: { registerRun: vi.fn() },
    };
    const agentService = makeAgentService();
    const handlers = buildChatHandlers({ agentService, logger: logger as never });

    const result = await handlers["chat.send"]!(
      { sessionKey: "s1", message: "hello" },
      { connection: connection as never, requestId: "req-1" },
    );

    expect(result).toBe(MANUAL_RESPONSE);
    // R1-3: the run is registered to the submitting connection only — routing then sends its stream nowhere else
    // (in-memory-ws-gateway-routing W1 pins that a registered run never reaches another window of the same project).
    expect(connection.gateway.registerRun).toHaveBeenCalledTimes(1);
    expect(connection.gateway.registerRun).toHaveBeenCalledWith("run-1", "test-conn-1");
    expect(pushed).toHaveLength(1);
    expect(pushed[0]).toMatchObject({ type: "res", id: "req-1", ok: true, payload: { status: "accepted" } });

    await flush();

    expect(pushed).toHaveLength(2);
    expect(pushed[1]).toMatchObject({ type: "res", id: "req-1", ok: true, payload: { status: "ok" } });
  });
});

describe("chat.send — default model mismatch 차단", () => {
  const profiles = [{ profileId: "anthropic/claude-a", provider: "anthropic", model: "claude-a", isDefault: false }];

  function makeAccessor(): ProfilesAccessor {
    return {
      getProfiles: vi.fn().mockResolvedValue({
        profiles,
        defaultModelMismatch: {
          matched: false,
          savedProfileId: "anthropic/claude-sonnet-4-6-renamed-away",
          fallbackProfileId: "anthropic/claude-a",
        },
      }),
      getCachedProfiles: vi.fn().mockReturnValue(undefined),
      getContextWindow: vi.fn().mockReturnValue(undefined),
      pickerProfiles: (profiles) => [...profiles],
      refreshForPicker: vi.fn().mockResolvedValue(undefined),
      refreshIfStale: vi.fn().mockResolvedValue(undefined),
    };
  }

  it("mismatch + 첫 메시지(빈 히스토리) → 차단 응답, agentService 미호출", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "chat-handlers-test-"));
    const configPath = join(tmpDir, "sponge.config.json");
    try {
      await saveDefaultModel(configPath, "anthropic/claude-sonnet-4-6-renamed-away");
      const agentService = makeAgentService({
        getChatHistory: vi.fn().mockReturnValue({ status: "not_found", sessionKey: "s1", messages: [] }),
      });
      const handlers = buildChatHandlers({
        agentService,
        logger: logger as never,
        profilesAccessor: makeAccessor(),
        configPath,
      });

      const result = await handlers["chat.send"]!({ sessionKey: "s1", message: "hello" });

      expect(result).toMatchObject({
        ok: false,
        reason: "default-model-mismatch",
        savedProfileId: "anthropic/claude-sonnet-4-6-renamed-away",
        fallbackProfileId: "anthropic/claude-a",
      });
      expect(agentService.runAgent).not.toHaveBeenCalled();
      expect(agentService.startAgentRequest).not.toHaveBeenCalled();
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("mismatch + 2번째 이상 메시지(히스토리 존재) → 차단 없이 정상 진행", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "chat-handlers-test-"));
    const configPath = join(tmpDir, "sponge.config.json");
    try {
      await saveDefaultModel(configPath, "anthropic/claude-sonnet-4-6-renamed-away");
      const agentService = makeAgentService({
        getChatHistory: vi.fn().mockReturnValue({
          status: "ok",
          sessionKey: "s1",
          messages: [{ role: "user", content: "prev" }],
        }),
      });
      const handlers = buildChatHandlers({
        agentService,
        logger: logger as never,
        profilesAccessor: makeAccessor(),
        configPath,
      });

      const result = await handlers["chat.send"]!({ sessionKey: "s1", message: "hello" });

      expect(agentService.runAgent).toHaveBeenCalled();
      expect(result).toMatchObject({ runId: "run-1", status: "accepted" });
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("matched 상태 → 차단 없이 정상 진행", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "chat-handlers-test-"));
    const configPath = join(tmpDir, "sponge.config.json");
    try {
      await saveDefaultModel(configPath, "anthropic/claude-a");
      const agentService = makeAgentService({
        getChatHistory: vi.fn().mockReturnValue({ status: "not_found", sessionKey: "s1", messages: [] }),
      });
      const accessor: ProfilesAccessor = {
        getProfiles: vi.fn().mockResolvedValue({ profiles, defaultModelMismatch: { matched: true } }),
        getCachedProfiles: vi.fn().mockReturnValue(undefined),
        getContextWindow: vi.fn().mockReturnValue(undefined),
        pickerProfiles: (profiles) => [...profiles],
        refreshForPicker: vi.fn().mockResolvedValue(undefined),
        refreshIfStale: vi.fn().mockResolvedValue(undefined),
      };
      const handlers = buildChatHandlers({
        agentService,
        logger: logger as never,
        profilesAccessor: accessor,
        configPath,
      });

      const result = await handlers["chat.send"]!({ sessionKey: "s1", message: "hello" });

      expect(agentService.runAgent).toHaveBeenCalled();
      expect(result).toMatchObject({ runId: "run-1", status: "accepted" });
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("chat.abort", () => {
  it("sessionKey 누락 시 검증", async () => {
    const handlers = buildChatHandlers({ agentService: makeAgentService(), logger: logger as never });
    await expect(handlers["chat.abort"]!({})).rejects.toMatchObject({
      gatewayError: { code: "INVALID_REQUEST" },
    });
  });

  it("활성 run 없을 때 aborted: false 반환", async () => {
    const agentService = makeAgentService({
      abortSession: vi.fn().mockReturnValue({ aborted: false, runId: null }),
    });
    const handlers = buildChatHandlers({ agentService, logger: logger as never });

    const result = await handlers["chat.abort"]!({ sessionKey: "s1" });
    expect(result).toEqual({ aborted: false, runId: null });
  });

  it("활성 run 발견 시 runId와 함께 aborted: true 반환", async () => {
    const agentService = makeAgentService({
      abortSession: vi.fn().mockReturnValue({ aborted: true, runId: "run-42" }),
    });
    const handlers = buildChatHandlers({ agentService, logger: logger as never });

    const result = await handlers["chat.abort"]!({ sessionKey: "s1", reason: "user" });
    expect(result).toEqual({ aborted: true, runId: "run-42" });
    expect(agentService.abortSession).toHaveBeenCalledWith("s1", { reason: "user" });
  });
});

describe("chat.inject", () => {
  it("sessionKey 누락 시 검증", async () => {
    const handlers = buildChatHandlers({ agentService: makeAgentService(), logger: logger as never });
    await expect(handlers["chat.inject"]!({ role: "user", content: "hi" })).rejects.toMatchObject({
      gatewayError: { code: "INVALID_REQUEST" },
    });
  });

  it("유효하지 않은 role 검증", async () => {
    const handlers = buildChatHandlers({ agentService: makeAgentService(), logger: logger as never });
    await expect(handlers["chat.inject"]!({ sessionKey: "s1", role: "system", content: "hi" })).rejects.toMatchObject({
      gatewayError: { code: "INVALID_REQUEST" },
    });
  });

  it("role=assistant → appendAssistantMessage 호출", async () => {
    const agentService = makeAgentService();
    const handlers = buildChatHandlers({ agentService, logger: logger as never });

    const result = await handlers["chat.inject"]!({ sessionKey: "s1", role: "assistant", content: "I said hi" });

    expect(agentService.appendAssistantMessage).toHaveBeenCalledWith("s1", "I said hi");
    expect(result).toEqual({ injected: true, sessionKey: "s1" });
  });

  it("role=user → appendUserMessage 호출", async () => {
    const agentService = makeAgentService();
    const handlers = buildChatHandlers({ agentService, logger: logger as never });

    const result = await handlers["chat.inject"]!({ sessionKey: "s1", role: "user", content: "user said hi" });

    expect(agentService.appendUserMessage).toHaveBeenCalledWith("s1", "user said hi");
    expect(result).toEqual({ injected: true, sessionKey: "s1" });
  });
});

describe("chat.inject — 레인 뒤 쓰기를 기다리지 않는다 (T-1531)", () => {
  it.each(["assistant", "user"] as const)("CI1 role=%s: 쓰기가 끝나지 않아도 응답은 바로 { injected, sessionKey }", async (role) => {
    const never = new Promise<void>(() => undefined);
    const agentService = makeAgentService({
      appendAssistantMessage: vi.fn().mockReturnValue(never),
      appendUserMessage: vi.fn().mockReturnValue(never),
    });
    const handlers = buildChatHandlers({ agentService, logger: logger as never });
    const result = await handlers["chat.inject"]!({ sessionKey: "s1", role, content: "hi" });
    expect(result).toEqual({ injected: true, sessionKey: "s1" });
    const called = role === "assistant" ? agentService.appendAssistantMessage : agentService.appendUserMessage;
    const other = role === "assistant" ? agentService.appendUserMessage : agentService.appendAssistantMessage;
    expect(called).toHaveBeenCalledTimes(1);
    expect(other).not.toHaveBeenCalled();
  });

  it("CI2 쓰기가 reject 해도 응답은 그대로, gateway.chat.inject_failed 경고 1건", async () => {
    const structured = new InMemoryStructuredLogger();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const agentService = makeAgentService({ appendUserMessage: vi.fn().mockRejectedValue(new Error("disk full")) });
      const handlers = buildChatHandlers({ agentService, logger: structured });
      const result = await handlers["chat.inject"]!({ sessionKey: "s1", role: "user", content: "hi" });
      expect(result).toEqual({ injected: true, sessionKey: "s1" });
      await new Promise((r) => setTimeout(r, 0));
      const failures = structured.snapshot().filter((e) => e.event === "gateway.chat.inject_failed");
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatchObject({ level: "warn", sessionKey: "s1", error: "disk full" });
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});


describe("T-336 chat.send 차단 안내의 대체 모델 = 실행 기본", () => {
  const list = [
    { profileId: "anthropic/a", provider: "anthropic", model: "a", isDefault: false },
    { profileId: "openai/b", provider: "openai", model: "b", isDefault: false },
  ];
  // The accessor decides the mismatch and its substitute (models.primary, else the first profile — T-346).
  const accessor = (fallbackProfileId: string): ProfilesAccessor => ({
    getProfiles: vi
      .fn()
      .mockResolvedValue({ profiles: list, defaultModelMismatch: { matched: false, savedProfileId: "gone/x", fallbackProfileId } }),
    getCachedProfiles: vi.fn().mockReturnValue(undefined),
    getContextWindow: vi.fn().mockReturnValue(undefined),
    pickerProfiles: (profiles) => [...profiles],
    refreshForPicker: vi.fn().mockResolvedValue(undefined),
    refreshIfStale: vi.fn().mockResolvedValue(undefined),
  });

  async function send(primaryCandidate?: { provider: string; model: string }): Promise<unknown> {
    const tmpDir = await mkdtemp(join(tmpdir(), "chat-handlers-t336-"));
    const configPath = join(tmpDir, "sponge.config.json");
    try {
      await saveDefaultModel(configPath, "gone/x");
      const agentService = makeAgentService({
        getChatHistory: vi.fn().mockReturnValue({ status: "not_found", sessionKey: "s1", messages: [] }),
      });
      const handlers = buildChatHandlers({
        agentService,
        logger: logger as never,
        profilesAccessor: accessor(primaryCandidate ? `${primaryCandidate.provider}/${primaryCandidate.model}` : "anthropic/a"),
        configPath,
      });
      return await handlers["chat.send"]!({ sessionKey: "s1", message: "hello" });
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  }

  it("models.primary 를 받으면 그 모델을 대체 모델로 안내한다", async () => {
    expect(await send({ provider: "openai", model: "b" })).toMatchObject({
      reason: "default-model-mismatch",
      savedProfileId: "gone/x",
      fallbackProfileId: "openai/b",
    });
  });

  it("models.primary 가 없으면 첫 항목", async () => {
    expect(await send()).toMatchObject({ fallbackProfileId: "anthropic/a" });
  });
});

describe("T-423 chat.send — 지운 프로젝트의 세션은 실행하지 않는다", () => {
  const deletedKey = "project:news:cli:main";
  const admission = { isProjectRegistered: (id: string) => id !== "news", locale: "ko" as const };

  it("C4 연결 없음 — 거부 응답, agentService 미호출", async () => {
    const agentService = makeAgentService();
    const handlers = buildChatHandlers({ agentService, logger: logger as never, admission });

    const result = await handlers["chat.send"]!({ sessionKey: deletedKey, message: "hello" });

    expect(result).toMatchObject({ ok: false, reason: "project-deleted", projectId: "news" });
    expect((result as { text: string }).text).toContain("/project use");
    expect(agentService.runAgent).not.toHaveBeenCalled();
    expect(agentService.startAgentRequest).not.toHaveBeenCalled();
  });

  it("C6 연결 있음 — 거부 응답, run 등록·push 없음", async () => {
    const pushed: unknown[] = [];
    const connection = { push: (frame: unknown) => pushed.push(frame), connId: "c1", gateway: { registerRun: vi.fn() } };
    const agentService = makeAgentService();
    const handlers = buildChatHandlers({ agentService, logger: logger as never, admission });

    const result = await handlers["chat.send"]!(
      { sessionKey: deletedKey, message: "hello" },
      { connection: connection as never, requestId: "req-1" },
    );

    expect(result).toMatchObject({ ok: false, reason: "project-deleted", projectId: "news" });
    expect(agentService.runAgent).not.toHaveBeenCalled();
    expect(agentService.startAgentRequest).not.toHaveBeenCalled();
    expect(connection.gateway.registerRun).not.toHaveBeenCalled();
    expect(pushed).toHaveLength(0);
  });

  it("C5 등록된 프로젝트의 키 — 기존과 같이 accepted, agentService 1회", async () => {
    const agentService = makeAgentService();
    const handlers = buildChatHandlers({ agentService, logger: logger as never, admission });

    const result = await handlers["chat.send"]!({ sessionKey: "project:daily:cli:main", message: "hello" });

    expect(agentService.runAgent).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ runId: "run-1", status: "accepted" });
  });

  it("C10 기본 모델 불일치 첫 메시지와 겹쳐도 run 0회 — 삭제 거부가 먼저다", async () => {
    const accessor: ProfilesAccessor = {
      getProfiles: vi.fn().mockResolvedValue({
        profiles: [],
        defaultModelMismatch: { matched: false, savedProfileId: "a/gone", fallbackProfileId: "a/b" },
      }),
      getCachedProfiles: vi.fn().mockReturnValue(undefined),
      getContextWindow: vi.fn().mockReturnValue(undefined),
      pickerProfiles: (profiles) => [...profiles],
      refreshForPicker: vi.fn().mockResolvedValue(undefined),
      refreshIfStale: vi.fn().mockResolvedValue(undefined),
    };
    const agentService = makeAgentService();
    const handlers = buildChatHandlers({
      agentService,
      logger: logger as never,
      profilesAccessor: accessor,
      configPath: "/nonexistent/sponge.config.json",
      admission,
    });

    const result = await handlers["chat.send"]!({ sessionKey: deletedKey, message: "hello" });

    expect(result).toMatchObject({ ok: false, reason: "project-deleted" });
    expect(agentService.runAgent).not.toHaveBeenCalled();
    expect(agentService.startAgentRequest).not.toHaveBeenCalled();
  });
});

describe("chat.send — 대화 기록 줄의 채널 (T-942 D17)", () => {
  it("T-01 chat.send 의 run 은 channel cli 로 — connection 없음·있음 두 경로 모두", async () => {
    const agentService = makeAgentService();
    const handlers = buildChatHandlers({ agentService, logger: logger as never });
    await handlers["chat.send"]!({ sessionKey: "s1", message: "hello" });
    const connection = { push: () => {}, connId: "c-1", gateway: { registerRun: vi.fn() } };
    await handlers["chat.send"]!({ sessionKey: "s1", message: "hello" }, { connection: connection as never, requestId: "req-1" });
    await flush();

    expect(agentService.runAgent).toHaveBeenCalledWith(expect.objectContaining({ channel: "cli" }));
    expect(agentService.startAgentRequest).toHaveBeenCalledWith(expect.objectContaining({ channel: "cli" }));
  });
});

describe("skill.new — /skills new 의 사용자 턴을 Gateway 가 만든다 (T-1189)", () => {
  const deletedKey = "project:news:cli:main";
  const admission = { isProjectRegistered: (id: string) => id !== "news", locale: "ko" as const };
  const TURN = "draft mcp__sponge__skill_create for deploy-check";

  it("주입되지 않으면 skill.new 를 등록하지 않는다", () => {
    const handlers = buildChatHandlers({ agentService: makeAgentService(), logger: logger as never });
    expect(handlers["skill.new"]).toBeUndefined();
  });

  it("K17 name 이 없으면 실행 없이 거절한다", async () => {
    const agentService = makeAgentService();
    const skillNewTurn = vi.fn(async () => TURN);
    const handlers = buildChatHandlers({ agentService, logger: logger as never, skillNewTurn });
    await expect(handlers["skill.new"]!({ sessionKey: "s1" })).rejects.toMatchObject({
      gatewayError: { code: "INVALID_REQUEST" },
    });
    expect(skillNewTurn).not.toHaveBeenCalled();
    expect(agentService.runAgent).not.toHaveBeenCalled();
  });

  it("K20 삭제된 프로젝트의 세션 — 거부 응답, run 0회, 문장 조립 0회", async () => {
    const pushed: unknown[] = [];
    const connection = { push: (frame: unknown) => pushed.push(frame), connId: "c1", gateway: { registerRun: vi.fn() } };
    const agentService = makeAgentService();
    const skillNewTurn = vi.fn(async () => TURN);
    const handlers = buildChatHandlers({ agentService, logger: logger as never, admission, skillNewTurn });

    const result = await handlers["skill.new"]!(
      { sessionKey: deletedKey, name: "deploy-check" },
      { connection: connection as never, requestId: "req-1" },
    );

    expect(result).toMatchObject({ ok: false, reason: "project-deleted", projectId: "news" });
    expect(skillNewTurn).not.toHaveBeenCalled();
    expect(agentService.runAgent).not.toHaveBeenCalled();
    expect(agentService.startAgentRequest).not.toHaveBeenCalled();
    expect(pushed).toHaveLength(0);
  });

  it("K21 살아 있는 세션 — 조립한 문장이 사용자 턴으로 run 1회, channel cli, accepted 다음 final", async () => {
    const pushed: unknown[] = [];
    const connection = { push: (frame: unknown) => pushed.push(frame), connId: "c1", gateway: { registerRun: vi.fn() } };
    const agentService = makeAgentService();
    const skillNewTurn = vi.fn(async () => TURN);
    const handlers = buildChatHandlers({ agentService, logger: logger as never, admission, skillNewTurn });

    const result = await handlers["skill.new"]!(
      { sessionKey: "project:daily:cli:main", name: "deploy-check" },
      { connection: connection as never, requestId: "req-1" },
    );

    expect(result).toBe(MANUAL_RESPONSE);
    expect(skillNewTurn).toHaveBeenCalledWith("deploy-check");
    expect(agentService.startAgentRequest).toHaveBeenCalledTimes(1);
    expect(agentService.startAgentRequest).toHaveBeenCalledWith(
      expect.objectContaining({ sessionKey: "project:daily:cli:main", message: TURN, channel: "cli" }),
    );
    expect(pushed[0]).toMatchObject({ type: "res", id: "req-1", ok: true, payload: { status: "accepted" } });
    await flush();
    expect(pushed[1]).toMatchObject({ type: "res", id: "req-1", ok: true, payload: { status: "ok" } });
  });

  it("K21 연결 없음 — runAgent 1회, accepted payload", async () => {
    const agentService = makeAgentService();
    const handlers = buildChatHandlers({ agentService, logger: logger as never, skillNewTurn: async () => TURN });
    const result = await handlers["skill.new"]!({ sessionKey: "s1", name: "x" });
    expect(agentService.runAgent).toHaveBeenCalledWith(expect.objectContaining({ message: TURN, channel: "cli" }));
    expect(result).toMatchObject({ runId: "run-1", status: "accepted" });
  });

  it("T-2321 H1 purpose 가 공백뿐이면 이름만으로 만든다", async () => {
    const skillNewTurn = vi.fn(async () => TURN);
    const handlers = buildChatHandlers({ agentService: makeAgentService(), logger: logger as never, skillNewTurn });
    await handlers["skill.new"]!({ sessionKey: "s1", name: "deploy-check", purpose: "  " });
    expect(skillNewTurn.mock.calls).toEqual([["deploy-check"]]);
  });

  it.each(["연결 있음", "연결 없음"])("T-2321 H2 purpose 를 문장 조립에 넘기고 그 글로 run 1회 (%s)", async (label) => {
    const connection = { push: vi.fn(), connId: "c1", gateway: { registerRun: vi.fn() } };
    const agentService = makeAgentService();
    const skillNewTurn = vi.fn(async (_name: string, purpose?: string) => `${TURN} ${String(purpose)}`);
    const handlers = buildChatHandlers({ agentService, logger: logger as never, admission, skillNewTurn });
    const connected = label === "연결 있음";
    await handlers["skill.new"]!(
      { sessionKey: "project:daily:cli:main", name: "deploy-check", purpose: "배포 전 점검" },
      connected ? { connection: connection as never, requestId: "req-1" } : {},
    );
    expect(skillNewTurn.mock.calls).toEqual([["deploy-check", "배포 전 점검"]]);
    const start = connected ? agentService.startAgentRequest : agentService.runAgent;
    expect(start).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ message: `${TURN} 배포 전 점검`, channel: "cli" }));
  });

  it("T-2321 H3·H4 문자열이 아닌 purpose 와 삭제된 프로젝트는 조립도 run 도 없이 거절한다", async () => {
    const agentService = makeAgentService();
    const skillNewTurn = vi.fn(async () => TURN);
    const handlers = buildChatHandlers({ agentService, logger: logger as never, admission, skillNewTurn });
    await expect(handlers["skill.new"]!({ sessionKey: "s1", name: "x", purpose: 3 })).rejects.toMatchObject({
      gatewayError: { code: "INVALID_REQUEST" },
    });
    expect(await handlers["skill.new"]!({ sessionKey: deletedKey, name: "x", purpose: "글" })).toMatchObject({
      ok: false,
      reason: "project-deleted",
    });
    expect(skillNewTurn).not.toHaveBeenCalled();
    expect(agentService.runAgent).not.toHaveBeenCalled();
    expect(agentService.startAgentRequest).not.toHaveBeenCalled();
  });

  it("K22 빈 세션 + 기본 모델 불일치여도 차단 없이 run 1회 (D6)", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "chat-handlers-skill-new-"));
    const configPath = join(tmpDir, "sponge.config.json");
    try {
      await saveDefaultModel(configPath, "anthropic/gone");
      const accessor: ProfilesAccessor = {
        getProfiles: vi.fn().mockResolvedValue({
          profiles: [],
          defaultModelMismatch: { matched: false, savedProfileId: "anthropic/gone", fallbackProfileId: "a/b" },
        }),
        getCachedProfiles: vi.fn().mockReturnValue(undefined),
        getContextWindow: vi.fn().mockReturnValue(undefined),
        pickerProfiles: (profiles) => [...profiles],
        refreshForPicker: vi.fn().mockResolvedValue(undefined),
        refreshIfStale: vi.fn().mockResolvedValue(undefined),
      };
      const agentService = makeAgentService();
      const handlers = buildChatHandlers({
        agentService,
        logger: logger as never,
        profilesAccessor: accessor,
        configPath,
        skillNewTurn: async () => TURN,
      });

      const result = await handlers["skill.new"]!({ sessionKey: "s1", name: "x" });

      expect(result).not.toMatchObject({ reason: "default-model-mismatch" });
      expect(agentService.runAgent).toHaveBeenCalledTimes(1);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("chat.send 와 화면에서 숨은 모델 (T-2164)", () => {
  async function send(savedModel: string) {
    const dir = await mkdtemp(join(tmpdir(), "chat-handlers-t2164-"));
    const configPath = join(dir, "sponge.config.json");
    const log = new InMemoryStructuredLogger();
    try {
      await saveDefaultModel(configPath, savedModel);
      const profilesAccessor = createProfilesAccessor({
        modelProfiles: [],
        fetchProfiles: async () => claude13(),
        logger: log,
        configPath,
      });
      const agentService = makeAgentService({
        getChatHistory: vi.fn().mockReturnValue({ status: "not_found", sessionKey: "s1", messages: [] }),
      });
      const chat = buildChatHandlers({ agentService, logger: log, profilesAccessor, configPath });
      const models = buildModelHandlers({ locale: "ko", modelProfiles: [], logger: log, configPath, profilesAccessor });
      const answer = await chat["chat.send"]!({ sessionKey: "s1", message: "hello" });
      const listed = ((await models["models.list"]!({})) as { models: ReturnType<typeof claude13> }).models;
      return { answer, listed, agentService };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  it("H3 저장한 기본이 숨는 모델이어도 첫 메시지가 실행된다", async () => {
    const { answer, agentService } = await send("claude-opus-4-7");
    expect(answer).not.toMatchObject({ reason: "default-model-mismatch" });
    expect(agentService.runAgent).toHaveBeenCalledTimes(1);
  });

  it("H4 저장한 모델이 사라져 막힐 때 주는 목록은 models.list 와 같고 대체 모델이 들어 있다", async () => {
    const { answer, listed, agentService } = await send("claude-opus-0-1");
    const blocked = answer as { reason: string; fallbackProfileId: string; profiles: ReturnType<typeof claude13> };
    expect(blocked.reason).toBe("default-model-mismatch");
    expect(blocked.profiles).toEqual(listed);
    expect(idsOf(blocked.profiles)).toEqual(SHOWN_6);
    expect(idsOf(blocked.profiles)).toContain(blocked.fallbackProfileId);
    expect(agentService.runAgent).not.toHaveBeenCalled();
  });
});

describe("T-2233 chat.send — 꺼진 내장 스킬을 `/이름` 으로 부르면 모델 없이 답한다 (D11)", () => {
  const KEY = "project:alpha:cli:main";
  function setup(options: { off?: string[]; locale?: "ko" | "en"; extra?: Partial<Parameters<typeof buildChatHandlers>[0]> } = {}) {
    const agentService = makeAgentService();
    const isTurnedOff = vi.fn(async (_sessionKey: string, name: string) => (options.off ?? ["weather"]).includes(name));
    const handlers = buildChatHandlers({
      agentService,
      logger: logger as never,
      turnedOffSkills: { admin: { isTurnedOff }, locale: options.locale ?? "ko" },
      ...options.extra,
    });
    const send = (message: string, context?: Parameters<(typeof handlers)[string]>[1]) =>
      handlers["chat.send"]!({ sessionKey: KEY, message }, context);
    const expectNoRun = () => {
      expect(agentService.runAgent).not.toHaveBeenCalled();
      expect(agentService.startAgentRequest).not.toHaveBeenCalled();
    };
    return { agentService, send, expectNoRun };
  }
  const REFUSED = { ok: false, reason: "skill-turned-off", name: "weather", text: expect.stringContaining("/skills on weather") };

  it.each(["/weather 서울", "/weather"])("T-2233 N1 %s — 연결이 있든 없든 실행 없이 켜는 명령을 답한다", async (message) => {
    const bare = setup();
    expect(await bare.send(message)).toEqual(REFUSED);
    bare.expectNoRun();

    const push = vi.fn();
    const registerRun = vi.fn();
    const connected = setup();
    const connection = { push, connId: "c1", gateway: { registerRun } };
    expect(await connected.send(message, { connection: connection as never, requestId: "r1" })).toEqual(REFUSED);
    connected.expectNoRun();
    expect(push).not.toHaveBeenCalled();
    expect(registerRun).not.toHaveBeenCalled();
  });

  it.each(["서울 날씨 알려줘", "weather 스킬로 알려줘", "이거 봐 /weather 서울"])("T-2233 N2 보통 메시지는 그대로 실행한다: %s", async (message) => {
    const { agentService, send } = setup();
    expect(await send(message)).toMatchObject({ runId: "run-1" });
    expect(agentService.runAgent).toHaveBeenCalledTimes(1);
    expect(agentService.runAgent).toHaveBeenCalledWith(expect.objectContaining({ message }));
  });

  it.each(["/weather 서울", "/ghost"])("T-2233 N3 꺼지지 않은 `/이름` 은 그대로 실행한다: %s", async (message) => {
    const { agentService, send } = setup({ off: [] });
    expect(await send(message)).toMatchObject({ runId: "run-1" });
    expect(agentService.runAgent).toHaveBeenCalledTimes(1);
    expect(agentService.runAgent).toHaveBeenCalledWith(expect.objectContaining({ message }));
  });

  it("T-2233 N5 지운 프로젝트 확인이 먼저다", async () => {
    const { send, expectNoRun } = setup({ extra: { admission: { isProjectRegistered: () => false, locale: "ko" } } });
    expect(await send("/weather")).toMatchObject({ ok: false, reason: "project-deleted" });
    expectNoRun();
  });

  it("T-2233 N5 기본 모델이 어긋나 있어도 모델 고르기 대신 꺼짐을 답한다", async () => {
    const dir = await mkdtemp(join(tmpdir(), "chat-handlers-t2233-"));
    try {
      const configPath = join(dir, "sponge.config.json");
      await saveDefaultModel(configPath, "gone/x");
      const profiles = [{ profileId: "anthropic/a", provider: "anthropic", model: "a" }];
      const profilesAccessor = {
        getProfiles: vi.fn().mockResolvedValue({
          profiles,
          defaultModelMismatch: { savedProfileId: "gone/x", fallbackProfileId: "anthropic/a" },
        }),
        pickerProfiles: () => profiles,
      } as unknown as ProfilesAccessor;
      const { send, expectNoRun } = setup({ extra: { profilesAccessor, configPath } });
      // 양성 대조: 같은 상태에서 보통 메시지는 모델 고르기로 막힌다.
      expect(await send("안녕")).toMatchObject({ reason: "default-model-mismatch" });
      expect(await send("/weather")).toEqual(REFUSED);
      expectNoRun();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("T-2233 N6 문장은 표시 언어를 따른다", async () => {
    const [ko, en] = (await Promise.all((["ko", "en"] as const).map((locale) => setup({ locale }).send("/weather")))) as Array<{ text: string }>;
    for (const answer of [ko!, en!]) expect(answer).toEqual(REFUSED);
    expect(en!.text).not.toBe(ko!.text);
    expect(en!.text).not.toMatch(/[가-힣]/);
  });
});

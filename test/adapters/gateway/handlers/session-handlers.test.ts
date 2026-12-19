import { describe, expect, it } from "vitest";
import { buildSessionHandlers } from "../../../../src/adapters/gateway/handlers/session-handlers.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { makeAgentService } from "../../../helpers/mock-agent-service.js";

const logger = new InMemoryStructuredLogger();

describe("session-handlers — sessions.get", () => {
  it("파라미터 누락 시 INVALID_REQUEST 오류", async () => {
    const handlers = buildSessionHandlers({ agentService: makeAgentService(), logger });
    await expect(handlers["sessions.get"]!({})).rejects.toMatchObject({
      gatewayError: { code: "INVALID_REQUEST" },
    });
  });

  it("세션 없으면 not_found 반환", async () => {
    const handlers = buildSessionHandlers({ agentService: makeAgentService(), logger });
    const result = await handlers["sessions.get"]!({ sessionKey: "project:main:missing" });
    expect(result).toEqual({ status: "not_found", sessionKey: "project:main:missing" });
  });

  it("세션 있으면 status: ok + session 반환", async () => {
    const session = { key: "project:main:chat", totalRuns: 3, lastRunAt: "2026-04-04T00:00:00.000Z" };
    const handlers = buildSessionHandlers({
      agentService: makeAgentService({ getSession: () => session as never }),
      logger,
    });
    const result = await handlers["sessions.get"]!({ sessionKey: "project:main:chat" }) as Record<string, unknown>;
    expect(result["status"]).toBe("ok");
    expect(result["session"]).toEqual(session);
  });
});

describe("session-handlers — chat.history", () => {
  it("파라미터 누락 시 INVALID_REQUEST 오류", async () => {
    const handlers = buildSessionHandlers({ agentService: makeAgentService(), logger });
    await expect(handlers["chat.history"]!({})).rejects.toMatchObject({
      gatewayError: { code: "INVALID_REQUEST" },
    });
  });

  it("세션 없으면 not_found 반환", async () => {
    const handlers = buildSessionHandlers({ agentService: makeAgentService(), logger });
    const result = await handlers["chat.history"]!({ sessionKey: "project:main:missing" }) as Record<string, unknown>;
    expect(result["status"]).toBe("not_found");
    expect(result["messages"]).toEqual([]);
  });

  it("메시지 반환", async () => {
    const messages = [
      { role: "user" as const, text: "hello", runId: "run-1" },
      { role: "assistant" as const, text: "world", runId: "run-1" },
    ];
    const handlers = buildSessionHandlers({
      agentService: makeAgentService({
        getChatHistory: () => ({ status: "ok" as const, sessionKey: "project:main:chat", messages, newerLines: 0 }),
      }),
      logger,
    });
    const result = await handlers["chat.history"]!({ sessionKey: "project:main:chat" }) as Record<string, unknown>;
    expect(result["status"]).toBe("ok");
    expect(result["messages"]).toHaveLength(2);
  });

  it("limit 파라미터 전달", async () => {
    const getChatHistoryCalls: unknown[] = [];
    const handlers = buildSessionHandlers({
      agentService: makeAgentService({
        getChatHistory: (sk: string, opts: unknown) => {
          getChatHistoryCalls.push({ sk, opts });
          return { status: "ok" as const, sessionKey: sk, messages: [], newerLines: 0 };
        },
      }),
      logger,
    });
    await handlers["chat.history"]!({ sessionKey: "project:main:chat", limit: 5 });
    expect((getChatHistoryCalls[0] as Record<string, unknown>)["opts"]).toMatchObject({ limit: 5 });
  });

  it("T-1305 chat.history 는 저장 줄의 선언 밖 필드를 내보내지 않는다", async () => {
    const stored = [
      { role: "user", text: "hi", runId: "run-1", at: "2026-11-14T00:00:00.000Z", channel: "cli", extraLegacyField: 1 },
      { role: "assistant", text: "yo", runId: "run-1", model: "m", cutOff: "aborted", extraLegacyField: "x" },
      { role: "tool", toolName: "bash", input: { cmd: "ls" }, result: "ok", runId: "run-1", callNo: 1, extraLegacyField: true },
    ];
    const handlers = buildSessionHandlers({
      agentService: makeAgentService({
        getChatHistory: () => ({ status: "ok" as const, sessionKey: "project:main:chat", messages: stored as never, newerLines: 0 }),
      }),
      logger,
    });
    const result = await handlers["chat.history"]!({ sessionKey: "project:main:chat", includeTools: true }) as Record<string, unknown>;
    const lines = result["messages"] as Record<string, unknown>[];
    expect(lines).toEqual(stored.map(({ extraLegacyField: _drop, ...declared }) => declared));
    for (const line of lines) expect(line).not.toHaveProperty("extraLegacyField");
  });

  it("T-1305 chat.history 는 limit·includeTools 를 그대로 넘기고 그 결과 줄 수·순서를 유지한다", async () => {
    const calls: unknown[] = [];
    const stored = [
      { role: "user" as const, text: "a", runId: "r1" },
      { role: "assistant" as const, text: "b", runId: "r1" },
      { role: "user" as const, text: "c", runId: "r2" },
    ];
    const handlers = buildSessionHandlers({
      agentService: makeAgentService({
        getChatHistory: (sk: string, opts: unknown) => {
          calls.push(opts);
          return { status: "ok" as const, sessionKey: sk, messages: stored, newerLines: 0 };
        },
      }),
      logger,
    });
    const result = await handlers["chat.history"]!({ sessionKey: "project:main:chat", limit: 3, includeTools: true }) as Record<string, unknown>;
    expect(calls[0]).toMatchObject({ limit: 3, includeTools: true });
    expect((result["messages"] as { text: string }[]).map((line) => line.text)).toEqual(["a", "b", "c"]);
  });

  it("T-1305 chat.history 응답 키는 status·sessionKey·messages 뿐", async () => {
    const handlers = buildSessionHandlers({
      agentService: makeAgentService({
        getChatHistory: (sk: string) => ({ status: "ok" as const, sessionKey: sk, messages: [], newerLines: 0 }),
      }),
      logger,
    });
    const result = await handlers["chat.history"]!({ sessionKey: "project:main:chat" }) as Record<string, unknown>;
    expect(Object.keys(result).sort()).toEqual(["messages", "sessionKey", "status"]);
    expect(result["messages"]).toEqual([]);
  });
});

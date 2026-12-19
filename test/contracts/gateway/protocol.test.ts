import { describe, expect, it } from "vitest";
import { buildHelloPayload } from "../../../src/contracts/gateway/payloads.js";
import { parseAgentAbortParams, parseAgentParams, parseAgentWaitParams, parseChatHistoryParams, parseConnectParams, parseSessionQueryParams, parseModelSetParams } from "../../../src/contracts/gateway/params.js";
import { validateRequestFrame } from "../../../src/contracts/gateway/frames.js";

describe("게이트웨이 프로토콜 헬퍼", () => {
  it("validateRequestFrame이 최소 req 프레임 허용", () => {
    expect(
      validateRequestFrame({
        type: "req",
        id: "req-1",
        method: "system.ping",
      }),
    ).toBe(true);
  });

  it("parseConnectParams가 누락된 클라이언트 필드 거부", () => {
    expect(
      parseConnectParams({
        minProtocol: 1,
        maxProtocol: 1,
        client: { id: "x", version: "1.0.0" },
      }),
    ).toEqual({
      ok: false,
      reason: "connect params have invalid client fields",
    });
  });

  it("buildHelloPayload에 methods 포함, events(T-590)·snapshot·policy(T-667) 칸은 없다", () => {
    const payload = buildHelloPayload({
      protocolVersion: 1,
      serverVersion: "0.1.0",
      connId: "conn-1",
      methods: ["connect", "agent", "agent.wait", "agent.abort"],
    });

    expect(payload.type).toBe("hello-ok");
    expect(payload.features.methods).toEqual(["connect", "agent", "agent.wait", "agent.abort"]);
    expect(payload.features).not.toHaveProperty("events");
    expect(payload).not.toHaveProperty("snapshot");
    expect(payload).not.toHaveProperty("policy");
    expect(Object.keys(payload).sort()).toEqual(["features", "protocol", "server", "type"]);
  });

  it("parseAgentParams는 비어있지 않은 message와 타입화된 timeout 필드 필요", () => {
    expect(
      parseAgentParams({
        message: "hello",
        sessionKey: "project:main:main",
        timeoutMs: 10,
        maxAttempts: 2,
      }),
    ).toEqual({ ok: true, value: { message: "hello", sessionKey: "project:main:main", timeoutMs: 10, maxAttempts: 2 } });
    expect(parseAgentParams({ message: "" })).toEqual({
      ok: false,
      reason: "agent requires message",
    });
    expect(parseAgentParams({ message: "hello", timeoutMs: "10" })).toEqual({
      ok: false,
      reason: "agent timeoutMs must be a number",
    });
  });

  it("parseAgentWaitParams는 runId와 숫자 timeout 필요", () => {
    expect(parseAgentWaitParams({ runId: "run-1", timeoutMs: 10 })).toEqual({ ok: true, value: { runId: "run-1", timeoutMs: 10 } });
    expect(parseAgentWaitParams({ runId: "" })).toEqual({
      ok: false,
      reason: "agent.wait requires runId",
    });
    expect(parseAgentWaitParams({ runId: "run-1", timeoutMs: "10" })).toEqual({
      ok: false,
      reason: "agent.wait timeoutMs must be a number",
    });
  });

  it("parseAgentAbortParams는 runId 필요", () => {
    expect(parseAgentAbortParams({ runId: "run-1" })).toEqual({ ok: true, value: { runId: "run-1" } });
    expect(parseAgentAbortParams({ runId: "" })).toEqual({
      ok: false,
      reason: "agent.abort requires runId",
    });
  });

  it("parseModelSetParams — 유효한 profileId → ok: true", () => {
    expect(parseModelSetParams({ profileId: "claude-sonnet-5" })).toEqual({
      ok: true,
      value: { profileId: "claude-sonnet-5" },
    });
  });

  it("parseModelSetParams — 빈 profileId → ok: false", () => {
    expect(parseModelSetParams({ profileId: "" })).toEqual({
      ok: false,
      reason: "profileId must be a non-empty string",
    });
  });

  it("parseModelSetParams — profileId 없음 → ok: false", () => {
    expect(parseModelSetParams({})).toEqual({
      ok: false,
      reason: "profileId must be a non-empty string",
    });
  });

  it("parseModelSetParams — null → ok: false", () => {
    expect(parseModelSetParams(null)).toEqual({
      ok: false,
      reason: "profileId must be a non-empty string",
    });
  });

  it("세션 쿼리 검증자는 sessionKey와 타입화된 이력 파라미터 필요", () => {
    expect(parseSessionQueryParams({ sessionKey: "project:main:main" })).toEqual({ ok: true, value: { sessionKey: "project:main:main" } });
    expect(parseSessionQueryParams({})).toEqual({
      ok: false,
      reason: "sessionKey is required",
    });
    expect(
      parseChatHistoryParams({
        sessionKey: "project:main:main",
        limit: 2,
        includeTools: true,
      }),
    ).toEqual({ ok: true, value: { sessionKey: "project:main:main", limit: 2, includeTools: true } });
    expect(parseChatHistoryParams({ sessionKey: "project:main:main", limit: "2" })).toEqual({
      ok: false,
      reason: "limit must be a number",
    });
  });
});

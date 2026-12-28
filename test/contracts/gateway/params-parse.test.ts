/**
 * T-033 — RPC params are read once at the boundary: each `parse*Params` returns the values handlers use.
 * Values are returned as sent (not trimmed), only the documented fields are passed on, and fields that
 * handlers read but were never checked (`chat.send` models, `agent.identity.get` ids) are now checked.
 */
import { describe, expect, it } from "vitest";
import { parseAgentIdentityGetParams, parseAgentParams, parseAgentsCreateParams, parseAgentsListParams, parseAgentsUpdateParams, parseChatSendParams, parseSkillNewParams, parseConfigPatchParams, parseSessionsListParams, parseSessionsPatchParams } from "../../../src/contracts/gateway/params.js";

describe("parse*Params — 읽은 값을 돌려준다 (T-033)", () => {
  it("C1 공백이 붙은 값은 검사만 trim 으로 하고 보낸 그대로 돌려준다", () => {
    expect(parseChatSendParams({ sessionKey: " k ", message: " hi " })).toEqual({
      ok: true,
      value: { sessionKey: " k ", message: " hi " },
    });
  });

  it("C2 models 를 보내지 않으면 value 에 models 키가 없다", () => {
    const parsed = parseChatSendParams({ sessionKey: "k", message: "m" });
    expect(parsed.ok && "models" in parsed.value).toBe(false);
  });

  it("C3·C4 agents.create·update 는 {agentId, input} 으로 나눠 돌려준다", () => {
    const params = { agentId: "bot", identity: { name: "봇" } };
    const expected = { ok: true, value: { agentId: "bot", input: { identity: { name: "봇" } } } };
    expect(parseAgentsCreateParams(params)).toEqual(expected);
    expect(parseAgentsUpdateParams(params)).toEqual(expected);
  });

  it("T-344 agents.create·update 는 model·systemPrompt 파라미터를 거부한다", () => {
    for (const extra of [{ model: "m" }, { systemPrompt: "hi" }]) {
      expect(parseAgentsCreateParams({ agentId: "bot", ...extra }).ok).toBe(false);
      expect(parseAgentsUpdateParams({ agentId: "bot", ...extra }).ok).toBe(false);
    }
  });

  it("C5·C6 sessions.list 는 projectId 를 보냈을 때만 필터를 만든다", () => {
    expect(parseSessionsListParams({})).toEqual({ ok: true, value: { filter: undefined } });
    expect(parseSessionsListParams(undefined)).toEqual({ ok: true, value: { filter: undefined } });
    expect(parseSessionsListParams({ projectId: "p" })).toEqual({ ok: true, value: { filter: { projectId: "p" } } });
  });

  it("C7 agent 는 문서화된 필드만 넘기고 모르는 키는 버린다", () => {
    expect(parseAgentParams({ message: "m", sessionKey: "s", timeoutMs: 1, maxAttempts: 2, zzz: true, runId: "r" })).toEqual({
      ok: true,
      value: { message: "m", sessionKey: "s", timeoutMs: 1, maxAttempts: 2 },
    });
  });

  it("CD-14 agent 가 바깥에서 받은 runDate 는 버린다 — 날짜는 제출한 프로세스만 정한다 (T-2027)", () => {
    expect(parseAgentParams({ message: "m", sessionKey: "s", runDate: "in-message" })).toEqual({
      ok: true,
      value: { message: "m", sessionKey: "s" },
    });
  });

  it("PL-2 agent 가 바깥에서 받은 pastRunLimit 은 버린다 — 지난 실행 수는 제출한 프로세스만 정한다 (T-2153)", () => {
    expect(parseAgentParams({ message: "m", sessionKey: "s", pastRunLimit: 1 })).toEqual({
      ok: true,
      value: { message: "m", sessionKey: "s" },
    });
  });

  it("C8 필드 없는 agents.list · config.patch · sessions.patch 의 값 모양", () => {
    expect(parseAgentsListParams({ anything: 1 })).toEqual({ ok: true, value: undefined });
    expect(parseConfigPatchParams({ a: 1 })).toEqual({ ok: true, value: { patch: { a: 1 } } });
    expect(parseSessionsPatchParams({ sessionKey: "k", label: "l" })).toEqual({
      ok: true,
      value: { sessionKey: "k", patch: { label: "l" } },
    });
  });
});

describe("검사 없이 쓰던 필드에 검사를 넣는다 (T-033 D3)", () => {
  it("C9 chat.send models 가 문자열 배열이면 그대로 돌려준다", () => {
    expect(parseChatSendParams({ sessionKey: "k", message: "m", models: ["a", "b"] })).toEqual({
      ok: true,
      value: { sessionKey: "k", message: "m", models: ["a", "b"] },
    });
  });

  it.each([["a"], [[1]], [["a", null]]])("C10 chat.send models=%j 는 거절한다", (models) => {
    expect(parseChatSendParams({ sessionKey: "k", message: "m", models })).toEqual({
      ok: false,
      reason: "chat.send models must be an array of strings",
    });
  });

  it("C11 agent.identity.get 은 빈 객체와 문자열 두 값을 받는다", () => {
    expect(parseAgentIdentityGetParams({})).toEqual({ ok: true, value: {} });
    expect(parseAgentIdentityGetParams({ agentId: "a", sessionKey: "s" })).toEqual({
      ok: true,
      value: { agentId: "a", sessionKey: "s" },
    });
  });

  it("C12 agent.identity.get agentId 가 문자열이 아니면 거절한다", () => {
    expect(parseAgentIdentityGetParams({ agentId: 1 })).toEqual({
      ok: false,
      reason: "agent.identity.get agentId must be a string",
    });
  });

  it("C13 agent.identity.get sessionKey 가 문자열이 아니면 거절한다", () => {
    expect(parseAgentIdentityGetParams({ sessionKey: {} })).toEqual({
      ok: false,
      reason: "agent.identity.get sessionKey must be a string",
    });
  });
});

describe("parseSkillNewParams — skill.new (T-1189)", () => {
  it("K17 sessionKey·name 만 받아 그대로 넘긴다 — 남는 필드는 버린다", () => {
    expect(parseSkillNewParams({ sessionKey: "project:a:cli:main", name: "deploy-check", message: "x" })).toEqual({
      ok: true,
      value: { sessionKey: "project:a:cli:main", name: "deploy-check" },
    });
  });

  it.each([
    ["객체가 아님", "x"],
    ["sessionKey 없음", { name: "a" }],
    ["name 없음", { sessionKey: "k" }],
    ["빈 name", { sessionKey: "k", name: "  " }],
    ["문자열이 아닌 name", { sessionKey: "k", name: 3 }],
  ])("K17 %s 은 거부한다", (_label, params) => {
    expect(parseSkillNewParams(params).ok).toBe(false);
  });

  it.each([undefined, "", "  \n\t "])("T-2321 purpose 가 %j 이면 결과에 칸이 없다 — 옛 클라이언트의 요청과 같다", (purpose) => {
    const parsed = parseSkillNewParams({ sessionKey: "k", name: "a", ...(purpose !== undefined ? { purpose } : {}) });
    expect(parsed).toEqual({ ok: true, value: { sessionKey: "k", name: "a" } });
    expect(parsed.ok && "purpose" in parsed.value).toBe(false);
  });

  it("T-2321 purpose 는 양끝만 자르고 안쪽 공백·줄바꿈은 그대로 둔다", () => {
    expect(parseSkillNewParams({ sessionKey: "k", name: "a", purpose: "  첫 줄\n둘째  줄  " })).toEqual({
      ok: true,
      value: { sessionKey: "k", name: "a", purpose: "첫 줄\n둘째  줄" },
    });
  });

  it.each([[3], [null], [{}], [["a"]]])("T-2321 문자열이 아닌 purpose %j 는 거부한다", (purpose) => {
    expect(parseSkillNewParams({ sessionKey: "k", name: "a", purpose }).ok).toBe(false);
  });
});

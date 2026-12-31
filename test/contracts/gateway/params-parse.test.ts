/**
 * T-033 — RPC params are read once at the boundary: each `parse*Params` returns the values handlers use.
 * Values are returned as sent (not trimmed), only the documented fields are passed on, and fields that
 * handlers read but were never checked (`chat.send` models, `agent.identity.get` ids) are now checked.
 */
import { describe, expect, it } from "vitest";
import { jpeg, png } from "../../helpers/photo-bytes.js";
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

describe("chat.send 의 사진 (T-2394)", () => {
  const LIMIT = 5_242_880;
  const picture = (bytes: Buffer, mimeType = "image/jpeg"): { mimeType: string; data: string } => ({ mimeType, data: bytes.toString("base64") });
  const good = picture(jpeg("좋은 사진 한 장의 바이트"));
  const parse = (pictures: unknown, message: unknown = "뭐야?") => parseChatSendParams({ sessionKey: "k", message, pictures });

  /** 거절되고, 이유에 보낸 값이 없다. */
  function refusedReason(pictures: unknown, sent: readonly string[] = []): string {
    const parsed = parse(pictures);
    if (parsed.ok) throw new Error("거절되지 않았다");
    for (const value of sent) expect(parsed.reason).not.toContain(value.slice(0, 16));
    return parsed.reason;
  }

  it("P1 사진이 없거나 빈 배열이면 지금과 같고 pictures 키가 없다", () => {
    expect(parseChatSendParams({ sessionKey: "k", message: "m" })).toStrictEqual({ ok: true, value: { sessionKey: "k", message: "m" } });
    expect(parse([], "m")).toStrictEqual({ ok: true, value: { sessionKey: "k", message: "m" } });
    for (const blank of ["", "  "]) {
      expect(parseChatSendParams({ sessionKey: "k", message: blank })).toEqual({ ok: false, reason: "chat.send requires message" });
      expect(parse([], blank)).toEqual({ ok: false, reason: "chat.send requires message" });
    }
  });

  it.each(["뭐야?", "", "  "])("P2 사진이 있으면 글이 %j 여도 받고, 종류·바이트·순서를 그대로 돌려준다", (message) => {
    const pictures = [good, picture(png("둘째"), "image/png")];
    expect(parse(pictures, message)).toStrictEqual({ ok: true, value: { sessionKey: "k", message, pictures } });
  });

  it("P3 사진이 있어도 message 가 문자열이 아니면 거절한다", () => {
    expect(parseChatSendParams({ sessionKey: "k", pictures: [good] }).ok).toBe(false);
    expect(parse([good], 1).ok).toBe(false);
  });

  it("P4 10장까지 받고 11장은 거절한다", () => {
    expect(parse(Array.from({ length: 10 }, () => good)).ok).toBe(true);
    refusedReason(Array.from({ length: 11 }, () => good), [good.data]);
  });

  it("P5 디코드한 크기가 5MB 까지 받고 1바이트만 넘어도 거절한다", () => {
    expect(parse([picture(jpeg("x", LIMIT))]).ok).toBe(true);
    const over = picture(jpeg("x", LIMIT + 1));
    expect(refusedReason([over], [over.data])).toContain("at most");
    const far = picture(jpeg("x", LIMIT + 100));
    expect(refusedReason([far], [far.data])).toContain("at most");
  });

  it.each([
    ["pictures 가 null", null],
    ["pictures 가 객체", { 0: good }],
    ["pictures 가 문자열", "사진"],
    ["원소가 null", [null]],
    ["원소가 문자열", [good.data]],
    ["data 없음", [{ mimeType: "image/jpeg" }]],
    ["data 가 숫자", [{ mimeType: "image/jpeg", data: 1 }]],
    ["mimeType 없음", [{ data: good.data }]],
    ["image/gif", [{ ...good, mimeType: "image/gif" }]],
    ["image/JPEG", [{ ...good, mimeType: "image/JPEG" }]],
  ])("P6 모양이 틀리면 거절한다 — %s", (_label, pictures) => {
    refusedReason(pictures, [good.data]);
  });

  it("C1 끼워 넣은 받은 파일은 넘기지 않는다 (T-2398)", () => {
    const receivedFile = { id: "2026-12-28-0123456789abcdef", name: "a.pdf", type: "application/pdf", size: 1, shownAsPicture: false };
    const parsed = parseChatSendParams({ sessionKey: "k", message: "봐", receivedFile });
    expect(parsed.ok).toBe(true);
    expect(JSON.stringify(parsed)).not.toContain("a.pdf");
  });

  it("P7 끼워 넣은 보관소 참조는 넘기지 않는다", () => {
    const parsed = parse([{ ...good, id: "2026-12-24/01-02-03-004-0123abcd.jpg" }]);
    expect(parsed.ok && parsed.value.pictures).toStrictEqual([good]);
  });

  const urlSafe = jpeg("\u00ff\u00fe>>??~~").toString("base64url");
  it.each([
    ["빈 글자", ""],
    ["줄바꿈", `${good.data.slice(0, 8)}\n${good.data.slice(8)}`],
    ["data: 머리", `data:image/jpeg;base64,${good.data}`],
    ["URL-safe 글자", urlSafe],
    ["패딩 빠짐", jpeg("1").toString("base64").replace(/=+$/, "")],
    ["끝에 !", `${good.data}!`],
  ])("P8 정확한 base64 가 아니면 거절한다 — %s", (_label, data) => {
    refusedReason([{ mimeType: "image/jpeg", data }], data === "" ? [] : [data]);
  });

  it("P8 입력이 실제로 URL-safe 글자·패딩을 담고 있다", () => {
    expect(urlSafe).toMatch(/[-_]/);
    expect(jpeg("1").toString("base64")).toMatch(/=$/);
  });

  it.each([
    ["png 라고 한 jpeg", picture(jpeg("가"), "image/png")],
    ["jpeg 라고 한 png", picture(png("가"))],
    ["둘 다 아닌 바이트", picture(Buffer.from("그림이 아닌 글자들입니다"))],
    ["모르는 종류", { ...good, mimeType: "image/x-아무거나-적은-종류" }],
  ])("P9 한 장이라도 틀리면 통째로 거절하고 몇 번째인지만 말한다 — %s", (_label, bad) => {
    expect(refusedReason([good, bad, good], [good.data, bad.data, "x-아무거나"])).toMatch(/\b2\b/);
  });
});

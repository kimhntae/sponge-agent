/**
 * 권한 응답 프레임 계약 (T-1547) — 클라이언트가 `confirm` 질문에 보내는 `res` 프레임의 해석과 만들기.
 * 승인은 접근을 넓히는 입력이라 contracts 한 곳에서만 읽는다. 의미: `allowed:true` 만 = once(옛 클라이언트),
 * 모르는 scope = deny, `allowed:true` 가 아니면(모양이 틀린 payload 포함) deny.
 */
import { describe, expect, it } from "vitest";
import {
  buildPermissionResponse,
  parsePermissionResponse,
  permissionAnswerOf,
} from "../../../src/contracts/gateway/payloads.js";
import { APPROVAL_CHOICES } from "../../../src/contracts/security/approval.js";

describe("permissionAnswerOf — 답 payload 의 의미", () => {
  it("R1 scope 없는 allowed:true 는 once", () => {
    expect(permissionAnswerOf({ allowed: true })).toBe("once");
  });

  it.each(APPROVAL_CHOICES.map((c) => [c]))("R2 아는 scope %s 는 그대로", (choice) => {
    expect(permissionAnswerOf({ allowed: true, scope: choice })).toBe(choice);
  });

  it.each([["forever-and-ever"], [1], [null]])("R3 모르는 scope %j 는 deny", (scope) => {
    expect(permissionAnswerOf({ allowed: true, scope })).toBe("deny");
  });

  it.each([[{ allowed: false, scope: "session" }], [{ allowed: "true" }], [{}]])("R4 allowed:true 가 아니면 deny — %j", (payload) => {
    expect(permissionAnswerOf(payload)).toBe("deny");
  });

  it.each([[undefined], [null], ["yes"], [[]]])("R5 record 가 아닌 payload %j 는 deny", (payload) => {
    expect(permissionAnswerOf(payload)).toBe("deny");
  });
});

describe("parsePermissionResponse — Gateway 가 받는 쪽", () => {
  it("R6 res 프레임의 id 와 답", () => {
    expect(parsePermissionResponse({ type: "res", id: "p1", ok: true, payload: { allowed: true } })).toEqual({
      requestId: "p1",
      answer: "once",
    });
  });

  it("R7 payload 가 없거나 record 가 아니어도 응답이다 — 답은 deny (대기를 끝낸다)", () => {
    expect(parsePermissionResponse({ type: "res", id: "p1" })).toEqual({ requestId: "p1", answer: "deny" });
    expect(parsePermissionResponse({ type: "res", id: "p1", payload: "x" })).toEqual({ requestId: "p1", answer: "deny" });
  });

  it.each([
    [{ type: "req", id: "p1", payload: { allowed: true } }],
    [{ type: "res", id: 5, payload: { allowed: true } }],
    [{ type: "res", payload: { allowed: true } }],
    [null],
    ["str"],
  ])("R8 res 프레임이 아니거나 id 가 문자열이 아니면 undefined — %j", (frame) => {
    expect(parsePermissionResponse(frame)).toBeUndefined();
  });
});

describe("buildPermissionResponse — CLI 가 보내는 쪽", () => {
  it("R9 deny 는 allowed:false 만", () => {
    expect(buildPermissionResponse("p1", "deny")).toEqual({ type: "res", id: "p1", ok: true, payload: { allowed: false } });
  });

  it.each(APPROVAL_CHOICES.map((c) => [c]))("R10 %s 는 scope 와 함께 — 받는 쪽이 같은 답으로 읽는다", (choice) => {
    const frame = buildPermissionResponse("p1", choice);
    expect(frame.payload).toEqual({ allowed: true, scope: choice });
    expect(parsePermissionResponse(frame)).toEqual({ requestId: "p1", answer: choice });
  });

  it("R10 deny 왕복도 deny", () => {
    expect(parsePermissionResponse(buildPermissionResponse("p1", "deny"))?.answer).toBe("deny");
  });
});

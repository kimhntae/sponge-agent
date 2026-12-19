/**
 * `user_profile_update` 도구 입력의 검증 (명세 PM-20, run 20261013_agent-harness-6-user-profile §5 UP-01~06).
 *
 * 도구 입력은 모델이 보내는 외부 입력이다. 잘못된 조합은 조용히 고쳐 읽지 않고 전부 실패로 돌려준다 —
 * 도구가 모델의 뜻과 다르게 읽으면 아무도 요청하지 않은 줄이 바뀐다.
 */
import { describe, expect, it } from "vitest";
import {
  USER_PROFILE_FIXED_SLOTS,
  UserProfileUpdateInputSchema,
  parseUserProfileUpdateInput,
} from "../../../src/contracts/projects/user-profile.js";

const ok = (input: unknown) => parseUserProfileUpdateInput(input).ok;

describe("parseUserProfileUpdateInput", () => {
  it("UP-01 정해진 칸 다섯은 값과 함께 통과하고, 빈 값은 비우기로 통과한다", () => {
    for (const slot of USER_PROFILE_FIXED_SLOTS) {
      expect(parseUserProfileUpdateInput({ slot, value: "태" }), slot).toEqual({ ok: true, value: { slot, value: "태" } });
    }
    expect(parseUserProfileUpdateInput({ slot: "name", value: "" })).toEqual({ ok: true, value: { slot: "name", value: "" } });
    expect(USER_PROFILE_FIXED_SLOTS).toEqual(["name", "language_tone", "timezone", "ok_without_asking", "always_ask"]);
  });

  it("UP-01 자유 줄의 세 동작은 필요한 필드만 갖춘 모양으로 통과한다", () => {
    expect(parseUserProfileUpdateInput({ slot: "free", action: "add", value: "x" })).toEqual({
      ok: true,
      value: { slot: "free", action: "add", value: "x" },
    });
    expect(parseUserProfileUpdateInput({ slot: "free", action: "replace", line: 2, value: "x" })).toEqual({
      ok: true,
      value: { slot: "free", action: "replace", line: 2, value: "x" },
    });
    expect(parseUserProfileUpdateInput({ slot: "free", action: "remove", line: 2 })).toEqual({
      ok: true,
      value: { slot: "free", action: "remove", line: 2 },
    });
  });

  it("UP-02 자유 줄에 action 이 없으면 실패한다", () => {
    expect(ok({ slot: "free" })).toBe(false);
    expect(ok({ slot: "free", value: "x" })).toBe(false);
  });

  it("UP-03 자유 줄의 동작마다 빠진 필드가 있으면 실패한다", () => {
    expect(ok({ slot: "free", action: "add" })).toBe(false);
    expect(ok({ slot: "free", action: "add", value: "   " })).toBe(false);
    expect(ok({ slot: "free", action: "replace", value: "x" })).toBe(false);
    expect(ok({ slot: "free", action: "replace", line: 1 })).toBe(false);
    expect(ok({ slot: "free", action: "remove" })).toBe(false);
  });

  it("UP-04 정해진 칸에 자유 줄 전용 필드가 붙으면 무시하지 않고 실패한다", () => {
    expect(ok({ slot: "name", action: "remove", line: 1 })).toBe(false);
    expect(ok({ slot: "name", value: "x", line: 1 })).toBe(false);
    expect(ok({ slot: "name", value: "x", action: "add" })).toBe(false);
    expect(ok({ slot: "name" })).toBe(false);
    // 반대 방향 — 자유 줄 동작에 쓰지 않는 필드.
    expect(ok({ slot: "free", action: "add", value: "x", line: 1 })).toBe(false);
    expect(ok({ slot: "free", action: "remove", line: 1, value: "x" })).toBe(false);
  });

  it("UP-05 모르는 칸·타입이 틀린 값·잘못된 줄 번호는 전부 실패한다", () => {
    for (const slot of ["path", "", "Name", "free ", 3, null]) expect(ok({ slot, value: "x" }), String(slot)).toBe(false);
    for (const value of [1, ["x"], { v: "x" }, null, true]) expect(ok({ slot: "name", value }), String(value)).toBe(false);
    for (const line of [0, -1, 1.5, "1", null]) {
      expect(ok({ slot: "free", action: "remove", line }), String(line)).toBe(false);
    }
    for (const action of ["delete", "", 1]) expect(ok({ slot: "free", action, value: "x" }), String(action)).toBe(false);
    for (const input of [undefined, null, "name", 3, []]) expect(ok(input), String(input)).toBe(false);
  });

  it("UP-06 여분 필드는 실패한다 — 경로를 받는 자리가 없다", () => {
    expect(ok({ slot: "name", value: "x", path: "/etc/passwd" })).toBe(false);
    expect(ok({ slot: "name", value: "x", file: "USER.md" })).toBe(false);
    const properties = Object.keys((UserProfileUpdateInputSchema as { properties: Record<string, unknown> }).properties);
    expect(properties.sort()).toEqual(["action", "line", "slot", "value"]);
    expect((UserProfileUpdateInputSchema as { additionalProperties?: boolean }).additionalProperties).toBe(false);
  });

  it("UP-06 실패는 예외가 아니라 Result 다", () => {
    const result = parseUserProfileUpdateInput({ slot: "free" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues.length).toBeGreaterThan(0);
  });
});

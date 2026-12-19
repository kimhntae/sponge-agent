/**
 * T-422 — `session.init` 의 창 키(`channelKey`)와 창 키 판정. 키 없는 옛 CLI 는 그대로 통과하고,
 * 창 키 모양이 아닌 값은 거부된다(연결에 아무것도 붙지 않는다).
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { parseSessionInitParams } from "../../../src/contracts/gateway/params.js";
import { CLI_WINDOW_KEY_PREFIX, isCliWindowKey } from "../../../src/contracts/gateway/admin-params.js";

describe("CLI 창 키 (T-422)", () => {
  it("C1 창 키는 접두와 비지 않은 꼬리", () => {
    expect(isCliWindowKey("cli:w-abc")).toBe(true);
    expect(isCliWindowKey(`${CLI_WINDOW_KEY_PREFIX}${randomUUID()}`)).toBe(true);
  });

  it("C2 기본 연결·빈 꼬리·다른 채널은 창 키가 아니다", () => {
    for (const key of ["cli:default", "cli:w-", "telegram:dm:1", "cli:wx"]) expect(isCliWindowKey(key)).toBe(false);
  });
});

describe("session.init 의 channelKey (T-422)", () => {
  it("C3 키 없는 옛 모양과 창 키는 통과한다", () => {
    expect(parseSessionInitParams({ cwd: "/tmp" })).toEqual({ ok: true, value: { cwd: "/tmp" } });
    expect(parseSessionInitParams({ cwd: "/tmp", sessionKey: "project:p:cli:main", wantsMissed: true })).toEqual({
      ok: true,
      value: { cwd: "/tmp", sessionKey: "project:p:cli:main", wantsMissed: true },
    });
    expect(parseSessionInitParams({ cwd: "/tmp", channelKey: "cli:w-abc" })).toEqual({ ok: true, value: { cwd: "/tmp", channelKey: "cli:w-abc" } });
  });

  it("C4 창 키 모양이 아니면 거부한다", () => {
    for (const channelKey of ["cli:default", "telegram:dm:1", "", 123]) {
      expect(parseSessionInitParams({ cwd: "/tmp", channelKey })).toMatchObject({ ok: false });
    }
  });
});

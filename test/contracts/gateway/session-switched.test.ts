import { describe, it, expect } from "vitest";
import {
  parsePermissionSettledPayload,
  parseSessionSwitchedPayload,
} from "../../../src/contracts/gateway/session-switched.js";
import { parseSessionInitOk } from "../../../src/contracts/gateway/payloads.js";
import { parseSessionInitParams } from "../../../src/contracts/gateway/params.js";
import { readNewerLines } from "../../../src/contracts/gateway/transcript-line.js";

/** T-234 — 세션 전환·승인 정리 이벤트와 session.init 의 최근 대화 계약. 옛 CLI·옛 Gateway 와 섞여도 깨지지 않는다. */
const KEY = "project:p1:cli:main";

describe("sessionSwitched · permissionSettled 파서 (T-234)", () => {
  it("C1 cleared 는 통과한다", () => {
    expect(parseSessionSwitchedPayload({ sessionKey: KEY, kind: "cleared" })).toEqual({ sessionKey: KEY, kind: "cleared" });
  });

  it("C2 resumed+messages 는 통과, 모르는 kind·sessionKey 누락은 실패(throw 아님)", () => {
    expect(parseSessionSwitchedPayload({ sessionKey: KEY, kind: "resumed", messages: [{ role: "user", text: "a" }] })).toBeDefined();
    expect(parseSessionSwitchedPayload({ sessionKey: KEY, kind: "bogus" })).toBeUndefined();
    expect(parseSessionSwitchedPayload({ kind: "cleared" })).toBeUndefined();
    expect(parseSessionSwitchedPayload(null)).toBeUndefined();
  });

  it("C3 permissionSettled 는 requestId 가 있어야 통과한다", () => {
    expect(parsePermissionSettledPayload({ requestId: "r" })).toEqual({ requestId: "r" });
    expect(parsePermissionSettledPayload({ requestId: "r", reason: "timeout" })).toEqual({ requestId: "r", reason: "timeout" });
    expect(parsePermissionSettledPayload({ requestId: "r", reason: "from-the-future" })).toEqual({
      requestId: "r",
      reason: "from-the-future",
    });
    expect(parsePermissionSettledPayload({})).toBeUndefined();
    expect(parsePermissionSettledPayload({ requestId: "" })).toBeUndefined();
  });
});

describe("더 새 빌드가 쓴 줄의 수 (T-1752)", () => {
  const line = { role: "user", text: "지난 말", runId: "old" };

  it("T-1752 NL-12 sessionSwitched(resumed) 의 newerLines — 3 은 3, 없으면 0, 틀린 값은 0 이고 이벤트는 통과", () => {
    const read = (newerLines?: unknown) => {
      const payload = parseSessionSwitchedPayload({
        sessionKey: KEY,
        kind: "resumed",
        messages: [line],
        ...(newerLines !== undefined ? { newerLines } : {}),
      });
      expect(payload?.messages).toEqual([line]);
      return readNewerLines(payload?.newerLines);
    };
    expect(read(3)).toBe(3);
    expect(read()).toBe(0);
    for (const bad of [-1, "3", 1.5]) expect(read(bad)).toBe(0);
  });

  it("T-1752 NL-13 칸 없는 옛 sessionSwitched 도 그대로 통과한다", () => {
    expect(parseSessionSwitchedPayload({ sessionKey: KEY, kind: "resumed", messages: [line] })).toEqual({
      sessionKey: KEY,
      kind: "resumed",
      messages: [line],
    });
  });

  it("T-1752 NL-14 session.init 의 recentNewerLines — 3 은 3, 없거나 틀리면 칸 없음, recent·activeRunId 는 그대로", () => {
    expect(parseSessionInitOk({ ok: true, sessionKey: KEY, recent: [line], recentNewerLines: 3 })?.recentNewerLines).toBe(3);
    expect(parseSessionInitOk({ ok: true, sessionKey: KEY, recent: [line] })).not.toHaveProperty("recentNewerLines");
    for (const bad of [-1, "3", 1.5]) {
      const parsed = parseSessionInitOk({ ok: true, sessionKey: KEY, recent: [line], recentNewerLines: bad, activeRunId: "live" });
      expect(parsed).not.toHaveProperty("recentNewerLines");
      expect(parsed?.recent).toEqual([line]);
      expect(parsed?.activeRunId).toBe("live");
    }
  });
});

describe("session.init 의 recent · activeRunId · wantsRecent (T-234)", () => {
  it("C4 새 필드 없는 옛 응답도 그대로 통과한다", () => {
    const parsed = parseSessionInitOk({ ok: true, sessionKey: KEY });
    expect(parsed).toEqual({ sessionKey: KEY });
  });

  it("C4b recent 의 기록 모양이 아닌 줄은 그 줄만 빠지고, activeRunId 는 그대로 실린다", () => {
    const line = { role: "user", text: "지난 말", runId: "old" };
    const parsed = parseSessionInitOk({ ok: true, sessionKey: KEY, recent: [line, { nope: 1 }], activeRunId: "live" });
    expect(parsed?.recent).toEqual([line]);
    expect(parsed?.activeRunId).toBe("live");
  });

  it("C5 recent 가 배열이 아니거나 activeRunId 가 숫자면 실패한다", () => {
    expect(parseSessionInitOk({ ok: true, sessionKey: KEY, recent: "x" })).toBeUndefined();
    expect(parseSessionInitOk({ ok: true, sessionKey: KEY, activeRunId: 3 })).toBeUndefined();
  });

  it("C6 wantsRecent 는 불리언이거나 없어야 한다", () => {
    expect(parseSessionInitParams({ cwd: "/tmp", wantsRecent: "yes" }).ok).toBe(false);
    expect(parseSessionInitParams({ cwd: "/tmp" }).ok).toBe(true);
    expect(parseSessionInitParams({ cwd: "/tmp", wantsRecent: true }).ok).toBe(true);
  });
});

describe("session.init 의 activeRunChannel — 도중에 붙은 창이 run 의 채널을 안다 (T-1004)", () => {
  it("C7 activeRunId 와 함께 온 채널은 그대로 읽는다", () => {
    const parsed = parseSessionInitOk({ ok: true, sessionKey: KEY, activeRunId: "r1", activeRunChannel: "telegram" });
    expect(parsed?.activeRunId).toBe("r1");
    expect(parsed?.activeRunChannel).toBe("telegram");
  });

  it("C8 채널 칸 모양이 틀리면(빈 문자열·숫자) 그 칸만 빠지고 응답은 산다", () => {
    const line = { role: "user", text: "지금 말", runId: "r1" };
    for (const bad of ["", 7]) {
      const parsed = parseSessionInitOk({ ok: true, sessionKey: KEY, recent: [line], activeRunId: "r1", activeRunChannel: bad });
      expect(parsed).toBeDefined();
      expect(parsed?.activeRunId).toBe("r1");
      expect(parsed?.recent).toHaveLength(1);
      expect(parsed).not.toHaveProperty("activeRunChannel");
    }
  });

  it("C9 activeRunId 없이 온 채널은 버린다", () => {
    const parsed = parseSessionInitOk({ ok: true, sessionKey: KEY, activeRunChannel: "telegram" });
    expect(parsed).toEqual({ sessionKey: KEY });
  });
});

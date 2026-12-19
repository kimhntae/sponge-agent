/**
 * session.init 응답의 시스템 작업 목록을 렌더러에 넘기는 분기 (T-184 D5, §5 A-1~A-3).
 * 필드가 없는 응답(옛 Gateway, `/project use` 가 키만 먼저 바꾸는 호출)은 목록을 건드리지 않는다.
 */
import { describe, expect, it, vi } from "vitest";
import { applyCronJobs, applyRunningSystemJobs, applySessionIndicators } from "../../../../src/adapters/channels/cli/session-init-apply.js";

describe("applyRunningSystemJobs", () => {
  it("A-1 필드가 없으면 setSystemJobs 를 부르지 않는다", () => {
    const setSystemJobs = vi.fn();
    applyRunningSystemJobs({ sessionKey: "x" }, { setSystemJobs });
    expect(setSystemJobs).not.toHaveBeenCalled();
  });

  it("A-2 빈 배열이면 [] 로 한 번 부른다", () => {
    const setSystemJobs = vi.fn();
    applyRunningSystemJobs({ sessionKey: "x", runningSystemJobs: [] }, { setSystemJobs });
    expect(setSystemJobs.mock.calls).toEqual([[[]]]);
  });

  it("목록이면 그 목록으로 한 번 부른다", () => {
    const setSystemJobs = vi.fn();
    const list = [{ job: "distill", projectId: "p1" }];
    applyRunningSystemJobs({ sessionKey: "x", runningSystemJobs: list }, { setSystemJobs });
    expect(setSystemJobs.mock.calls).toEqual([[list]]);
  });

  it("A-3 setSystemJobs 가 없는 렌더러(평문)에도 예외 없이 끝난다", () => {
    expect(() => applyRunningSystemJobs({ sessionKey: "x", runningSystemJobs: [{ job: "distill" }] }, {})).not.toThrow();
  });
});

describe("applyCronJobs (T-185 C-14)", () => {
  it("필드가 없으면 setCronJobs 를 부르지 않는다 — 옛 Gateway·키만 바꾸는 호출이 상태를 지우지 않는다", () => {
    const setCronJobs = vi.fn();
    applyCronJobs({ sessionKey: "x" }, { setCronJobs });
    expect(setCronJobs).not.toHaveBeenCalled();
  });

  it("빈 배열이면 [] 로 한 번, 목록이면 그 목록으로 한 번 부른다", () => {
    const setCronJobs = vi.fn();
    applyCronJobs({ sessionKey: "x", cronJobs: [] }, { setCronJobs });
    const list = [{ jobId: "a", running: true }, { jobId: "b", running: false, nextRunAtMs: 5 }];
    applyCronJobs({ sessionKey: "x", cronJobs: list }, { setCronJobs });
    expect(setCronJobs.mock.calls).toEqual([[[]], [list]]);
  });

  it("setCronJobs 가 없는 렌더러(평문)에도 예외 없이 끝난다", () => {
    expect(() => applyCronJobs({ sessionKey: "x", cronJobs: [{ jobId: "a", running: true }] }, {})).not.toThrow();
  });
});

describe("applySessionIndicators — 응답이 표시의 원천 (T-1213)", () => {
  const TRUST = { reach: "owner-only", trust: "live-owner" } as const;
  function target() {
    const calls: string[] = [];
    const unreadable = vi.fn();
    const renderer = {
      setSessionTrust: (trust: unknown) => calls.push(`trust:${trust === undefined ? "none" : JSON.stringify(trust)}`),
      setTelegramBinding: (bound: boolean) => calls.push(`telegram:${bound}`),
      setBypass: (on: boolean) => calls.push(`bypass:${on}`),
    };
    return { calls, unreadable, renderer };
  }

  it("A1 응답 bypass:true 면 표시 on", () => {
    const t = target();
    applySessionIndicators({ sessionKey: "x", trust: TRUST, bypass: true }, t.renderer, t.unreadable);
    expect(t.calls).toContain("bypass:true");
    expect(t.unreadable).not.toHaveBeenCalled();
  });

  it("A2 응답 bypass:false 면 표시 off — A 에서 켜고 B 로 온 거짓 양성을 지운다", () => {
    const t = target();
    applySessionIndicators({ sessionKey: "x", trust: TRUST, bypass: false }, t.renderer, t.unreadable);
    expect(t.calls).toContain("bypass:false");
    expect(t.unreadable).not.toHaveBeenCalled();
  });

  it("A3 bypass 를 읽지 못하면 표시는 그대로 두고 한 번 알린다", () => {
    const t = target();
    applySessionIndicators({ sessionKey: "x", trust: TRUST }, t.renderer, t.unreadable);
    expect(t.calls.some((c) => c.startsWith("bypass:"))).toBe(false);
    expect(t.unreadable).toHaveBeenCalledTimes(1);
  });

  it("A4 trust 가 없으면 배지를 지운다", () => {
    const t = target();
    applySessionIndicators({ sessionKey: "x", bypass: false }, t.renderer, t.unreadable);
    expect(t.calls).toContain("trust:none");
  });

  it("A5 telegramBound 는 true 일 때만 true — 없거나 false 면 false", () => {
    for (const [bound, shown] of [[true, "telegram:true"], [false, "telegram:false"], [undefined, "telegram:false"]] as const) {
      const t = target();
      applySessionIndicators({ sessionKey: "x", bypass: false, ...(bound !== undefined ? { telegramBound: bound } : {}) }, t.renderer, t.unreadable);
      expect(t.calls).toContain(shown);
    }
  });

  it("세터가 없는 렌더러(평문)에도 예외 없이 끝난다", () => {
    expect(() => applySessionIndicators({ sessionKey: "x", bypass: true }, {}, () => {})).not.toThrow();
  });
});

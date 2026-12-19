/**
 * contracts/gateway/payloads.ts — parseSessionInitOk 경계 검증
 *
 * session.init 응답은 프로세스 경계를 넘어온 외부 입력이다. 검증 실패가
 * 연결을 끊지 않는다는 것(fail-soft)이 이 파서의 핵심 계약이다.
 */
import { describe, it, expect } from "vitest";
import { parseSessionInitOk } from "../../../src/contracts/gateway/payloads.js";

describe("parseSessionInitOk", () => {
  it("TC-1.1: 신뢰 좌표가 실려 오면 그대로 반환", () => {
    expect(
      parseSessionInitOk({ ok: true, sessionKey: "project:daily:cli:main", trust: { reach: "third-party", trust: "third-party" } }),
    ).toEqual({ sessionKey: "project:daily:cli:main", trust: { reach: "third-party", trust: "third-party" } });
  });

  it("TC-1.2: 신뢰 좌표 없는 구버전 서버 응답도 통과", () => {
    const result = parseSessionInitOk({ ok: true, sessionKey: "project:daily:cli:main" });
    expect(result).toEqual({ sessionKey: "project:daily:cli:main" });
    expect(result).not.toHaveProperty("trust");
  });

  it("TC-1.3: 알 수 없는 신뢰 좌표 값은 거부", () => {
    expect(
      parseSessionInitOk({ ok: true, sessionKey: "x", trust: { reach: "bogus", trust: "live-owner" } }),
    ).toBeUndefined();
  });

  it("TC-1.4: 빈 sessionKey는 거부", () => {
    expect(parseSessionInitOk({ ok: true, sessionKey: "" })).toBeUndefined();
  });

  it("TC-1.5: 실패 응답(ok:false)은 거부", () => {
    expect(parseSessionInitOk({ ok: false, reason: "no project" })).toBeUndefined();
  });

  it("TC-1.6: 모르는 필드가 있어도 통과 — 전방 호환", () => {
    expect(
      parseSessionInitOk({ ok: true, sessionKey: "x", trust: { reach: "owner-only", trust: "live-owner" }, futureField: 1 }),
    ).toEqual({ sessionKey: "x", trust: { reach: "owner-only", trust: "live-owner" } });
  });

  it.each([undefined, null, "string", 42, []])(
    "TC-1.7: 비객체 입력(%s)은 던지지 않고 undefined",
    (raw) => {
      expect(() => parseSessionInitOk(raw)).not.toThrow();
      expect(parseSessionInitOk(raw)).toBeUndefined();
    },
  );

  it("TC-1.8: telegramBound가 실려 오면 그대로 반환 (신뢰 좌표 없이도)", () => {
    const result = parseSessionInitOk({ ok: true, sessionKey: "x", telegramBound: true });
    expect(result).toEqual({ sessionKey: "x", telegramBound: true });
    expect(result).not.toHaveProperty("trust");
  });

  it("TC-1.9: telegramBound 없는 구버전 서버 응답도 통과", () => {
    const result = parseSessionInitOk({ ok: true, sessionKey: "x", trust: { reach: "owner-only", trust: "live-owner" } });
    expect(result).toEqual({ sessionKey: "x", trust: { reach: "owner-only", trust: "live-owner" } });
    expect(result).not.toHaveProperty("telegramBound");
  });

  it("TC-1.10: telegramBound 타입 불일치는 거부", () => {
    expect(
      parseSessionInitOk({ ok: true, sessionKey: "x", telegramBound: "yes" }),
    ).toBeUndefined();
  });
});

describe("parseSessionInitOk — runningSystemJobs (T-184)", () => {
  it("S-1 지금 도는 작업 목록이 실려 오면 그대로 반환 — 전역 작업에는 projectId 키가 없다", () => {
    const result = parseSessionInitOk({
      ok: true,
      sessionKey: "x",
      runningSystemJobs: [{ job: "distill", projectId: "p1" }, { job: "retention" }],
    });
    expect(result?.runningSystemJobs).toEqual([{ job: "distill", projectId: "p1" }, { job: "retention" }]);
    expect(result?.runningSystemJobs?.[1]).not.toHaveProperty("projectId");
  });

  it("S-2 빈 배열도 빠지지 않고 [] 로 남는다 — 낡은 표시를 지우는 스냅샷이다", () => {
    const result = parseSessionInitOk({ ok: true, sessionKey: "x", runningSystemJobs: [] });
    expect(result).toHaveProperty("runningSystemJobs");
    expect(result?.runningSystemJobs).toEqual([]);
  });

  it.each([
    ["job 없음", [{ projectId: "p1" }]],
    ["job 이 숫자", [{ job: 1 }]],
    ["배열 대신 객체", { job: "distill" }],
  ])("S-3 잘못된 목록(%s)은 응답 전체를 거부한다", (_label, runningSystemJobs) => {
    expect(parseSessionInitOk({ ok: true, sessionKey: "x", runningSystemJobs })).toBeUndefined();
  });

  it("S-4 필드 없는 옛 Gateway 응답은 지금처럼 통과하고 키가 없다", () => {
    const result = parseSessionInitOk({ ok: true, sessionKey: "x" });
    expect(result).toEqual({ sessionKey: "x" });
    expect(result).not.toHaveProperty("runningSystemJobs");
  });

  it("S-5 원소에 모르는 키가 더 있어도 통과 — 전방 호환", () => {
    const result = parseSessionInitOk({ ok: true, sessionKey: "x", runningSystemJobs: [{ job: "distill", futureField: 1 }] });
    expect(result?.runningSystemJobs).toEqual([{ job: "distill" }]);
  });
});

describe("parseSessionInitOk — cronJobs (T-185)", () => {
  const base = { ok: true, sessionKey: "project:alpha:cli:main" };

  it("C-3 예약 스냅샷이 실려 오면 그대로 반환", () => {
    const result = parseSessionInitOk({
      ...base,
      cronJobs: [{ jobId: "a", running: true }, { jobId: "b", running: false, nextRunAtMs: 123 }],
    });
    expect(result?.cronJobs).toEqual([{ jobId: "a", running: true }, { jobId: "b", running: false, nextRunAtMs: 123 }]);
  });

  it("C-4 깨진 항목이 섞여도 응답은 통과하고 그 항목만 빠진다", () => {
    const result = parseSessionInitOk({ ...base, cronJobs: [{ running: "yes" }, null, { jobId: "a", running: true }] });
    expect(result?.sessionKey).toBe("project:alpha:cli:main");
    expect(result?.cronJobs).toEqual([{ jobId: "a", running: true }]);
  });

  it("C-4 배열이 아닌 cronJobs 는 필드만 버리고 응답은 통과한다", () => {
    const result = parseSessionInitOk({ ...base, cronJobs: "x" });
    expect(result?.sessionKey).toBe("project:alpha:cli:main");
    expect(result).not.toHaveProperty("cronJobs");
  });

  it("C-4 빈 배열은 [] 로 남고, 필드 없는 옛 응답에는 키가 없다", () => {
    expect(parseSessionInitOk({ ...base, cronJobs: [] })?.cronJobs).toEqual([]);
    expect(parseSessionInitOk(base)).not.toHaveProperty("cronJobs");
  });
});

describe("parseSessionInitOk — bypass (T-1213)", () => {
  const base = {
    ok: true,
    sessionKey: "project:alpha:cli:main",
    trust: { reach: "owner-only", trust: "live-owner" },
    telegramBound: true,
    recent: [],
  };

  it("P1 bypass true / false 가 그대로 실린다", () => {
    expect(parseSessionInitOk({ ...base, bypass: true })?.bypass).toBe(true);
    expect(parseSessionInitOk({ ...base, bypass: false })?.bypass).toBe(false);
  });

  it("P2 칸이 없으면 bypass 는 undefined, 나머지 칸은 그대로", () => {
    const result = parseSessionInitOk(base);
    expect(result).toBeDefined();
    expect(result).not.toHaveProperty("bypass");
    expect(result?.trust).toEqual(base.trust);
    expect(result?.telegramBound).toBe(true);
    expect(result?.recent).toEqual([]);
  });

  it("P3 형이 틀린 bypass 는 그 칸만 버린다 — 응답 전체가 실패하지 않는다", () => {
    const result = parseSessionInitOk({ ...base, bypass: "true" });
    expect(result).toBeDefined();
    expect(result).not.toHaveProperty("bypass");
    expect(result?.trust).toEqual(base.trust);
    expect(result?.telegramBound).toBe(true);
    expect(result?.recent).toEqual([]);
  });
});

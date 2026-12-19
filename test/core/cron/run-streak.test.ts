import { describe, expect, it } from "vitest";
import { applyRunEnding, reachesUnsubmittedAlert } from "../../../src/core/cron/run-streak.js";
import { SYSTEM_JOB_FAILURE_ALERT_THRESHOLD } from "../../../src/core/system-jobs/status.js";

describe("applyRunEnding (T-1237)", () => {
  it("failed 는 연속 실패를 올리고 max(계획 시각, 끝난 시각 + 백오프) 로 민다", () => {
    const r = applyRunEnding({ consecutiveErrors: 0, nextRunAtMs: 10_000, endedAtMs: 1_000, outcome: "failed" });
    expect(r).toEqual({ consecutiveErrors: 1, nextRunAtMs: 31_000, backoffMs: 30_000 });
  });
  it("계획 시각이 더 늦으면 앞당기지 않는다", () => {
    const r = applyRunEnding({ consecutiveErrors: 0, nextRunAtMs: 3_600_000, endedAtMs: 1_000, outcome: "aborted" });
    expect(r.nextRunAtMs).toBe(3_600_000);
  });
  it("다음 회차가 없으면 백오프 시각이 된다", () => {
    const r = applyRunEnding({ consecutiveErrors: 1, nextRunAtMs: undefined, endedAtMs: 0, outcome: "failed" });
    expect(r.nextRunAtMs).toBe(60_000);
  });
  it("completed 는 0 으로 되돌리고 다음 회차를 건드리지 않는다", () => {
    const r = applyRunEnding({ consecutiveErrors: 4, nextRunAtMs: 5, endedAtMs: 1, outcome: "completed" });
    expect(r).toEqual({ consecutiveErrors: 0, nextRunAtMs: 5, backoffMs: undefined });
  });
});

describe("reachesUnsubmittedAlert (T-1549)", () => {
  it("T-1549 U1 연속 미제출이 문턱에 닿는 회차만 true", () => {
    expect([0, 1, 2, 3, 4, 10].map(reachesUnsubmittedAlert)).toEqual([false, false, false, true, false, false]);
  });
  it("T-1549 U2 문턱은 시스템 작업 실패 알림과 같은 값이다", () => {
    expect(reachesUnsubmittedAlert(SYSTEM_JOB_FAILURE_ALERT_THRESHOLD)).toBe(true);
    expect(reachesUnsubmittedAlert(SYSTEM_JOB_FAILURE_ALERT_THRESHOLD - 1)).toBe(false);
    expect(reachesUnsubmittedAlert(SYSTEM_JOB_FAILURE_ALERT_THRESHOLD + 1)).toBe(false);
  });
});

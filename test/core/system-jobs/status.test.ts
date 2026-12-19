import { describe, expect, it } from "vitest";
import { nextRunAtMs, reachesFailureAlert, runningSystemJobsFor, SYSTEM_JOB_FAILURE_ALERT_THRESHOLD } from "../../../src/core/system-jobs/status.js";
import type { SystemJobStatus } from "../../../src/contracts/gateway/payloads.js";

describe("nextRunAtMs (T-174 D3)", () => {
  const T = 1_000_000;

  it("C-08 기록이 없으면 지금", () => {
    expect(nextRunAtMs({ lastRunAtMs: undefined, nextSlotAfterLastRunMs: undefined, retryAtMs: undefined, nowMs: T })).toBe(T);
  });

  it("C-09 대기 없으면 마지막 성공 뒤 첫 회차", () => {
    expect(nextRunAtMs({ lastRunAtMs: T - 10, nextSlotAfterLastRunMs: T + 500, retryAtMs: undefined, nowMs: T })).toBe(T + 500);
  });

  it("C-10 실패 대기와 회차 중 늦은 쪽", () => {
    expect(nextRunAtMs({ lastRunAtMs: T - 10, nextSlotAfterLastRunMs: T + 500, retryAtMs: T + 900, nowMs: T })).toBe(T + 900);
    expect(nextRunAtMs({ lastRunAtMs: T - 10, nextSlotAfterLastRunMs: T + 500, retryAtMs: T + 100, nowMs: T })).toBe(T + 500);
    expect(nextRunAtMs({ lastRunAtMs: undefined, nextSlotAfterLastRunMs: undefined, retryAtMs: T + 100, nowMs: T })).toBe(T + 100);
  });

  it("회차가 더 없으면 undefined", () => {
    expect(nextRunAtMs({ lastRunAtMs: T - 10, nextSlotAfterLastRunMs: undefined, retryAtMs: undefined, nowMs: T })).toBeUndefined();
  });
});

describe("reachesFailureAlert (T-179 D2)", () => {
  it("C3 연속 실패가 기준(3)에 닿는 회차에서만 true — 0·1·2·4·5 는 false", () => {
    expect(SYSTEM_JOB_FAILURE_ALERT_THRESHOLD).toBe(3);
    expect([0, 1, 2, 3, 4, 5].map((n) => reachesFailureAlert(n))).toEqual([false, false, false, true, false, false]);
  });
});

describe("runningSystemJobsFor (T-184 D1)", () => {
  const line = (job: string, running: boolean, projectId?: string): SystemJobStatus => ({
    job,
    ...(projectId !== undefined ? { projectId } : {}),
    running,
    consecutiveFailures: 0,
    lastRunAt: "2026-10-26T00:00:00.000Z",
    nextRunAt: "2026-10-27T00:00:00.000Z",
  });
  const all = [line("distill", true, "p1"), line("distill", true, "p2"), line("retention", true)];

  it("F-1 자기 프로젝트 것과 전역 것만 — 다른 프로젝트 것은 빠진다", () => {
    expect(runningSystemJobsFor(all, "p1")).toEqual([{ job: "distill", projectId: "p1" }, { job: "retention" }]);
  });

  it("F-2 프로젝트 없는 연결은 전역 것만", () => {
    expect(runningSystemJobsFor(all, undefined)).toEqual([{ job: "retention" }]);
  });

  it("F-3 자기 프로젝트 작업이라도 돌고 있지 않으면 없다", () => {
    expect(runningSystemJobsFor([line("distill", false, "p1")], "p1")).toEqual([]);
  });

  it("F-4 전역 작업이라도 돌고 있지 않으면 없다", () => {
    expect(runningSystemJobsFor([line("retention", false)], "p1")).toEqual([]);
  });

  it("F-5 도는 것이 없거나 목록이 비면 []", () => {
    expect(runningSystemJobsFor([line("distill", false, "p1"), line("retention", false)], "p1")).toEqual([]);
    expect(runningSystemJobsFor([], "p1")).toEqual([]);
  });

  it("F-6 원소에는 job·projectId(있을 때만)뿐 — 상태 필드가 새지 않는다", () => {
    const out = runningSystemJobsFor(all, "p1");
    expect(Object.keys(out[0]!).sort()).toEqual(["job", "projectId"]);
    expect(Object.keys(out[1]!)).toEqual(["job"]);
  });
});

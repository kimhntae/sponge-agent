import { describe, expect, it } from "vitest";
import { parseCronActivityPayload, parseCronJobSnapshots } from "../../../src/contracts/cron/activity.js";

describe("parseCronActivityPayload — U-5", () => {
  it("running 상태(최소 필드) → 통과", () => {
    const result = parseCronActivityPayload({ jobId: "j1", name: "증류", status: "running" });
    expect(result).toEqual({ jobId: "j1", name: "증류", status: "running" });
  });

  it("idle 상태 + nextRunAtMs → 통과", () => {
    const result = parseCronActivityPayload({
      jobId: "j1",
      name: "증류",
      status: "idle",
      nextRunAtMs: 1_700_000_000_000,
    });
    expect(result).toEqual({
      jobId: "j1",
      name: "증류",
      status: "idle",
      nextRunAtMs: 1_700_000_000_000,
    });
  });

  it("status가 스키마 밖 값 → undefined (신버전 서버 대비 fail-soft)", () => {
    expect(parseCronActivityPayload({ jobId: "j1", name: "증류", status: "paused" })).toBeUndefined();
  });

  it("필수 필드 누락 → undefined", () => {
    expect(parseCronActivityPayload({ status: "running" })).toBeUndefined();
  });

  it("완전히 다른 형태(비객체) → undefined", () => {
    expect(parseCronActivityPayload("not-an-object")).toBeUndefined();
    expect(parseCronActivityPayload(undefined)).toBeUndefined();
  });
});

describe("cronActivity projectId·스냅샷 (T-185)", () => {
  it("C-1 projectId 가 실린 이벤트도, 모르는 필드가 더 붙은 이벤트도 통과한다", () => {
    expect(parseCronActivityPayload({ jobId: "j1", name: "n", status: "running", projectId: "p1" })).toMatchObject({
      projectId: "p1",
    });
    expect(parseCronActivityPayload({ jobId: "j1", name: "n", status: "running", projectId: "p1", foo: 1 })).toMatchObject({
      jobId: "j1",
      status: "running",
    });
  });

  it("C-2 projectId 없는 옛 이벤트는 그대로, 타입이 틀린 projectId 는 던지지 않고 버린다", () => {
    expect(parseCronActivityPayload({ jobId: "j1", name: "n", status: "idle" })?.projectId).toBeUndefined();
    expect(() => parseCronActivityPayload({ jobId: "j1", name: "n", status: "idle", projectId: 3 })).not.toThrow();
    expect(parseCronActivityPayload({ jobId: "j1", name: "n", status: "idle", projectId: 3 })).toBeUndefined();
  });

  it("parseCronJobSnapshots — 맞는 항목만 남기고, 배열이 아니면 undefined, 빈 배열은 빈 배열", () => {
    expect(
      parseCronJobSnapshots([
        { jobId: "a", running: true },
        { running: "yes" },
        null,
        { jobId: "b", running: false, nextRunAtMs: 123, extra: 1 },
      ]),
    ).toEqual([
      { jobId: "a", running: true },
      { jobId: "b", running: false, nextRunAtMs: 123 },
    ]);
    expect(parseCronJobSnapshots("x")).toBeUndefined();
    expect(parseCronJobSnapshots(undefined)).toBeUndefined();
    expect(parseCronJobSnapshots([])).toEqual([]);
  });
});

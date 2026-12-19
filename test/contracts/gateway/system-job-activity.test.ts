/** 시스템 작업 활동 이벤트 계약 (T-174 D5, §5 C-28) — 사용자 예약의 cronActivity 와 따로다. */
import { describe, expect, it } from "vitest";
import { parseSystemJobActivityPayload, SYSTEM_JOB_ACTIVITY_EVENT } from "../../../src/contracts/gateway/system-job-activity.js";

describe("systemJobActivity 이벤트", () => {
  it("C-28 status 는 started·finished 만, job 필수, projectId 생략 가능", () => {
    expect(parseSystemJobActivityPayload({ job: "distill", projectId: "stocks", status: "started" })).toEqual({
      job: "distill",
      projectId: "stocks",
      status: "started",
    });
    expect(parseSystemJobActivityPayload({ job: "retention", status: "finished" })).toEqual({ job: "retention", status: "finished" });
    expect(parseSystemJobActivityPayload({ job: "distill", status: "running" })).toBeUndefined();
    expect(parseSystemJobActivityPayload({ status: "started" })).toBeUndefined();
    expect(parseSystemJobActivityPayload(undefined)).toBeUndefined();
  });

  // The contract file not importing the cron contract is checked in test/tooling/module-import-rules.test.ts (T-1510).
  it("이벤트 이름은 cronActivity 와 다르다", () => {
    expect(SYSTEM_JOB_ACTIVITY_EVENT).toBe("systemJobActivity");
  });
});

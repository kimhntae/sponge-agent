// T-310 — 영속 작업의 nameAuto 선택 칸: 있어도 없어도 읽히고, 포맷 버전은 그대로다.
import { describe, expect, it } from "vitest";
import { PERSISTED_CRON_VERSION, validatePersistedCronJobs } from "../../../src/contracts/cron/persisted.js";

const baseJob = {
  id: "cron:j1",
  name: "브리핑",
  schedule: { kind: "cron" as const, expr: "0 9 * * *" },
  message: "MSG",
  sessionKey: "project:daily:cli:main",
};
const file = (extra: Record<string, unknown>) => ({ version: PERSISTED_CRON_VERSION, jobs: [{ ...baseJob, ...extra }] });

describe("T-310 nameAuto 선택 칸", () => {
  it("C7 true/false 모두 통과", () => {
    expect(validatePersistedCronJobs(file({ nameAuto: true })).ok).toBe(true);
    expect(validatePersistedCronJobs(file({ nameAuto: false })).ok).toBe(true);
  });
  it("C8 칸이 없는 옛 파일도 통과한다", () => {
    expect(validatePersistedCronJobs(file({})).ok).toBe(true);
  });
  it("C9 불리언이 아니면 거부", () => {
    expect(validatePersistedCronJobs(file({ nameAuto: "true" })).ok).toBe(false);
  });
});

import { describe, expect, it } from "vitest";
import {
  parseSystemJobRunLine,
  parseSystemJobStateFile,
  SYSTEM_JOB_RUN_LINE_VERSION,
  type SystemJobRunLine,
} from "../../../src/contracts/system-jobs/job.js";

const fullLine: SystemJobRunLine = {
  job: "distill",
  projectId: "stocks",
  trigger: "missed",
  startedAt: "2026-10-25T01:00:00.000Z",
  endedAt: "2026-10-25T01:00:09.000Z",
  outcome: "failed",
  reason: "timeout",
  llmCalls: 3,
  tokens: { input: 100, output: 20, cacheRead: 5, cacheWrite: 7 },
  model: "claude-x",
  summary: "range a..b",
};

describe("시스템 작업 상태 파일 파서", () => {
  const valid = {
    version: 1,
    jobs: {
      distill: {
        lastRunAt: "2026-10-25T01:00:00.000Z",
        lastResult: { outcome: "done", at: "2026-10-25T01:00:00.000Z" },
        consecutiveFailures: 0,
      },
      review: { consecutiveFailures: 2, retryAt: "2026-10-25T02:00:00.000Z" },
    },
  };

  it("R1 올바른 입력은 타입 객체로 돌려준다", () => {
    const result = parseSystemJobStateFile(valid);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value).toEqual(valid);
  });

  it("R1 빈 jobs 도 올바르다", () => {
    expect(parseSystemJobStateFile({ version: 1, jobs: {} }).ok).toBe(true);
  });

  it("R1 필수 필드(consecutiveFailures)가 없으면 던지지 않고 실패 결과", () => {
    const result = parseSystemJobStateFile({ version: 1, jobs: { distill: {} } });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues.length).toBeGreaterThan(0);
  });

  it("R1 타입이 틀리면 실패 결과", () => {
    expect(parseSystemJobStateFile({ version: 1, jobs: { a: { consecutiveFailures: "2" } } }).ok).toBe(false);
    expect(parseSystemJobStateFile({ version: 1, jobs: { a: { consecutiveFailures: -1 } } }).ok).toBe(false);
  });

  it("R1 모르는 outcome 은 실패 결과", () => {
    const bad = { version: 1, jobs: { a: { consecutiveFailures: 0, lastResult: { outcome: "weird", at: "x" } } } };
    expect(parseSystemJobStateFile(bad).ok).toBe(false);
  });

  it("R1 모르는 추가 필드는 실패 결과", () => {
    expect(parseSystemJobStateFile({ ...valid, extra: 1 }).ok).toBe(false);
    expect(parseSystemJobStateFile({ version: 1, jobs: { a: { consecutiveFailures: 0, extra: 1 } } }).ok).toBe(false);
  });

  it("R1 버전이 다르거나 객체가 아니면 실패 결과", () => {
    expect(parseSystemJobStateFile({ version: 2, jobs: {} }).ok).toBe(false);
    expect(parseSystemJobStateFile(null).ok).toBe(false);
    expect(parseSystemJobStateFile("x").ok).toBe(false);
  });
});

describe("시스템 작업 실행 기록 줄 파서", () => {
  it("R1 D21 필드 전부가 왕복한다", () => {
    const result = parseSystemJobRunLine(JSON.parse(JSON.stringify(fullLine)));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value).toEqual(fullLine);
  });

  it("R1 선택 필드(projectId·reason·model·summary)가 없어도 올바르다", () => {
    const { projectId, reason, model, summary, ...rest } = fullLine;
    void projectId;
    void reason;
    void model;
    void summary;
    expect(parseSystemJobRunLine({ ...rest, outcome: "done" }).ok).toBe(true);
  });

  it("R1 필수 필드가 없으면 실패 결과", () => {
    const { job, ...rest } = fullLine;
    void job;
    const result = parseSystemJobRunLine(rest);
    expect(result.ok).toBe(false);
    const { tokens, ...noTokens } = fullLine;
    void tokens;
    expect(parseSystemJobRunLine(noTokens).ok).toBe(false);
  });

  it("R1 타입이 틀리면 실패 결과", () => {
    expect(parseSystemJobRunLine({ ...fullLine, llmCalls: "3" }).ok).toBe(false);
    expect(parseSystemJobRunLine({ ...fullLine, llmCalls: 1.5 }).ok).toBe(false);
    expect(parseSystemJobRunLine({ ...fullLine, tokens: { ...fullLine.tokens, input: -1 } }).ok).toBe(false);
  });

  it("R1 모르는 outcome·trigger 는 실패 결과", () => {
    expect(parseSystemJobRunLine({ ...fullLine, outcome: "weird" }).ok).toBe(false);
    expect(parseSystemJobRunLine({ ...fullLine, trigger: "manual" }).ok).toBe(false);
  });

  it("R1 모르는 추가 필드는 실패 결과 (줄과 tokens 모두)", () => {
    expect(parseSystemJobRunLine({ ...fullLine, extra: 1 }).ok).toBe(false);
    expect(parseSystemJobRunLine({ ...fullLine, tokens: { ...fullLine.tokens, total: 1 } }).ok).toBe(false);
  });

  it("R1 trigger 네 값이 모두 받아들여진다", () => {
    for (const trigger of ["scheduled", "missed", "request", "prepare"] as const) {
      expect(parseSystemJobRunLine({ ...fullLine, trigger }).ok).toBe(true);
    }
  });
});

describe("실행 이력 줄 판 (T-1737)", () => {
  it("T-1737 C1 v 없는 줄은 지금처럼 통과", () => {
    expect(parseSystemJobRunLine(fullLine).ok).toBe(true);
  });

  it("T-1737 C2 v:1 이 적힌 줄도 통과(닫힌 스키마가 v 를 안다)", () => {
    expect(parseSystemJobRunLine({ ...fullLine, v: 1 }).ok).toBe(true);
    expect(SYSTEM_JOB_RUN_LINE_VERSION).toBe(1);
  });

  it("T-1737 C3 모르는 칸은 여전히 거절(닫힌 스키마 유지)", () => {
    expect(parseSystemJobRunLine({ ...fullLine, future: 1 }).ok).toBe(false);
  });
});

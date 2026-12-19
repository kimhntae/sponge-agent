import { describe, expect, it } from "vitest";
import { CRON_LAST_RUN_FIRST_LINE_MAX, parseCronLastRunFile } from "../../../src/contracts/cron/last-run.js";

const ok = { version: 1, runs: { "cron:a": { firedAtMs: 1, outcome: "completed", firstLine: "본문" } } };

describe("cron-last-run.json 스키마 (T-229)", () => {
  it("T-229 LR-C1 올바른 파일은 통과한다 (firstLine 은 선택)", () => {
    expect(parseCronLastRunFile(ok).ok).toBe(true);
    expect(parseCronLastRunFile({ version: 1, runs: { "cron:a": { firedAtMs: 1, outcome: "aborted" } } }).ok).toBe(true);
  });

  it("T-229 LR-C2 version 이 1 이 아니면 거부", () => {
    expect(parseCronLastRunFile({ ...ok, version: 2 }).ok).toBe(false);
  });

  it("T-1220 LR-C5 outcome started 는 첫 줄 없이 통과한다 — 끝나기 전의 접수 기록", () => {
    expect(parseCronLastRunFile({ version: 1, runs: { "cron:a": { firedAtMs: 1, outcome: "started" } } }).ok).toBe(true);
  });

  it("T-1549 L1 outcome undelivered 는 첫 줄이 있어도 없어도 통과한다 — 결과를 잃은 완료", () => {
    expect(parseCronLastRunFile({ version: 1, runs: { "cron:a": { firedAtMs: 1, outcome: "undelivered" } } }).ok).toBe(true);
    expect(
      parseCronLastRunFile({ version: 1, runs: { "cron:a": { firedAtMs: 1, outcome: "undelivered", firstLine: "본문" } } }).ok,
    ).toBe(true);
  });

  it("T-229 LR-C3 T-1549 L2 outcome 은 completed·failed·aborted(+ T-1220 started · T-1549 undelivered) 뿐 — success·ok 는 거부", () => {
    for (const outcome of ["success", "ok", "error", "lost", "delivered"]) {
      expect(parseCronLastRunFile({ version: 1, runs: { "cron:a": { firedAtMs: 1, outcome } } }).ok).toBe(false);
    }
  });

  it("T-229 LR-C4 firedAtMs 비숫자·runs 비객체·너무 긴 firstLine 은 거부", () => {
    expect(parseCronLastRunFile({ version: 1, runs: { "cron:a": { firedAtMs: "x", outcome: "failed" } } }).ok).toBe(false);
    expect(parseCronLastRunFile({ version: 1, runs: [] }).ok).toBe(false);
    const long = "가".repeat(CRON_LAST_RUN_FIRST_LINE_MAX + 1);
    expect(parseCronLastRunFile({ version: 1, runs: { "cron:a": { firedAtMs: 1, outcome: "failed", firstLine: long } } }).ok).toBe(false);
  });

  it("T-1974 네트워크를 기다리는 회차는 최상위 칸이다 — 없어도 통과하고, 실패 시각이 없거나 숫자가 아니면 거부한다", () => {
    const withRetry = (retry: unknown) => parseCronLastRunFile({ ...ok, networkRetry: { "cron:a": retry } }).ok;
    expect(withRetry({ failedAtMs: 2 })).toBe(true);
    expect(withRetry({ failedAtMs: 2, scheduledAtMs: 1, firstLine: "네트워크" })).toBe(true);
    expect(withRetry({ scheduledAtMs: 1 })).toBe(false);
    expect(withRetry({ failedAtMs: "x" })).toBe(false);
  });
});

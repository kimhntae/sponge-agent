// T-1974 — 연결 실패로 끝난 회차를 언제 보류하고, 기다리는 동안 무엇을 할지의 판정. 시각·제한 시간은 모두 인자다.
import { describe, expect, it } from "vitest";
import {
  addAwakeWait,
  judgeRetry,
  MAX_AWAKE_WAIT_MS,
  NETWORK_RETRY_MIN_DELAY_MS,
  shouldHoldForRetry,
  type HoldInput,
  type RetryInput,
} from "../../../src/core/cron/network-retry.js";

const SEC = 1_000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const NOW = 1_800_000_000_000;
const TIMEOUT = 10 * MIN;

const failure = (over: Partial<HoldInput> = {}): HoldInput => ({
  errorKind: "network",
  toolsUsed: false,
  isRetry: false,
  nextRunAtMs: NOW + 24 * HOUR,
  nowMs: NOW,
  timeoutMs: TIMEOUT,
  ...over,
});
const waiting = (over: Partial<RetryInput> = {}): RetryInput => ({
  nowMs: NOW,
  notBeforeMs: NOW,
  nextRunAtMs: NOW + 24 * HOUR,
  timeoutMs: TIMEOUT,
  awakeWaitedMs: 0,
  networkBack: true,
  ...over,
});

describe("연결 실패 회차의 보류 (T-1974)", () => {
  it("C1 도구 없이 연결 실패로 끝나고 다음 회차가 멀면 보류한다", () => {
    expect(shouldHoldForRetry(failure())).toBe(true);
  });

  it.each<[string, Partial<HoldInput>]>([
    ["다른 실패 종류", { errorKind: "overloaded" }],
    ["시간 초과", { errorKind: "timeout" }],
    ["종류를 모른다", { errorKind: undefined }],
    ["도구를 불렀다", { toolsUsed: true }],
    ["도구를 불렀는지 모른다", { toolsUsed: undefined }],
    ["이미 다시 실행한 것이다", { isRetry: true }],
  ])("C2 %s — 보류하지 않는다", (_why, over) => {
    expect(shouldHoldForRetry(failure(over))).toBe(false);
  });

  it("C3 다음 회차가 30초 + 제한 시간 정각이면 안 하고, 1ms 라도 뒤면 한다", () => {
    const edge = NOW + 30 * SEC + TIMEOUT;
    expect(shouldHoldForRetry(failure({ nextRunAtMs: edge }))).toBe(false);
    expect(shouldHoldForRetry(failure({ nextRunAtMs: edge + 1 }))).toBe(true);
  });

  it("C4 다음 회차가 없는 1회성은 보류한다", () => {
    expect(shouldHoldForRetry(failure({ nextRunAtMs: undefined }))).toBe(true);
  });
});

describe("기다리는 회차의 판정 (T-1974)", () => {
  it.each([
    ["지났다", NOW - 1],
    ["제한 시간 안에 온다", NOW + TIMEOUT],
  ])("C5 다음 정규 회차가 %s — 네트워크가 돌아왔어도 포기한다", (_when, nextRunAtMs) => {
    expect(judgeRetry(waiting({ nextRunAtMs }))).toEqual({ action: "give-up", reason: "next-run" });
  });

  it("C6 깨어 기다린 시간이 1시간 정각이면 계속 기다리고, 넘으면 포기한다", () => {
    expect(MAX_AWAKE_WAIT_MS).toBe(HOUR);
    expect(judgeRetry(waiting({ awakeWaitedMs: HOUR, networkBack: false }))).toEqual({ action: "wait" });
    expect(judgeRetry(waiting({ awakeWaitedMs: HOUR + 1 }))).toEqual({ action: "give-up", reason: "waited-too-long" });
  });

  it("C7 돌아왔어도 실패 뒤 30초 전에는 기다리고, 30초부터 실행한다", () => {
    expect(NETWORK_RETRY_MIN_DELAY_MS).toBe(30 * SEC);
    const notBeforeMs = NOW + NETWORK_RETRY_MIN_DELAY_MS;
    expect(judgeRetry(waiting({ notBeforeMs, nowMs: NOW + 29_999 }))).toEqual({ action: "wait" });
    expect(judgeRetry(waiting({ notBeforeMs, nowMs: NOW + 30_000 }))).toEqual({ action: "run" });
  });

  it("C8 30초가 지났어도 돌아오기 전이면 기다린다", () => {
    expect(judgeRetry(waiting({ networkBack: false }))).toEqual({ action: "wait" });
  });

  it("C9 깨어 있던 간격은 그대로 더하고, 잠들어 벌어진 간격은 2분까지만 더한다", () => {
    expect(addAwakeWait(0, MIN)).toBe(MIN);
    expect(addAwakeWait(MIN, 8 * HOUR)).toBe(3 * MIN);
    expect(addAwakeWait(MIN, -5)).toBe(MIN);
  });
});

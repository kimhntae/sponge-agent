import { describe, expect, it } from "vitest";
import {
  GATEWAY_LAUNCHED_UP_TIMEOUT_MS,
  GATEWAY_UP_TIMEOUT_MS,
  nextEnsureStep,
  type EnsureStepInput,
} from "../../../src/core/gateway/ensure-policy.js";
import type { GatewayPresence } from "../../../src/core/gateway/presence.js";

const MINE = 41;
const OTHER = 77;
const NEW_PID = 88;
/** 짧은 상한(15초)이 지난 시점 — 손잡이 없는 기동·띄우지 않음의 마감. */
const LATE = GATEWAY_UP_TIMEOUT_MS;

const step = (presence: GatewayPresence, over: Partial<EnsureStepInput> = {}) =>
  nextEnsureStep({ presence, childExited: false, waited: false, elapsedMs: 0, rechecked: false, ...over });

const session = { launched: { mode: "session" as const } };
const service = { launched: { mode: "service" as const } };

describe("nextEnsureStep — 기동 보장의 다음 행동 (T-118)", () => {
  it("P1 처음 판정에서 내 Gateway가 답하면 already", () => {
    expect(step({ state: "running", pid: MINE })).toEqual({ kind: "already", pid: MINE });
  });

  // T-131 D4: 버전이 다른 Gateway 에는 붙지 않는다 — 판정(decideIncompatible)을 실어 돌려준다.
  it("P2·C4-8 처음 판정에서 버전이 다른 응답이면 incompatible + 판정 — 시작·붙기 단계가 없다", () => {
    expect(step({ state: "incompatible", pid: MINE, gatewayProtocol: 2, activity: { activeRuns: 0, clients: 0 } })).toEqual({
      kind: "incompatible",
      verdict: { action: "restart", pid: MINE },
      gatewayProtocol: 2,
    });
    expect(step({ state: "incompatible", pid: MINE, activity: { activeRuns: 1, clients: 0 } })).toEqual({
      kind: "incompatible",
      verdict: { action: "inform", why: "busy", activity: { activeRuns: 1, clients: 0 } },
    });
    expect(step({ state: "incompatible" })).toEqual({ kind: "incompatible", verdict: { action: "inform", why: "not-ours" } });
    expect(JSON.stringify(step({ state: "incompatible" }))).not.toContain("legacy");
  });

  it("P2′ 띄운 뒤에 버전이 다른 Gateway 가 답해도 incompatible — 마감까지 기다리지 않는다 (다른 설치를 가리키는 서비스)", () => {
    expect(step({ state: "incompatible", pid: NEW_PID }, { ...service, waited: true })).toEqual({
      kind: "incompatible",
      verdict: { action: "inform", why: "unknown-activity" },
    });
  });

  it("P3 꺼져 있고 아직 안 띄웠으면 launch", () => {
    expect(step({ state: "off" })).toEqual({ kind: "launch" });
  });

  it("P4 남이 포트를 쓰면 blocked — 남의 Gateway / Gateway 아닌 프로그램", () => {
    expect(step({ state: "foreign", pid: OTHER })).toEqual({ kind: "blocked", reason: "foreign", pid: OTHER });
    expect(step({ state: "port-taken" })).toEqual({ kind: "blocked", reason: "port-taken" });
  });

  it("P5 launch 직후 같은 반복에서 다시 물으면 다시 launch 가 아니라 wait — 마감이면 실패", () => {
    expect(step({ state: "off" }, session)).toEqual({ kind: "wait" });
    expect(step({ state: "off" }, { ...session, elapsedMs: LATE })).toEqual({
      kind: "failed",
      failure: { kind: "timeout", mode: "session", stopLaunched: true, limitMs: GATEWAY_UP_TIMEOUT_MS },
    });
  });

  it("P6 띄운 것이 살아 있고 응답 없음이면 wait", () => {
    expect(step({ state: "unresponsive", pid: MINE }, session)).toEqual({ kind: "wait" });
    expect(step({ state: "off" }, { ...session, waited: true })).toEqual({ kind: "wait" });
  });

  it("P7 띄운 래퍼가 끝났으면 한 번 더 본다 — 남의 응답이면 두 번째 확인을 요구한다", () => {
    expect(step({ state: "off" }, { ...session, childExited: true })).toEqual({ kind: "recheck", confirmForeign: false });
    expect(step({ state: "foreign", pid: OTHER }, { ...session, childExited: true })).toEqual({ kind: "recheck", confirmForeign: true });
  });

  it("P8 재확인 결과가 응답 없음도 뜨는 중도 아니면 exited, 남의 것이면 blocked", () => {
    const after = { ...session, childExited: true, waited: true, rechecked: true };
    expect(step({ state: "off" }, after)).toEqual({ kind: "failed", failure: { kind: "exited" } });
    expect(step({ state: "port-taken" }, after)).toEqual({ kind: "failed", failure: { kind: "exited" } });
    expect(step({ state: "foreign", pid: OTHER }, after)).toEqual({ kind: "blocked", reason: "foreign", pid: OTHER });
  });

  it("P8 재확인 결과가 아직 뜨는 중이면 계속 기다린다", () => {
    expect(step({ state: "unresponsive", pid: OTHER }, { ...session, childExited: true, waited: true, rechecked: true })).toEqual({ kind: "wait" });
  });

  it("P9 띄운 래퍼가 살아 있을 때 응답하면 started(모드 포함), 래퍼가 끝난 뒤의 응답은 joined", () => {
    expect(step({ state: "running", pid: MINE }, { ...service, waited: true })).toEqual({ kind: "started", mode: "service", pid: MINE });
    expect(step({ state: "running", pid: MINE }, { ...session, childExited: true, waited: true, rechecked: true })).toEqual({ kind: "joined", pid: MINE });
  });

  it("P10 세션 모드로 띄웠는데 마감이면 timeout 이고 띄운 것을 정리한다", () => {
    expect(step({ state: "unresponsive", pid: MINE }, { ...session, waited: true, elapsedMs: LATE })).toEqual({
      kind: "failed",
      failure: { kind: "timeout", mode: "session", stopLaunched: true, limitMs: GATEWAY_UP_TIMEOUT_MS },
    });
  });

  it("P11 상시 모드로 띄웠는데 마감이면 timeout 이지만 정리하지 않는다", () => {
    expect(step({ state: "off" }, { ...service, waited: true, elapsedMs: LATE })).toEqual({
      kind: "failed",
      failure: { kind: "timeout", mode: "service", stopLaunched: false, limitMs: GATEWAY_UP_TIMEOUT_MS },
    });
  });

  it("P12 띄우지 않았거나 띄운 것이 끝난 상태에서 응답 없는 Gateway 가 마감이면 unresponsive — 건드리지 않는다", () => {
    expect(step({ state: "unresponsive", pid: OTHER }, { waited: true, elapsedMs: LATE })).toEqual({
      kind: "failed",
      failure: { kind: "unresponsive", pid: OTHER },
    });
    expect(step({ state: "unresponsive", pid: OTHER }, { ...session, childExited: true, waited: true, elapsedMs: LATE, rechecked: true })).toEqual({
      kind: "failed",
      failure: { kind: "unresponsive", pid: OTHER },
    });
  });

  it("P12 띄우지 않았는데 마감이 와도 정리 요청은 없다", () => {
    const result = step({ state: "incompatible" }, { waited: true, elapsedMs: LATE });
    expect(result.kind).toBe("incompatible");
    const offTimeout = nextEnsureStep({ presence: { state: "unresponsive", pid: OTHER }, childExited: false, waited: true, elapsedMs: LATE, rechecked: false });
    expect(offTimeout).not.toMatchObject({ failure: { stopLaunched: true } });
  });

  it("P13 응답 없는 Gateway 를 기다리다 답하면 joined", () => {
    expect(step({ state: "unresponsive", pid: OTHER })).toEqual({ kind: "wait" });
    expect(step({ state: "running", pid: OTHER }, { waited: true })).toEqual({ kind: "joined", pid: OTHER });
  });

  it("P14 같은 입력이면 같은 출력이고 입력을 바꾸지 않는다", () => {
    const input: EnsureStepInput = Object.freeze({
      presence: Object.freeze({ state: "off" as const }),
      launched: Object.freeze({ mode: "session" as const }),
      childExited: true,
      waited: true,
      elapsedMs: 0,
      rechecked: false,
    });
    expect(nextEnsureStep(input)).toEqual(nextEnsureStep(input));
  });

  it("P15 마감과 응답이 같은 회면 응답이 이긴다", () => {
    expect(step({ state: "running", pid: MINE }, { ...session, waited: true, elapsedMs: LATE })).toEqual({ kind: "started", mode: "session", pid: MINE });
    expect(step({ state: "running", pid: OTHER }, { waited: true, elapsedMs: LATE })).toEqual({ kind: "joined", pid: OTHER });
  });
});

describe("상한은 정책이 고른다 — 살아 있는 내 Gateway 만 60초 (T-204)", () => {
  const alive = { launched: { mode: "session" as const, hasHandle: true } };

  it("W204-P1 내가 띄운 세션 Gateway 가 살아 있으면 15초를 넘겨도 기다리고, 60초를 넘기면 정리하며 실패한다", () => {
    const unresponsive = { state: "off" as const };
    expect(step(unresponsive, { ...alive, waited: true, elapsedMs: 15_001 })).toEqual({ kind: "wait" });
    expect(step(unresponsive, { ...alive, waited: true, elapsedMs: 59_999 })).toEqual({ kind: "wait" });
    expect(step(unresponsive, { ...alive, waited: true, elapsedMs: 60_001 })).toEqual({
      kind: "failed",
      failure: { kind: "timeout", mode: "session", stopLaunched: true, limitMs: 60_000 },
    });
  });

  it("W204-P2 띄우지 않고 남의 응답 없는 Gateway 를 기다리면 15초에 unresponsive — 정리 요청 없음", () => {
    expect(step({ state: "unresponsive", pid: OTHER }, { waited: true, elapsedMs: 15_001 })).toEqual({
      kind: "failed",
      failure: { kind: "unresponsive", pid: OTHER },
    });
  });

  it("W204-P3 상시 모드로 시작했으면 15초 상한이다 — 정리하지 않는다", () => {
    expect(step({ state: "off" }, { launched: { mode: "service", hasHandle: true }, waited: true, elapsedMs: 15_001 })).toEqual({
      kind: "failed",
      failure: { kind: "timeout", mode: "service", stopLaunched: false, limitMs: 15_000 },
    });
  });

  it("W204-P4 손잡이 없이 띄운 세션 기동은 살아 있는지 몰라 15초 상한이다", () => {
    const noHandle = { launched: { mode: "session" as const, hasHandle: false } };
    expect(step({ state: "off" }, { ...noHandle, waited: true, elapsedMs: 14_999 })).toEqual({ kind: "wait" });
    expect(step({ state: "off" }, { ...noHandle, waited: true, elapsedMs: 15_001 })).toEqual({
      kind: "failed",
      failure: { kind: "timeout", mode: "session", stopLaunched: true, limitMs: 15_000 },
    });
  });

  it("W204-P5 자식이 끝났으면 60초를 적용하지 않는다 — 다시 보고 exited", () => {
    for (const elapsedMs of [5_000, 30_000]) {
      expect(step({ state: "off" }, { ...alive, childExited: true, waited: true, elapsedMs })).toEqual({ kind: "recheck", confirmForeign: false });
      expect(step({ state: "off" }, { ...alive, childExited: true, waited: true, elapsedMs, rechecked: true })).toEqual({
        kind: "failed",
        failure: { kind: "exited" },
      });
    }
    // Still starting after the wrapper ended: the short limit applies again.
    expect(step({ state: "unresponsive", pid: NEW_PID }, { ...alive, childExited: true, waited: true, elapsedMs: 30_000, rechecked: true })).toEqual({
      kind: "failed",
      failure: { kind: "unresponsive", pid: NEW_PID },
    });
  });

  it("W204-P6 60초 상한 정각에 답하면 응답이 이긴다", () => {
    expect(step({ state: "running", pid: NEW_PID }, { ...alive, waited: true, elapsedMs: 60_000 })).toEqual({
      kind: "started",
      mode: "session",
      pid: NEW_PID,
    });
  });

  it("W204-P7 상한 상수는 정책 모듈의 것이다", () => {
    expect(GATEWAY_UP_TIMEOUT_MS).toBe(15_000);
    expect(GATEWAY_LAUNCHED_UP_TIMEOUT_MS).toBe(60_000);
  });
});

describe("launchd 가 늦게 올리는 서비스 기동은 그 지연만큼 더 기다린다 (T-1418)", () => {
  const delayed = (respawnDelayMs: number) => ({ launched: { mode: "service" as const, respawnDelayMs } });

  it("T1418-P1 지연이 없는 서비스 기동은 15초 상한 그대로", () => {
    expect(step({ state: "off" }, { ...service, elapsedMs: GATEWAY_UP_TIMEOUT_MS - 1 })).toEqual({ kind: "wait" });
    expect(step({ state: "off" }, { ...service, elapsedMs: GATEWAY_UP_TIMEOUT_MS })).toMatchObject({
      kind: "failed",
      failure: { kind: "timeout", mode: "service", limitMs: GATEWAY_UP_TIMEOUT_MS },
    });
  });

  it("T1418-P2 지연 25초면 상한 40초 — 39.9초는 wait, 40초는 정리 없는 timeout", () => {
    expect(step({ state: "off" }, { ...delayed(25_000), elapsedMs: 39_900 })).toEqual({ kind: "wait" });
    expect(step({ state: "off" }, { ...delayed(25_000), elapsedMs: 40_000 })).toEqual({
      kind: "failed",
      failure: { kind: "timeout", mode: "service", stopLaunched: false, limitMs: 40_000 },
    });
  });

  it("T1418-P3 지연이 짧아도 부팅 여유 15초가 붙는다 — 지연 5초면 상한 20초", () => {
    expect(step({ state: "off" }, { ...delayed(5_000), elapsedMs: 19_999 })).toEqual({ kind: "wait" });
    expect(step({ state: "off" }, { ...delayed(5_000), elapsedMs: 20_000 })).toMatchObject({ failure: { limitMs: 20_000 } });
  });

  it("T1418-P4 지연 60초면 상한 75초", () => {
    expect(step({ state: "off" }, { ...delayed(60_000), elapsedMs: 74_999 })).toEqual({ kind: "wait" });
    expect(step({ state: "off" }, { ...delayed(60_000), elapsedMs: 75_000 })).toMatchObject({ failure: { limitMs: 75_000 } });
  });

  it("T1418-P5 세션 모드에는 지연이 섞이지 않는다 — 살아 있는 자식 60초·손잡이 없음 15초", () => {
    const alive = { launched: { mode: "session" as const, hasHandle: true, respawnDelayMs: 25_000 } };
    expect(step({ state: "off" }, { ...alive, elapsedMs: GATEWAY_LAUNCHED_UP_TIMEOUT_MS - 1 })).toEqual({ kind: "wait" });
    expect(step({ state: "off" }, { ...alive, elapsedMs: GATEWAY_LAUNCHED_UP_TIMEOUT_MS })).toMatchObject({
      failure: { kind: "timeout", mode: "session", limitMs: GATEWAY_LAUNCHED_UP_TIMEOUT_MS },
    });
    const noHandle = { launched: { mode: "session" as const, respawnDelayMs: 25_000 } };
    expect(step({ state: "off" }, { ...noHandle, elapsedMs: GATEWAY_UP_TIMEOUT_MS })).toMatchObject({
      failure: { limitMs: GATEWAY_UP_TIMEOUT_MS },
    });
  });

  it("T1418-P6 상한 정각에 답하면 응답이 이긴다", () => {
    expect(step({ state: "running", pid: NEW_PID }, { ...delayed(25_000), elapsedMs: 30_000 })).toEqual({
      kind: "started",
      mode: "service",
      pid: NEW_PID,
    });
  });
});

describe("서비스 기동 호출이 launchd 지연 동안 막혀도 돌아온 뒤 부팅 여유가 남는다 (T-1889)", () => {
  const svc = (respawnDelayMs: number, startedAtMs?: number, returnedAtMs?: number) => ({
    launched: {
      mode: "service" as const,
      respawnDelayMs,
      ...(startedAtMs !== undefined ? { startedAtMs } : {}),
      ...(returnedAtMs !== undefined ? { returnedAtMs } : {}),
    },
  });
  const limitAt = (over: Partial<EnsureStepInput>) => {
    const failed = step({ state: "off" }, { ...over, elapsedMs: 1_000_000 });
    return failed.kind === "failed" && failed.failure.kind === "timeout" ? failed.failure.limitMs : undefined;
  };

  it("T1889-P1 세션 모드는 launch 시각을 보지 않는다 — 15초", () => {
    const sessionTimed = { launched: { mode: "session" as const, startedAtMs: 0, returnedAtMs: 40_000 } };
    expect(limitAt(sessionTimed)).toBe(GATEWAY_UP_TIMEOUT_MS);
  });

  it("T1889-P2 서비스·지연 0·즉시 반환은 15초", () => {
    expect(limitAt(svc(0, 0, 0))).toBe(15_000);
  });

  it("T1889-P3 서비스·지연 25초·즉시 반환은 40초", () => {
    expect(limitAt(svc(25_000, 0, 0))).toBe(40_000);
  });

  it("T1889-P4 지연 2초로 잡혔지만 start 가 40초 막혔다 — 한도 55초, 50초는 wait·56초는 timeout (12-06 ① 모양)", () => {
    expect(limitAt(svc(2_000, 0, 40_000))).toBe(55_000);
    expect(step({ state: "off" }, { ...svc(2_000, 0, 40_000), elapsedMs: 50_000 })).toEqual({ kind: "wait" });
    expect(step({ state: "off" }, { ...svc(2_000, 0, 40_000), elapsedMs: 56_000 })).toMatchObject({
      kind: "failed",
      failure: { kind: "timeout", mode: "service", stopLaunched: false, limitMs: 55_000 },
    });
  });

  it("T1889-P5 지연 추정 0(흔적 없음)이어도 start 가 40초 막혔으면 한도 55초", () => {
    expect(limitAt(svc(0, 0, 40_000))).toBe(55_000);
  });

  it("T1889-P6 지연은 start 를 부른 시각부터 센다 — 지연 30초·시작 5초·반환 8초면 50초", () => {
    expect(limitAt(svc(30_000, 5_000, 8_000))).toBe(50_000);
  });

  it("T1889-P7 launch 시각이 없으면 이전 식 그대로 — 지연 0 은 15초, 25초는 40초", () => {
    expect(limitAt(svc(0))).toBe(15_000);
    expect(limitAt(svc(25_000))).toBe(40_000);
  });
});

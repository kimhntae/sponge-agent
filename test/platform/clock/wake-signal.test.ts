// T-1236 — 깨어남 신호 (journal 20261112_t1236-cron-wake, design §5 WS).
// 실사용 11-11: 배터리에서 18초 깬 틈에 시작한 예약 run 이 다시 잠들었다가, 한 시간 뒤 깨는 순간
// run 시간 초과(10분)와 web_search 시간 초과로 죽었다. 실제로 돈 시간은 18초 남짓이다.
//
// 가짜 시계 고정틀: 잠듦 S = 단조 시계에만 S 를 더한다(가짜 타이머는 돌리지 않는다 — 그 사이 heartbeat 가
// 돌지 않은 것과 같다). 깨어 있음 X = vi.advanceTimersByTime(X).
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  awakeTimeoutSignal,
  createWakeSignal,
  HEARTBEAT_MS,
  realTimeTimer,
  SLEEP_GAP_MS,
  STABLE_WAKE_MS,
  wakeExcusesFailure,
  type AwakeTimer,
  type WakeSignal,
} from "../../../src/platform/clock/wake-signal.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";

const TOL = 1_000;
const SEC = 1_000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;

let sleptOffset = 0;
let signal: WakeSignal | undefined;

function fixture() {
  const logger = new InMemoryStructuredLogger();
  signal = createWakeSignal({ monotonicMs: () => Date.now() + sleptOffset, logger });
  const s = signal;
  return {
    signal: s,
    logger,
    sleep: (ms: number) => {
      sleptOffset += ms;
    },
    awake: (ms: number) => vi.advanceTimersByTime(ms),
    wakes: () => logger.snapshot().filter((e) => e.event === "clock.wake.detected"),
  };
}

function near(actual: number, expected: number, tol = TOL) {
  expect(actual).toBeGreaterThanOrEqual(expected - tol);
  expect(actual).toBeLessThanOrEqual(expected + tol);
}

beforeEach(() => {
  vi.useFakeTimers();
  sleptOffset = 0;
});
afterEach(() => {
  signal?.stop();
  signal = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("createWakeSignal — 잠듦 감지", () => {
  it("WS-1 잠듦이 없으면 잠든 시간 0, 깬 적 없음(Infinity), 로그 없음", () => {
    const f = fixture();
    const start = f.signal.nowMs();
    f.awake(10 * MIN);
    expect(f.signal.sleptBetween(start, f.signal.nowMs())).toBe(0);
    expect(f.signal.awakeSinceWakeMs()).toBe(Infinity);
    expect(f.wakes()).toHaveLength(0);
  });

  it("WS-2 박동 간격이 주기+SLEEP_GAP_MS 정확히면 잠듦 아님, 1ms 넘으면 잠듦", () => {
    const f = fixture();
    const start = f.signal.nowMs();
    // 다음 박동은 1초 뒤 — 그 박동이 직전 박동보다 정확히 주기+문턱 늦게 오게 한다.
    f.sleep(SLEEP_GAP_MS);
    f.awake(HEARTBEAT_MS);
    expect(f.signal.sleptBetween(start, f.signal.nowMs())).toBe(0);
    expect(f.wakes()).toHaveLength(0);

    f.sleep(SLEEP_GAP_MS + 1);
    f.awake(HEARTBEAT_MS);
    expect(f.signal.sleptBetween(start, f.signal.nowMs())).toBeGreaterThan(0);
    expect(f.wakes()).toHaveLength(1);
  });

  it("WS-3 닫힌 잠듦 — 깨어 18초 → 잠듦 1시간 → 깨어 5초", () => {
    const f = fixture();
    const start = f.signal.nowMs();
    f.awake(18 * SEC);
    f.sleep(HOUR);
    f.awake(5 * SEC);
    near(f.signal.sleptBetween(start, f.signal.nowMs()), HOUR);
    near(f.signal.awakeSinceWakeMs(), 5 * SEC);
    const wakes = f.wakes();
    expect(wakes).toHaveLength(1);
    near(wakes[0]!["sleptMs"] as number, HOUR);
  });

  it("WS-4 열린 간격 — heartbeat 가 돌기 전 조회도 이미 잠듦을 센다", () => {
    const f = fixture();
    const start = f.signal.nowMs();
    f.awake(18 * SEC);
    f.sleep(HOUR);
    // 타이머를 하나도 돌리지 않는다: 깨는 순간 먼저 도는 타이머가 보는 값.
    expect(f.signal.sleptBetween(start, f.signal.nowMs())).toBeGreaterThanOrEqual(HOUR - TOL);
    expect(f.signal.awakeSinceWakeMs()).toBeLessThanOrEqual(TOL);
  });

  it("WS-5 조회 구간과 겹친 만큼만 센다", () => {
    const f = fixture();
    const t0 = f.signal.nowMs();
    f.awake(10 * SEC);
    const beforeSleep = f.signal.nowMs();
    f.sleep(HOUR);
    f.awake(10 * SEC);
    const end = f.signal.nowMs();
    expect(f.signal.sleptBetween(t0, beforeSleep - 2 * SEC)).toBe(0);
    near(f.signal.sleptBetween(beforeSleep + 30 * MIN, end), 30 * MIN);
    near(f.signal.sleptBetween(t0, end), HOUR);
  });

  it("WS-6 잠듦 두 번 — 합과 마지막 깨어남 기준", () => {
    const f = fixture();
    const start = f.signal.nowMs();
    f.sleep(30 * MIN);
    f.awake(2 * MIN);
    f.sleep(20 * MIN);
    f.awake(10 * SEC);
    near(f.signal.sleptBetween(start, f.signal.nowMs()), 50 * MIN, 2 * TOL);
    near(f.signal.awakeSinceWakeMs(), 10 * SEC);
    expect(f.wakes()).toHaveLength(2);
  });

  it("WS-7 기록 한도를 넘어도 최근 잠듦은 그대로 센다", () => {
    const f = fixture();
    let tenthFromLast = 0;
    for (let i = 0; i < 1025; i += 1) {
      if (i === 1015) tenthFromLast = f.signal.nowMs();
      f.sleep(20 * SEC);
      f.awake(2 * SEC);
    }
    near(f.signal.sleptBetween(tenthFromLast, f.signal.nowMs()), 10 * 20 * SEC, 10 * TOL);
  });
});

describe("awakeTimeout — 깨어 있던 시간만 잰다", () => {
  it("WS-8 11-11 재현 — 18초 깨어 있다 1시간 잠들어도 깬 직후 터지지 않고, 깨어 있던 합 600초에서 1회", () => {
    const f = fixture();
    const fire = vi.fn();
    f.signal.awakeTimeout(600 * SEC, fire);
    f.awake(18 * SEC);
    f.sleep(HOUR);
    f.awake(1 * SEC);
    expect(fire).not.toHaveBeenCalled();
    f.awake(580 * SEC);
    expect(fire).not.toHaveBeenCalled();
    f.awake(1 * SEC + TOL);
    expect(fire).toHaveBeenCalledTimes(1);
    f.awake(10 * MIN);
    expect(fire).toHaveBeenCalledTimes(1);
  });

  it("WS-8b 짧은 시간 초과도 잠든 구간을 빼고 깨어 있던 합에서 터진다", () => {
    const f = fixture();
    const fire = vi.fn();
    f.signal.awakeTimeout(10 * SEC, fire);
    f.awake(2 * SEC);
    f.sleep(HOUR);
    f.awake(7 * SEC); // 깨어 있던 합 9초
    expect(fire).not.toHaveBeenCalled();
    f.awake(1 * SEC + TOL);
    expect(fire).toHaveBeenCalledTimes(1);
  });

  it("WS-9 잠듦 없는 만기", () => {
    const f = fixture();
    const fire = vi.fn();
    f.signal.awakeTimeout(5_000, fire);
    f.awake(4_999);
    expect(fire).not.toHaveBeenCalled();
    f.awake(1);
    expect(fire).toHaveBeenCalledTimes(1);
    f.awake(MIN);
    expect(fire).toHaveBeenCalledTimes(1);
  });

  it("WS-10 취소 — 만기 전, 그리고 잠듦을 지난 뒤", () => {
    const f = fixture();
    const a = vi.fn();
    const cancelA = f.signal.awakeTimeout(5 * SEC, a);
    cancelA();
    f.awake(MIN);
    expect(a).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);

    const b = vi.fn();
    const cancelB = f.signal.awakeTimeout(30 * SEC, b);
    f.awake(10 * SEC);
    f.sleep(HOUR);
    f.awake(15 * SEC); // 깨어 있던 합 25초 — 아직 만기 전
    expect(b).not.toHaveBeenCalled();
    cancelB();
    f.awake(10 * MIN);
    expect(b).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
  });

  it("WS-11 awakeTimeoutSignal — TimeoutError 이유값, 잠듦 뒤 깬 직후에는 아직 안 끊김", () => {
    const f = fixture();
    const a = awakeTimeoutSignal(f.signal, 5 * SEC, "시간 초과 문구");
    f.awake(5 * SEC);
    expect(a.signal.aborted).toBe(true);
    const reason = a.signal.reason as unknown;
    expect(reason).toBeInstanceOf(DOMException);
    expect((reason as DOMException).name).toBe("TimeoutError");
    expect((reason as DOMException).message).toBe("시간 초과 문구");

    const b = awakeTimeoutSignal(f.signal, 30 * SEC, "x");
    f.awake(18 * SEC);
    f.sleep(HOUR);
    f.awake(1 * SEC);
    expect(b.signal.aborted).toBe(false);
    b.cancel();
  });

  it("WS-12 realTimeTimer — 벽시계로 1회, 취소하면 0회", () => {
    const timer: AwakeTimer = realTimeTimer;
    const fire = vi.fn();
    timer.awakeTimeout(1_000, fire);
    vi.advanceTimersByTime(1_000);
    expect(fire).toHaveBeenCalledTimes(1);
    const other = vi.fn();
    const cancel = timer.awakeTimeout(1_000, other);
    cancel();
    vi.advanceTimersByTime(5_000);
    expect(other).not.toHaveBeenCalled();
  });

  it("WS-13 stop() 뒤에는 감지도 heartbeat 도 없다", () => {
    const f = fixture();
    f.signal.stop();
    expect(vi.getTimerCount()).toBe(0);
    f.sleep(HOUR);
    f.awake(MIN);
    expect(f.wakes()).toHaveLength(0);
  });

  it("WS-15 상수", () => {
    expect(SLEEP_GAP_MS).toBe(10_000);
    expect(STABLE_WAKE_MS).toBe(90_000);
  });
});

describe("heartbeat 는 프로세스를 붙잡지 않는다", () => {
  it("WS-14 신호만 만들고 stop() 하지 않은 자식 프로세스가 스스로 끝난다", { timeout: 30_000 }, () => {
    vi.useRealTimers();
    const modulePath = fileURLToPath(new URL("../../../src/platform/clock/wake-signal.ts", import.meta.url));
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", "-e", `import(${JSON.stringify(modulePath)}).then((m) => { m.createWakeSignal(); });`],
      // Generous for a loaded machine: a held process would never exit, so any finite bound tells them apart.
      { timeout: 20_000, encoding: "utf-8" },
    );
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
  });
});

// T-1279 — 실패가 잠듦 탓인가 (journal 20261113_t1279-wake-cooldown, design §5 C1~C6).
describe("wakeExcusesFailure — 잠듦·깬 직후 실패 면제", () => {
  function wakeOf(sleptMs: number, awakeSinceWakeMs: number) {
    const sleptBetween = vi.fn((_from: number, _to: number) => sleptMs);
    return { sleptBetween, awakeSinceWakeMs: () => awakeSinceWakeMs, nowMs: () => 5_000 };
  }

  it("C1 잠듦 0, 깬 적 없음(Infinity) → null", () => {
    expect(wakeExcusesFailure(wakeOf(0, Infinity), 1_000)).toBeNull();
  });

  it("C2 시도 구간에 잠듦 → 면제, 본 값을 돌려준다", () => {
    expect(wakeExcusesFailure(wakeOf(3_000, 10 * MIN), 1_000)).toEqual({ sleptMs: 3_000, awakeSinceWakeMs: 10 * MIN });
  });

  it("C3 깬 지 STABLE_WAKE_MS - 1 → 면제", () => {
    expect(wakeExcusesFailure(wakeOf(0, STABLE_WAKE_MS - 1), 1_000)).not.toBeNull();
  });

  it("C4 깬 지 STABLE_WAKE_MS 정확히 → null (안정)", () => {
    expect(wakeExcusesFailure(wakeOf(0, STABLE_WAKE_MS), 1_000)).toBeNull();
  });

  it("C5 방금 깸(0) → 면제", () => {
    expect(wakeExcusesFailure(wakeOf(0, 0), 1_000)).toEqual({ sleptMs: 0, awakeSinceWakeMs: 0 });
  });

  it("C6 잠듦은 [시도 시작, 지금] 구간으로 묻는다", () => {
    const wake = wakeOf(0, Infinity);
    wakeExcusesFailure(wake, 1_234);
    expect(wake.sleptBetween).toHaveBeenCalledWith(1_234, 5_000);
  });
});

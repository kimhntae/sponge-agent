import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TypingIndicator } from "../../../src/platform/streaming/typing-indicator.js";

function make(overrides: { intervalMs?: number; ttlMs?: number } = {}) {
  const sends: number[] = [];
  const indicator = new TypingIndicator({
    send: () => { sends.push(Date.now()); },
    intervalMs: overrides.intervalMs ?? 10_000,
    ttlMs: overrides.ttlMs ?? 60_000,
  });
  return { indicator, sends };
}

describe("TypingIndicator", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("start 하면 곧바로 한 번 보낸다", () => {
    const { indicator, sends } = make();
    indicator.start();
    expect(sends.length).toBe(1);
  });

  it("start 를 거듭 불러도 한 번만 시작한다", () => {
    const { indicator, sends } = make();
    indicator.start();
    indicator.start();
    expect(sends.length).toBe(1);
  });

  it("일정 간격으로 다시 보낸다", () => {
    const { indicator, sends } = make({ intervalMs: 1_000 });
    indicator.start();
    vi.advanceTimersByTime(1_000);
    expect(sends.length).toBe(2);
    vi.advanceTimersByTime(1_000);
    expect(sends.length).toBe(3);
  });

  it("stop 하면 더 보내지 않는다", () => {
    const { indicator, sends } = make({ intervalMs: 1_000 });
    indicator.start();
    indicator.stop();
    vi.advanceTimersByTime(5_000);
    expect(sends.length).toBe(1);
  });

  it("stop 뒤 start 는 봉인돼 다시 시작하지 않는다", () => {
    const { indicator, sends } = make();
    indicator.start();
    indicator.stop();
    indicator.start();
    expect(sends.length).toBe(1);
  });

  it("stop 은 여러 번 불러도 안전하다", () => {
    const { indicator, sends } = make();
    indicator.start();
    indicator.stop();
    expect(() => indicator.stop()).not.toThrow();
    expect(sends.length).toBe(1);
  });

  it("끝 신호가 없어도 TTL 이 지나면 멈춘다", () => {
    const { indicator, sends } = make({ intervalMs: 1_000, ttlMs: 2_500 });
    indicator.start();
    vi.advanceTimersByTime(10_000);
    expect(sends.length).toBe(3); // 0s·1s·2s 에 보내고 TTL 2.5s 에 멈춘다
  });

  it("refresh 하면 TTL 을 마지막 갱신부터 잰다", () => {
    const { indicator, sends } = make({ intervalMs: 1_000, ttlMs: 2_500 });
    indicator.start();
    vi.advanceTimersByTime(2_000);
    indicator.refresh();
    vi.advanceTimersByTime(2_000); // 원래 TTL(2.5s)을 지났지만 갱신 뒤 2s 라 계속 보낸다
    expect(sends.length).toBe(5); // 0~4s
    vi.advanceTimersByTime(10_000); // 더 갱신이 없으면 갱신 2.5s 뒤(4.5s)에 멈춘다
    expect(sends.length).toBe(5);
  });

  it("꺼졌거나 봉인된 표시는 refresh 로 되살아나지 않는다", () => {
    const { indicator, sends } = make({ intervalMs: 1_000, ttlMs: 2_500 });
    indicator.refresh();
    expect(sends.length).toBe(0);
    indicator.start();
    indicator.stop();
    indicator.refresh();
    vi.advanceTimersByTime(5_000);
    expect(sends.length).toBe(1);
  });
});

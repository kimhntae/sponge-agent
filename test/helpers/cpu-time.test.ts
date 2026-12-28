import { statSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { startCpuTimer } from "./cpu-time.js";

const cpuMs = (from: NodeJS.CpuUsage): number => {
  const used = process.cpuUsage(from);
  return (used.user + used.system) / 1_000;
};

describe("startCpuTimer (T-2145)", () => {
  it("이 프로세스가 쓴 CPU 시간(user+system)을 밀리초로 준다", () => {
    const outer = process.cpuUsage();
    const used = startCpuTimer();
    const inner = process.cpuUsage();
    // statSync adds system time, so a timer that drops it falls below the inner reading.
    while (cpuMs(inner) < 200) for (let i = 0; i < 200; i += 1) statSync(".");
    const innerMs = cpuMs(inner);
    const timed = used();
    expect(timed).toBeGreaterThanOrEqual(innerMs);
    expect(timed).toBeLessThanOrEqual(cpuMs(outer));
  });

  // The CPU reading and the clocks are injected (T-2318): a real sleep cannot be bounded, because `process.cpuUsage`
  // also counts what other threads of this process (GC, thread pool) burn meanwhile.
  it("잠든 시간은 세지 않는다", () => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "hrtime"] });
    let now = { user: 1_000_000, system: 200_000 };
    const cpuUsage = vi
      .spyOn(process, "cpuUsage")
      .mockImplementation((from) => (from ? { user: now.user - from.user, system: now.system - from.system } : now));
    try {
      const used = startCpuTimer();
      vi.advanceTimersByTime(60_000);
      now = { user: 1_007_000, system: 203_000 };
      expect(used()).toBe(10);
    } finally {
      cpuUsage.mockRestore();
      vi.useRealTimers();
    }
  });
});

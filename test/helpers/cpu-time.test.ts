import { statSync } from "node:fs";
import { describe, expect, it } from "vitest";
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

  it("잠든 시간은 세지 않는다", async () => {
    const used = startCpuTimer();
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(used()).toBeLessThan(250);
  });
});

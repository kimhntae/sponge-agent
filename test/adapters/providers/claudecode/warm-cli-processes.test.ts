import { describe, it, expect, vi, afterEach } from "vitest";
import {
  CLAUDECODE_WARM_IDLE_MS,
  WarmCliProcesses,
  type WarmCliEntry,
} from "../../../../src/adapters/providers/claudecode/warm-cli-processes.js";
import type { CliProcess } from "../../../../src/adapters/providers/claudecode/cli-process.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";

// T-1918 — 살려 둔 프로세스 목록: 꺼내 쓰고, 성공한 턴 뒤 돌려 놓고, 버릴 때는 늘 죽이고 한 번 거둔다.

function fakeProcess() {
  const proc = {
    hasClosed: false,
    onIdle: undefined as ((e: "line" | "exited") => void) | undefined,
    kill: vi.fn(() => {
      proc.hasClosed = true;
    }),
    listen: vi.fn(),
  };
  return proc;
}
function entry(id = "s-1") {
  const process = fakeProcess();
  const release = vi.fn(async () => undefined);
  const e: WarmCliEntry = { process: process as unknown as CliProcess, cliSessionId: id, configKey: "k", release };
  return { e, process, release };
}
const reasons = (logger: InMemoryStructuredLogger) =>
  logger.snapshot().filter((x) => x.event === "claudecode.warm.discarded").map((x) => (x as { reason?: string }).reason);

afterEach(() => {
  vi.useRealTimers();
});

describe("WarmCliProcesses (T-1918)", () => {
  it("P0 기본 대기 시간은 캐시 유효 시간 1시간이다", () => {
    expect(CLAUDECODE_WARM_IDLE_MS).toBe(60 * 60 * 1000);
  });

  it("P1 take 는 꺼내 목록에서 빼므로 두 번째 take 는 undefined 다", async () => {
    const pool = new WarmCliProcesses({ idleMs: 1000 });
    const { e } = entry();
    await pool.keep("k1", e);
    expect(pool.take("k1")).toBe(e);
    expect(pool.take("k1")).toBeUndefined();
    expect(pool.size).toBe(0);
  });

  it("P2 같은 키에 두 번 keep 하면 앞 항목을 죽이고 거둔다", async () => {
    const logger = new InMemoryStructuredLogger();
    const pool = new WarmCliProcesses({ idleMs: 1000, logger });
    const a = entry("a");
    const b = entry("b");
    await pool.keep("k1", a.e);
    await pool.keep("k1", b.e);
    expect(a.process.kill).toHaveBeenCalled();
    expect(a.release).toHaveBeenCalledTimes(1);
    expect(pool.take("k1")).toBe(b.e);
    expect(reasons(logger)).toEqual(["replaced"]);
  });

  it("P3 주입한 대기 시간이 지나면 버린다 — 직전엔 남아 있다", async () => {
    vi.useFakeTimers();
    const logger = new InMemoryStructuredLogger();
    const pool = new WarmCliProcesses({ idleMs: 1000, logger });
    const { e, process, release } = entry();
    await pool.keep("k1", e);
    await vi.advanceTimersByTimeAsync(999);
    expect(process.kill).not.toHaveBeenCalled();
    expect(pool.size).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(process.kill).toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
    expect(pool.size).toBe(0);
    expect(reasons(logger)).toEqual(["idle"]);
  });

  it("P4 꺼내 쓰는 동안에는 대기 시간이 흐르지 않는다", async () => {
    vi.useFakeTimers();
    const pool = new WarmCliProcesses({ idleMs: 1000 });
    const { e, process } = entry();
    await pool.keep("k1", e);
    pool.take("k1");
    await vi.advanceTimersByTimeAsync(5000);
    expect(process.kill).not.toHaveBeenCalled();
  });

  it("P5 같은 항목을 두 길로 버려도 kill·release·로그는 한 번이다", async () => {
    const logger = new InMemoryStructuredLogger();
    const pool = new WarmCliProcesses({ idleMs: 1000, logger });
    const { e, release } = entry();
    await pool.keep("k1", e);
    const taken = pool.take("k1")!;
    await Promise.all([pool.letGo("k1", taken, "turn-cut"), pool.letGo("k1", taken, "session-end")]);
    expect(release).toHaveBeenCalledTimes(1);
    expect(reasons(logger)).toEqual(["turn-cut"]);
  });

  it("P6 쉬는 동안의 줄·종료는 각각 idle-line·exited 로 버리고, discardAll 은 모든 키를 버린다", async () => {
    const logger = new InMemoryStructuredLogger();
    const pool = new WarmCliProcesses({ idleMs: 1000, logger });
    const a = entry("a");
    const b = entry("b");
    const c = entry("c");
    const d = entry("d");
    await pool.keep("ka", a.e);
    await pool.keep("kb", b.e);
    await pool.keep("kc", c.e);
    await pool.keep("kd", d.e);
    a.process.onIdle?.("line");
    b.process.hasClosed = true;
    b.process.onIdle?.("exited");
    await new Promise((r) => setImmediate(r));
    await pool.discardAll("shutdown");
    expect(reasons(logger).sort()).toEqual(["exited", "idle-line", "shutdown", "shutdown"]);
    expect(b.process.kill).not.toHaveBeenCalled(); // already gone
    for (const x of [a, c, d]) expect(x.process.kill).toHaveBeenCalled();
    for (const x of [a, b, c, d]) expect(x.release).toHaveBeenCalledTimes(1);
    expect(pool.size).toBe(0);
    for (const entryLog of logger.snapshot()) expect(Object.keys(entryLog).sort()).toEqual(expect.arrayContaining(["sessionKey", "reason"]));
  });

  it("P7 이미 닫힌 프로세스는 keep 하지 않고 exited 로 버린다", async () => {
    const logger = new InMemoryStructuredLogger();
    const pool = new WarmCliProcesses({ idleMs: 1000, logger });
    const { e, process, release } = entry();
    process.hasClosed = true;
    await pool.keep("k1", e);
    expect(pool.size).toBe(0);
    expect(release).toHaveBeenCalledTimes(1);
    expect(reasons(logger)).toEqual(["exited"]);
  });
});

/**
 * T-1486 — Gateway 종료가 프로젝트 Chrome 에 주는 기다림. 실제 Chrome 은 `Browser.close` 뒤 0.2~1.1초에 나갔고,
 * 공통 자원 상한(1초)에 걸리면 pid 파일을 지우기 전에 프로세스가 끝났다. 브라우저 자원은 자기 상한(1.4초)으로
 * 기다리고, 그보다 늦으면 sponge 가 띄운 Chrome 을 강제로 끝내고 pid 파일을 지운다(T-1759).
 */
import { describe, expect, it, vi } from "vitest";
import type { ChannelAdapter } from "../../../../src/contracts/channels/adapter.js";
import {
  BROWSER_DISPOSE_TIMEOUT_MS,
  CHANNEL_STOP_TIMEOUT_MS,
  DRAIN_WRITES_TIMEOUT_MS,
  RUN_ABORT_WAIT_MS,
  browserShutdownResource,
  createShutdownSteps,
} from "../../../../src/entrypoints/gateway/assembly/gateway-core.js";
import { createShutdown, disposeResources } from "../../../../src/entrypoints/gateway/shutdown.js";
import { BrowserFleet } from "../../../../src/platform/browser/fleet.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { SHUTDOWN_DEADLINE_MS } from "../../../../src/core/gateway/shutdown-deadline.js";
import { FakeClock, fakeFleetDeps } from "../../../helpers/fake-browser.js";

const events = (logger: InMemoryStructuredLogger, event: string) =>
  (logger.snapshot() as Array<Record<string, unknown>>).filter((e) => e["event"] === event);

/** A fleet with one running Chrome that exits `exitAfterMs` after it receives `Browser.close`. */
async function fleetClosingAfter(exitAfterMs: number) {
  const fake = fakeFleetDeps();
  const fleet = new BrowserFleet(fake.deps);
  await fleet.run("alpha", "s1", async () => 1);
  const { chrome, cdp } = fake.launched[0]!;
  cdp.handlers.set("Browser.close", async () => {
    fake.clock.setTimeout(() => chrome.exit(), exitAfterMs);
    return {};
  });
  return { ...fake, fleet };
}

describe("브라우저 종료 자원 (T-1486)", () => {
  it("T-B1 브라우저 상한 1.4초 — 채널·drain·브라우저 상한의 합이 전체 상한보다 작다", () => {
    expect(BROWSER_DISPOSE_TIMEOUT_MS).toBe(1_400);
    expect(CHANNEL_STOP_TIMEOUT_MS + RUN_ABORT_WAIT_MS + DRAIN_WRITES_TIMEOUT_MS + BROWSER_DISPOSE_TIMEOUT_MS).toBe(4_900);
    expect(CHANNEL_STOP_TIMEOUT_MS + RUN_ABORT_WAIT_MS + DRAIN_WRITES_TIMEOUT_MS + BROWSER_DISPOSE_TIMEOUT_MS).toBeLessThan(
      SHUTDOWN_DEADLINE_MS,
    );
  });

  it("T-W1 조립이 쓰는 브라우저 자원은 이름 browser·상한 BROWSER_DISPOSE_TIMEOUT_MS 이고 fleet.dispose 를 부른다", async () => {
    const dispose = vi.fn(async () => {});
    const resource = browserShutdownResource({ dispose, killRemaining: () => {} });
    expect(resource.name).toBe("browser");
    expect(resource.timeoutMs).toBe(BROWSER_DISPOSE_TIMEOUT_MS);
    await resource.dispose();
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("W9 브라우저 자원의 forceDispose 는 fleet.killRemaining 을 부른다 (T-1759)", () => {
    const killRemaining = vi.fn();
    const resource = browserShutdownResource({ dispose: async () => {}, killRemaining });
    expect(killRemaining).not.toHaveBeenCalled();
    resource.forceDispose?.();
    expect(killRemaining).toHaveBeenCalledTimes(1);
  });

  it("T-B3 Chrome 이 1.2초에 나가면 종료 절차 안에서 pid 파일이 지워지고 timeout 이 없다", async () => {
    const { fleet, clock, pidFiles } = await fleetClosingAfter(1_200);
    expect(pidFiles.size).toBe(1);
    const logger = new InMemoryStructuredLogger();
    let done = false;
    const disposing = disposeResources([browserShutdownResource(fleet)], logger, {
      timeoutMs: 1_000,
      startTimer: (fn, ms) => clock.setTimeout(fn, ms),
    }).then(() => void (done = true));
    await clock.advance(1_200);
    await disposing;
    expect(done).toBe(true);
    expect(pidFiles.size).toBe(0);
    expect(events(logger, "gateway.resource.dispose.timeout")).toHaveLength(0);
    expect(events(logger, "gateway.resource.disposed")).toEqual([expect.objectContaining({ name: "browser" })]);
  });

  it("T-B3 대조 — 공통 상한(1초)이면 기다림이 먼저 끝나 그 시점에 pid 파일이 남는다(수정 전 증상)", async () => {
    const { fleet, clock, pidFiles } = await fleetClosingAfter(1_200);
    const logger = new InMemoryStructuredLogger();
    let pidFilesAtEnd = -1;
    const disposing = disposeResources([{ name: "browser", dispose: () => fleet.dispose() }], logger, {
      timeoutMs: 1_000,
      startTimer: (fn, ms) => clock.setTimeout(fn, ms),
    }).then(() => void (pidFilesAtEnd = pidFiles.size));
    await clock.advance(1_000);
    await disposing;
    expect(pidFilesAtEnd).toBe(1);
    expect(events(logger, "gateway.resource.dispose.timeout")).toEqual([
      expect.objectContaining({ name: "browser", timeoutMs: 1_000 }),
    ]);
  });

  it("T-B4·W10 Chrome 이 1.4초 안에 안 나가면 그 순간 강제로 끝내고 pid 파일을 지운다 — forced 1건, 더 기다리지 않는다 (T-1759)", async () => {
    const { fleet, clock, launched, pidFiles } = await fleetClosingAfter(3_000);
    const { chrome } = launched[0]!;
    const logger = new InMemoryStructuredLogger();
    let pidFilesAtEnd = -1;
    const disposing = disposeResources([browserShutdownResource(fleet)], logger, {
      timeoutMs: 1_000,
      startTimer: (fn, ms) => clock.setTimeout(fn, ms),
    }).then(() => void (pidFilesAtEnd = pidFiles.size));
    await clock.advance(BROWSER_DISPOSE_TIMEOUT_MS - 1);
    expect({ killed: chrome.killed, pidFiles: pidFiles.size }).toEqual({ killed: 0, pidFiles: 1 });
    await clock.advance(1);
    await disposing;
    expect({ killed: chrome.killed, pidFilesAtEnd }).toEqual({ killed: 1, pidFilesAtEnd: 0 });
    expect(events(logger, "gateway.resource.dispose.forced")).toEqual([
      expect.objectContaining({ name: "browser", timeoutMs: BROWSER_DISPOSE_TIMEOUT_MS }),
    ]);
    expect(events(logger, "gateway.resource.dispose.timeout")).toHaveLength(0);
  });

  it("T-B2 최악 — 채널·run 중단·쓰기·브라우저가 모두 상한까지 멈춰도 전체 상한 전에 exit(0)", async () => {
    const clock = new FakeClock();
    const startTimer = (fn: () => void, ms: number) => clock.setTimeout(fn, ms);
    const logger = new InMemoryStructuredLogger();
    const hang = () => new Promise<void>(() => {});
    const steps = createShutdownSteps({
      channels: new Map([["telegram", { stop: vi.fn(hang) } as unknown as ChannelAdapter]]),
      logger,
      stopCron: () => {},
      stopSystemJobs: () => {},
      closeWs: async () => {},
      removePidFile: () => {},
      // The real abort waits up to `waitMs` for the cut runs; the fake takes all of it.
      abortActiveRuns: (_reason, options) =>
        new Promise((resolve) => void clock.setTimeout(() => resolve({ aborted: 1, unfinished: 1 }), options.waitMs)),
      writes: [{ name: "transcript", settle: hang }],
      resources: [{ name: "browser", dispose: hang, timeoutMs: BROWSER_DISPOSE_TIMEOUT_MS }],
      startTimer,
    });
    const exits: Array<{ code: number; at: number }> = [];
    const shutdown = createShutdown({
      logger,
      ...steps,
      exit: (code) => void exits.push({ code, at: clock.now() }),
      deadlineMs: SHUTDOWN_DEADLINE_MS,
      startDeadline: (fn, ms) => void clock.setTimeout(fn, ms),
    });
    void shutdown({ reason: "signal", signal: "SIGTERM" });
    await clock.advance(SHUTDOWN_DEADLINE_MS - 1);
    expect(exits).toEqual([{ code: 0, at: 4_900 }]);
    expect(events(logger, "gateway.shutdown.forced")).toHaveLength(0);
    expect(events(logger, "gateway.resource.dispose.timeout")).toEqual([
      expect.objectContaining({ name: "browser", timeoutMs: BROWSER_DISPOSE_TIMEOUT_MS }),
    ]);
  });
});

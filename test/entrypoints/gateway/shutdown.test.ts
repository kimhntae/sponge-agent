import { describe, expect, it, vi } from "vitest";
import type { ChannelAdapter } from "../../../src/contracts/channels/adapter.js";
import { createIdleHandler } from "../../../src/entrypoints/gateway/keep-alive.js";
import {
  createShutdown,
  disposeResources,
  settleWrites,
  stopChannelAdapters,
  type PendingWrites,
  type ShutdownCause,
  type ShutdownDeps,
  type ShutdownResource,
} from "../../../src/entrypoints/gateway/shutdown.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";

function assemble(options: { release?: () => Promise<void>; drain?: () => Promise<void>; dispose?: () => Promise<void> } = {}) {
  const logger = new InMemoryStructuredLogger();
  const exits: number[] = [];
  const order: string[] = [];
  let fireDeadline: (() => void) | undefined;
  let releases = 0;
  const shutdown = createShutdown({
    logger,
    deadlineMs: 5_000,
    exit: (code) => {
      exits.push(code);
      order.push(`exit:${String(code)}`);
    },
    release:
      options.release ??
      (async () => {
        releases += 1;
        order.push("release");
      }),
    drain: options.drain ?? (async () => {}),
    dispose: options.dispose ?? (async () => {}),
    startDeadline: (onDeadline) => {
      fireDeadline = onDeadline;
    },
  });
  const logs = (event: string) =>
    (logger.snapshot() as Array<Record<string, unknown>>).filter((entry) => entry["event"] === event);
  return { shutdown, logs, exits, order, releases: () => releases, fireDeadline: () => fireDeadline?.() };
}

const SIGTERM: ShutdownCause = { reason: "signal", signal: "SIGTERM" };

describe("Gateway 종료 절차", () => {
  it("신호로 끝나면 정리 뒤에 gateway.shutdown을 한 번 남기고 0으로 끝낸다", async () => {
    const app = assemble();
    await app.shutdown(SIGTERM);
    expect(app.order).toEqual(["release", "exit:0"]);
    expect(app.logs("gateway.shutdown")).toEqual([expect.objectContaining({ reason: "signal", signal: "SIGTERM" })]);
  });

  it("idle 종료는 gateway.shutdown이 reason:idle 한 줄뿐이다 — reason:signal이 따라 붙지 않는다", async () => {
    const app = assemble();
    const onIdle = createIdleHandler({
      collect: () => [],
      logger: new InMemoryStructuredLogger(),
      shutdown: (trigger) => void app.shutdown({ reason: "idle", trigger }),
    });
    onIdle("disconnect");
    await flush();
    const entries = app.logs("gateway.shutdown");
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ reason: "idle", trigger: "disconnect" });
    expect(entries[0]).not.toHaveProperty("signal");
    expect(app.exits).toEqual([0]);
  });

  it("도는 중에 다른 계기가 와도 다시 시작하지 않고 처음 계기만 남는다", async () => {
    let finish: () => void = () => {};
    let releases = 0;
    const app = assemble({
      release: () =>
        new Promise<void>((resolve) => {
          releases += 1;
          finish = resolve;
        }),
    });
    const first = app.shutdown({ reason: "idle", trigger: "run-ended" });
    await app.shutdown(SIGTERM);
    await app.shutdown({ reason: "signal", signal: "SIGINT" });
    finish();
    await first;
    expect(releases).toBe(1);
    expect(app.logs("gateway.shutdown")).toEqual([expect.objectContaining({ reason: "idle", trigger: "run-ended" })]);
    expect(app.exits).toEqual([0]);
  });

  it("정리가 상한 안에 끝나지 않으면 계기와 함께 forced를 남기고 1로 끝낸다", () => {
    const app = assemble({ release: () => new Promise<void>(() => {}) });
    void app.shutdown(SIGTERM);
    app.fireDeadline();
    expect(app.logs("gateway.shutdown.forced")).toEqual([
      expect.objectContaining({ reason: "signal", signal: "SIGTERM", afterMs: 5_000 }),
    ]);
    expect(app.logs("gateway.shutdown")).toEqual([]);
    expect(app.exits).toEqual([1]);
  });
});

/** 어댑터 대역 — `stop`만 쓴다. */
function fakeAdapter(stop: () => Promise<void>): ChannelAdapter {
  return { stop: vi.fn(stop) } as unknown as ChannelAdapter;
}

/** 주입 타이머 — 시작·해제를 기록하고 원할 때 발화한다. */
function fakeTimers() {
  const timers: Array<{ ms: number; fire: () => void; cancelled: boolean; fired: boolean }> = [];
  return {
    timers,
    startTimer: (onTimeout: () => void, ms: number) => {
      const t = {
        ms,
        cancelled: false,
        fired: false,
        fire: () => {
          t.fired = true;
          onTimeout();
        },
      };
      timers.push(t);
      return () => {
        t.cancelled = true;
      };
    },
    fireAll: () => timers.filter((t) => !t.cancelled).forEach((t) => t.fire()),
  };
}

const noop = async (): Promise<void> => {};

const flush = async () => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

describe("stopChannelAdapters", () => {
  const entriesOf = (logger: InMemoryStructuredLogger, event: string) =>
    (logger.snapshot() as Array<Record<string, unknown>>).filter((e) => e["event"] === event);

  it("U1 빈 레지스트리는 즉시 끝나고 로그·타이머가 없다", async () => {
    const logger = new InMemoryStructuredLogger();
    const clock = fakeTimers();
    await stopChannelAdapters(new Map(), logger, { timeoutMs: 2_000, startTimer: clock.startTimer });
    expect(logger.snapshot()).toEqual([]);
    expect(clock.timers).toHaveLength(0);
  });

  it("U2 어댑터마다 stop을 한 번 부르고 stopped를 남긴다", async () => {
    const logger = new InMemoryStructuredLogger();
    const a = fakeAdapter(async () => {});
    const b = fakeAdapter(async () => {});
    await stopChannelAdapters(new Map([["a", a], ["b", b]]), logger, { timeoutMs: 2_000, startTimer: fakeTimers().startTimer });
    expect(a.stop).toHaveBeenCalledTimes(1);
    expect(b.stop).toHaveBeenCalledTimes(1);
    expect(entriesOf(logger, "gateway.channel.stopped")).toEqual([
      expect.objectContaining({ level: "info", channel: "a" }),
      expect.objectContaining({ level: "info", channel: "b" }),
    ]);
    expect(entriesOf(logger, "gateway.channel.stop.timeout")).toEqual([]);
  });

  it("U3 reject는 격리돼 failed만 남고 다른 어댑터는 멈춘다", async () => {
    const logger = new InMemoryStructuredLogger();
    const bad = fakeAdapter(() => Promise.reject(new Error("boom")));
    const ok = fakeAdapter(async () => {});
    await stopChannelAdapters(new Map([["bad", bad], ["ok", ok]]), logger, { timeoutMs: 2_000, startTimer: fakeTimers().startTimer });
    expect(entriesOf(logger, "gateway.channel.stop.failed")).toEqual([
      expect.objectContaining({ level: "warn", channel: "bad", error: "boom" }),
    ]);
    expect(entriesOf(logger, "gateway.channel.stopped")).toEqual([expect.objectContaining({ channel: "ok" })]);
  });

  it("U4 동기 throw도 격리된다", async () => {
    const logger = new InMemoryStructuredLogger();
    const bad = { stop: () => { throw new Error("sync"); } } as unknown as ChannelAdapter;
    const ok = fakeAdapter(async () => {});
    await stopChannelAdapters(new Map([["bad", bad], ["ok", ok]]), logger, { timeoutMs: 2_000, startTimer: fakeTimers().startTimer });
    expect(entriesOf(logger, "gateway.channel.stop.failed")).toEqual([expect.objectContaining({ channel: "bad", error: "sync" })]);
    expect(ok.stop).toHaveBeenCalledTimes(1);
  });

  it("U5 병렬이다 — 앞 어댑터가 pending이어도 뒤 어댑터의 stop이 이미 불린다", async () => {
    const a = fakeAdapter(() => new Promise<void>(() => {}));
    const b = fakeAdapter(async () => {});
    void stopChannelAdapters(new Map([["a", a], ["b", b]]), new InMemoryStructuredLogger(), { timeoutMs: 2_000, startTimer: fakeTimers().startTimer });
    await flush();
    expect(b.stop).toHaveBeenCalledTimes(1);
  });

  it("U6 돌아오지 않으면 상한 발화 뒤 끝나고 timeout만 남는다", async () => {
    const logger = new InMemoryStructuredLogger();
    const clock = fakeTimers();
    const hung = fakeAdapter(() => new Promise<void>(() => {}));
    const done = stopChannelAdapters(new Map([["hung", hung]]), logger, { timeoutMs: 2_000, startTimer: clock.startTimer });
    await flush();
    clock.fireAll();
    await done;
    expect(entriesOf(logger, "gateway.channel.stop.timeout")).toEqual([
      expect.objectContaining({ level: "warn", channel: "hung", timeoutMs: 2_000 }),
    ]);
    expect(entriesOf(logger, "gateway.channel.stopped")).toEqual([]);
    expect(entriesOf(logger, "gateway.channel.stop.failed")).toEqual([]);
  });

  it("U7 상한은 어댑터마다 독립이다", async () => {
    const logger = new InMemoryStructuredLogger();
    const clock = fakeTimers();
    const hung = fakeAdapter(() => new Promise<void>(() => {}));
    const ok = fakeAdapter(async () => {});
    const done = stopChannelAdapters(new Map([["hung", hung], ["ok", ok]]), logger, { timeoutMs: 2_000, startTimer: clock.startTimer });
    await flush();
    clock.fireAll();
    await done;
    expect(entriesOf(logger, "gateway.channel.stop.timeout")).toEqual([expect.objectContaining({ channel: "hung" })]);
    expect(entriesOf(logger, "gateway.channel.stopped")).toEqual([expect.objectContaining({ channel: "ok" })]);
  });

  it("U8 성공·실패한 어댑터의 타이머는 해제된다", async () => {
    const clock = fakeTimers();
    const ok = fakeAdapter(async () => {});
    const bad = fakeAdapter(() => Promise.reject(new Error("x")));
    await stopChannelAdapters(new Map([["ok", ok], ["bad", bad]]), new InMemoryStructuredLogger(), { timeoutMs: 2_000, startTimer: clock.startTimer });
    expect(clock.timers).toHaveLength(2);
    expect(clock.timers.every((t) => t.cancelled)).toBe(true);
  });

  it("U9 상한 안에 끝난 어댑터는 타이머가 뒤늦게 발화해도 timeout이 없다", async () => {
    const logger = new InMemoryStructuredLogger();
    const clock = fakeTimers();
    await stopChannelAdapters(new Map([["ok", fakeAdapter(async () => {})]]), logger, { timeoutMs: 2_000, startTimer: clock.startTimer });
    const before = logger.snapshot().length;
    clock.timers.forEach((t) => t.fire());
    await flush();
    expect(logger.snapshot()).toHaveLength(before);
    expect(entriesOf(logger, "gateway.channel.stop.timeout")).toEqual([]);
  });

  it("U10 타이머는 timeoutMs로 어댑터 수만큼 시작된다", async () => {
    const clock = fakeTimers();
    await stopChannelAdapters(
      new Map([["a", fakeAdapter(async () => {})], ["b", fakeAdapter(async () => {})]]),
      new InMemoryStructuredLogger(),
      { timeoutMs: 1_234, startTimer: clock.startTimer },
    );
    expect(clock.timers.map((t) => t.ms)).toEqual([1_234, 1_234]);
  });
});

describe("release 조합 — 채널 정지 → 크론 정지 → WS 닫기 → pid 삭제", () => {
  function release(channels: Map<string, ChannelAdapter>) {
    const logger = new InMemoryStructuredLogger();
    const clock = fakeTimers();
    const order: string[] = [];
    const run = async () => {
      await stopChannelAdapters(channels, logger, { timeoutMs: 2_000, startTimer: clock.startTimer });
      order.push("cron");
      order.push("ws");
      order.push("pid");
    };
    return { logger, clock, order, run };
  }

  it("C1·C4 멈춘 채널은 상한 발화 전에는 뒤 정리를 막고, 발화 뒤 순서대로 한 번씩 실행된다", async () => {
    const hung = fakeAdapter(() => new Promise<void>(() => {}));
    const r = release(new Map([["hung", hung]]));
    const done = r.run();
    await flush();
    expect(hung.stop).toHaveBeenCalledTimes(1);
    expect(r.order).toEqual([]);
    r.clock.fireAll();
    await done;
    expect(r.order).toEqual(["cron", "ws", "pid"]);
  });

  it("C2 멈춘 채널이 있어도 createShutdown은 exit(0)으로 끝난다(전체 상한 미발화)", async () => {
    const hung = fakeAdapter(() => new Promise<void>(() => {}));
    const r = release(new Map([["hung", hung]]));
    const exits: number[] = [];
    const shutdown = createShutdown({
      logger: r.logger,
      deadlineMs: 5_000,
      exit: (c) => void exits.push(c),
      release: r.run,
      drain: noop,
      dispose: noop,
      startDeadline: () => {},
    });
    const done = shutdown(SIGTERM);
    await flush();
    r.clock.fireAll();
    await done;
    expect(exits).toEqual([0]);
  });

  it("C3 reject해도 뒤 정리가 한 번씩 실행되고 failed가 남는다", async () => {
    const r = release(new Map([["bad", fakeAdapter(() => Promise.reject(new Error("x")))]]));
    await r.run();
    expect(r.order).toEqual(["cron", "ws", "pid"]);
    expect((r.logger.snapshot() as Array<Record<string, unknown>>).filter((e) => e["event"] === "gateway.channel.stop.failed")).toHaveLength(1);
  });

  it("C5 채널이 없으면 채널 로그 없이 크론 → WS → pid 순서다", async () => {
    const r = release(new Map());
    await r.run();
    expect(r.order).toEqual(["cron", "ws", "pid"]);
    expect(r.logger.snapshot()).toEqual([]);
  });
});

/** 자원 대역 — `dispose` 호출 횟수를 센다. */
function fakeResource(name: string, dispose: () => Promise<void>) {
  return { name, dispose: vi.fn(dispose) } satisfies ShutdownResource;
}

const entriesOfEvent = (logger: InMemoryStructuredLogger, event: string) =>
  (logger.snapshot() as Array<Record<string, unknown>>).filter((e) => e["event"] === event);

describe("disposeResources", () => {
  it("T-D1 빈 목록은 즉시 끝나고 로그·타이머가 없다", async () => {
    const logger = new InMemoryStructuredLogger();
    const clock = fakeTimers();
    await disposeResources([], logger, { timeoutMs: 1_000, startTimer: clock.startTimer });
    expect(logger.snapshot()).toEqual([]);
    expect(clock.timers).toHaveLength(0);
  });

  it("T-D2 정상: 자원마다 dispose를 한 번 부르고 disposed를 이름과 함께 남긴다", async () => {
    const logger = new InMemoryStructuredLogger();
    const clock = fakeTimers();
    const a = fakeResource("mcp-server", async () => {});
    const b = fakeResource("shell-manager", async () => {});
    await disposeResources([a, b], logger, { timeoutMs: 1_000, startTimer: clock.startTimer });
    expect(a.dispose).toHaveBeenCalledTimes(1);
    expect(b.dispose).toHaveBeenCalledTimes(1);
    expect(entriesOfEvent(logger, "gateway.resource.disposed")).toEqual([
      expect.objectContaining({ name: "mcp-server" }),
      expect.objectContaining({ name: "shell-manager" }),
    ]);
    expect(entriesOfEvent(logger, "gateway.resource.dispose.timeout")).toHaveLength(0);
    expect(entriesOfEvent(logger, "gateway.resource.dispose.failed")).toHaveLength(0);
  });

  it("T-D3 한쪽이 reject해도 다른 쪽은 끝까지 정리되고 failed가 이름과 함께 남는다 — 함수는 reject하지 않는다", async () => {
    const logger = new InMemoryStructuredLogger();
    const clock = fakeTimers();
    const bad = fakeResource("mcp-server", () => Promise.reject(new Error("boom")));
    const good = fakeResource("shell-manager", async () => {});
    await expect(disposeResources([bad, good], logger, { timeoutMs: 1_000, startTimer: clock.startTimer })).resolves.toBeUndefined();
    expect(good.dispose).toHaveBeenCalledTimes(1);
    expect(entriesOfEvent(logger, "gateway.resource.disposed")).toEqual([expect.objectContaining({ name: "shell-manager" })]);
    expect(entriesOfEvent(logger, "gateway.resource.dispose.failed")).toEqual([
      expect.objectContaining({ name: "mcp-server", error: "boom" }),
    ]);
  });

  it("T-D4 dispose가 동기로 throw해도 T-D3과 같다", async () => {
    const logger = new InMemoryStructuredLogger();
    const clock = fakeTimers();
    const bad: ShutdownResource = {
      name: "mcp-server",
      dispose: () => {
        throw new Error("sync boom");
      },
    };
    const good = fakeResource("shell-manager", async () => {});
    await expect(disposeResources([bad, good], logger, { timeoutMs: 1_000, startTimer: clock.startTimer })).resolves.toBeUndefined();
    expect(good.dispose).toHaveBeenCalledTimes(1);
    expect(entriesOfEvent(logger, "gateway.resource.dispose.failed")).toEqual([
      expect.objectContaining({ name: "mcp-server", error: "sync boom" }),
    ]);
  });

  it("T-D5 상한이 발화하면 timeout을 이름·상한과 함께 남기고 끝난다 — 다른 쪽의 disposed는 유지된다", async () => {
    const logger = new InMemoryStructuredLogger();
    const clock = fakeTimers();
    const hung = fakeResource("mcp-server", () => new Promise<void>(() => {}));
    const good = fakeResource("shell-manager", async () => {});
    const done = disposeResources([hung, good], logger, { timeoutMs: 1_000, startTimer: clock.startTimer });
    await flush();
    clock.fireAll();
    await done;
    expect(entriesOfEvent(logger, "gateway.resource.dispose.timeout")).toEqual([
      expect.objectContaining({ name: "mcp-server", timeoutMs: 1_000 }),
    ]);
    expect(entriesOfEvent(logger, "gateway.resource.disposed")).toEqual([expect.objectContaining({ name: "shell-manager" })]);
  });

  it("T-D6 병렬: 하나가 끝나기 전에 둘 다 dispose가 불린다", async () => {
    const logger = new InMemoryStructuredLogger();
    const clock = fakeTimers();
    const a = fakeResource("mcp-server", () => new Promise<void>(() => {}));
    const b = fakeResource("shell-manager", () => new Promise<void>(() => {}));
    void disposeResources([a, b], logger, { timeoutMs: 1_000, startTimer: clock.startTimer });
    await flush();
    expect(a.dispose).toHaveBeenCalledTimes(1);
    expect(b.dispose).toHaveBeenCalledTimes(1);
  });

  it("T-D7 상한은 자원마다 따로다 — 빠른 쪽에는 timeout이 없다", async () => {
    const logger = new InMemoryStructuredLogger();
    const clock = fakeTimers();
    const slow = fakeResource("mcp-server", () => new Promise<void>(() => {}));
    const fast = fakeResource("shell-manager", async () => {});
    const done = disposeResources([slow, fast], logger, { timeoutMs: 1_000, startTimer: clock.startTimer });
    await flush();
    expect(clock.timers).toHaveLength(2);
    clock.fireAll();
    await done;
    expect(entriesOfEvent(logger, "gateway.resource.dispose.timeout").map((e) => e["name"])).toEqual(["mcp-server"]);
  });

  it("T-D8 정상 종료하면 타이머가 모두 해제되고, 뒤늦게 발화해도 timeout이 새로 생기지 않는다", async () => {
    const logger = new InMemoryStructuredLogger();
    const clock = fakeTimers();
    await disposeResources(
      [fakeResource("mcp-server", async () => {}), fakeResource("shell-manager", async () => {})],
      logger,
      { timeoutMs: 1_000, startTimer: clock.startTimer },
    );
    expect(clock.timers.every((t) => t.cancelled)).toBe(true);
    clock.timers.forEach((t) => t.fire());
    await flush();
    expect(entriesOfEvent(logger, "gateway.resource.dispose.timeout")).toHaveLength(0);
  });

  it("T-D9 넘긴 상한 값이 타이머에 그대로 전달된다", async () => {
    const logger = new InMemoryStructuredLogger();
    const clock = fakeTimers();
    await disposeResources([fakeResource("mcp-server", async () => {})], logger, { timeoutMs: 1_000, startTimer: clock.startTimer });
    expect(clock.timers.map((t) => t.ms)).toEqual([1_000]);
  });

  it("T-D10 타이머를 주입하지 않으면 실제 시간으로 상한이 동작한다", async () => {
    const logger = new InMemoryStructuredLogger();
    const hung = fakeResource("mcp-server", () => new Promise<void>(() => {}));
    await disposeResources([hung], logger, { timeoutMs: 20 });
    expect(entriesOfEvent(logger, "gateway.resource.dispose.timeout")).toEqual([
      expect.objectContaining({ name: "mcp-server", timeoutMs: 20 }),
    ]);
  });
});

describe("disposeResources — 자원별 상한 (T-1486)", () => {
  const withBound = (name: string, dispose: () => Promise<void>, timeoutMs: number) =>
    ({ ...fakeResource(name, dispose), timeoutMs }) satisfies ShutdownResource;

  it("T-L1 자원이 준 상한은 그 자원의 타이머에, 안 준 자원은 공통 상한 그대로", async () => {
    const clock = fakeTimers();
    await disposeResources(
      [withBound("browser", async () => {}, 1_400), fakeResource("mcp-server", async () => {})],
      new InMemoryStructuredLogger(),
      { timeoutMs: 1_000, startTimer: clock.startTimer },
    );
    expect(clock.timers.map((t) => t.ms)).toEqual([1_400, 1_000]);
  });

  it("T-L2 상한을 안 준 자원이 멈추면 timeout 로그의 timeoutMs 는 공통 상한", async () => {
    const logger = new InMemoryStructuredLogger();
    const clock = fakeTimers();
    const done = disposeResources([fakeResource("mcp-server", () => new Promise<void>(() => {}))], logger, {
      timeoutMs: 1_000,
      startTimer: clock.startTimer,
    });
    await flush();
    clock.fireAll();
    await done;
    expect(entriesOfEvent(logger, "gateway.resource.dispose.timeout")).toEqual([
      expect.objectContaining({ name: "mcp-server", timeoutMs: 1_000 }),
    ]);
  });

  it("T-L3 상한을 준 자원이 멈추면 timeout 로그의 timeoutMs 는 그 자원의 상한", async () => {
    const logger = new InMemoryStructuredLogger();
    const clock = fakeTimers();
    const done = disposeResources([withBound("browser", () => new Promise<void>(() => {}), 1_400)], logger, {
      timeoutMs: 1_000,
      startTimer: clock.startTimer,
    });
    await flush();
    clock.fireAll();
    await done;
    expect(entriesOfEvent(logger, "gateway.resource.dispose.timeout")).toEqual([
      expect.objectContaining({ name: "browser", timeoutMs: 1_400 }),
    ]);
  });

  it("T-L4 공통 상한만 발화하면 그 자원만 timeout — 상한이 긴 자원은 아직 기다린다", async () => {
    const logger = new InMemoryStructuredLogger();
    const clock = fakeTimers();
    const done = disposeResources(
      [withBound("browser", () => new Promise<void>(() => {}), 1_400), fakeResource("mcp-server", () => new Promise<void>(() => {}))],
      logger,
      { timeoutMs: 1_000, startTimer: clock.startTimer },
    );
    await flush();
    clock.timers.filter((t) => t.ms === 1_000).forEach((t) => t.fire());
    await flush();
    expect(entriesOfEvent(logger, "gateway.resource.dispose.timeout").map((e) => e["name"])).toEqual(["mcp-server"]);
    clock.timers.filter((t) => t.ms === 1_400).forEach((t) => t.fire());
    await done;
    expect(entriesOfEvent(logger, "gateway.resource.dispose.timeout").map((e) => e["name"])).toEqual(["mcp-server", "browser"]);
  });

  it("T-L5 상한을 준 자원이 정상으로 끝나면 disposed 만 남고 타이머는 해제된다", async () => {
    const logger = new InMemoryStructuredLogger();
    const clock = fakeTimers();
    await disposeResources([withBound("browser", async () => {}, 1_400)], logger, { timeoutMs: 1_000, startTimer: clock.startTimer });
    expect(clock.timers.every((t) => t.cancelled)).toBe(true);
    expect(entriesOfEvent(logger, "gateway.resource.disposed")).toEqual([expect.objectContaining({ name: "browser" })]);
    expect(entriesOfEvent(logger, "gateway.resource.dispose.timeout")).toHaveLength(0);
  });
});

describe("disposeResources — 상한을 넘기면 강제로 끝낸다 (T-1759)", () => {
  const hang = () => new Promise<void>(() => {});
  const forced = (name: string, dispose: () => Promise<void>, forceDispose: () => void) =>
    ({ ...fakeResource(name, dispose), timeoutMs: 1_400, forceDispose }) satisfies ShutdownResource;

  it("W6 상한 안에 끝난 자원은 forceDispose 를 부르지 않는다 — 타이머가 뒤늦게 발화해도", async () => {
    const logger = new InMemoryStructuredLogger();
    const clock = fakeTimers();
    const forceDispose = vi.fn();
    await disposeResources([forced("browser", async () => {}, forceDispose)], logger, {
      timeoutMs: 1_000,
      startTimer: clock.startTimer,
    });
    clock.fireAll();
    await flush();
    expect(forceDispose).not.toHaveBeenCalled();
    expect(entriesOfEvent(logger, "gateway.resource.dispose.forced")).toHaveLength(0);
    expect(entriesOfEvent(logger, "gateway.resource.disposed")).toHaveLength(1);
  });

  it("W6 상한이 발화하면 forceDispose 를 정확히 한 번 부르고 forced 만 warn 으로 남긴다", async () => {
    const logger = new InMemoryStructuredLogger();
    const clock = fakeTimers();
    const forceDispose = vi.fn();
    const done = disposeResources([forced("browser", hang, forceDispose)], logger, {
      timeoutMs: 1_000,
      startTimer: clock.startTimer,
    });
    await flush();
    expect(forceDispose).not.toHaveBeenCalled();
    clock.fireAll();
    await done;
    expect(forceDispose).toHaveBeenCalledTimes(1);
    expect(entriesOfEvent(logger, "gateway.resource.dispose.forced")).toEqual([
      expect.objectContaining({ level: "warn", name: "browser", timeoutMs: 1_400 }),
    ]);
    expect(entriesOfEvent(logger, "gateway.resource.dispose.timeout")).toHaveLength(0);
  });

  it("W7 forceDispose 없는 자원은 상한을 넘겨도 timeout 만 남긴다", async () => {
    const logger = new InMemoryStructuredLogger();
    const clock = fakeTimers();
    const done = disposeResources([fakeResource("mcp-server", hang)], logger, { timeoutMs: 1_000, startTimer: clock.startTimer });
    await flush();
    clock.fireAll();
    await done;
    expect(entriesOfEvent(logger, "gateway.resource.dispose.timeout")).toHaveLength(1);
    expect(entriesOfEvent(logger, "gateway.resource.dispose.forced")).toHaveLength(0);
  });

  it("W8 forceDispose 가 던져도 다른 자원과 종료는 계속되고 failed 한 줄이 남는다", async () => {
    const logger = new InMemoryStructuredLogger();
    const clock = fakeTimers();
    const other = vi.fn(async () => {});
    const broken = forced("browser", hang, () => {
      throw new Error("kill broke");
    });
    const done = disposeResources([broken, fakeResource("mcp-server", other)], logger, {
      timeoutMs: 1_000,
      startTimer: clock.startTimer,
    });
    await flush();
    clock.fireAll();
    await expect(done).resolves.toBeUndefined();
    expect(other).toHaveBeenCalledTimes(1);
    expect(entriesOfEvent(logger, "gateway.resource.dispose.failed")).toEqual([
      expect.objectContaining({ level: "warn", name: "browser", error: "kill broke" }),
    ]);
    expect(entriesOfEvent(logger, "gateway.resource.dispose.forced")).toHaveLength(0);
  });
});

describe("release 조합 — … → WS 닫기 → 자원 정리", () => {
  function release(resources: ShutdownResource[]) {
    const logger = new InMemoryStructuredLogger();
    const clock = fakeTimers();
    const order: string[] = [];
    const run = async () => {
      await stopChannelAdapters(new Map(), logger, { timeoutMs: 2_000, startTimer: clock.startTimer });
      order.push("cron", "ws", "pid");
      await disposeResources(resources, logger, { timeoutMs: 1_000, startTimer: clock.startTimer });
      order.push("resources");
    };
    return { logger, clock, order, run };
  }

  it("T-R1 자원 정리가 둘 다 실패해도 종료는 exit(0)으로 끝나고 forced는 없다", async () => {
    const r = release([
      fakeResource("mcp-server", () => Promise.reject(new Error("a"))),
      fakeResource("shell-manager", () => Promise.reject(new Error("b"))),
    ]);
    const exits: number[] = [];
    const shutdown = createShutdown({
      logger: r.logger,
      deadlineMs: 5_000,
      exit: (c) => void exits.push(c),
      release: r.run,
      drain: noop,
      dispose: noop,
      startDeadline: () => {},
    });
    await shutdown(SIGTERM);
    expect(exits).toEqual([0]);
    expect(entriesOfEvent(r.logger, "gateway.shutdown")).toHaveLength(1);
    expect(entriesOfEvent(r.logger, "gateway.shutdown.forced")).toHaveLength(0);
    expect(entriesOfEvent(r.logger, "gateway.resource.dispose.failed")).toHaveLength(2);
  });

  it("T-R2 순서: 채널 정지 → 스케줄러 → WS 닫기 → pid → drain → 자원 정리 → exit", async () => {
    const order: string[] = [];
    const resource = fakeResource("mcp-server", async () => void order.push("dispose:mcp-server"));
    const logger = new InMemoryStructuredLogger();
    const clock = fakeTimers();
    const channel = fakeAdapter(async () => void order.push("channel"));
    const shutdown = createShutdown({
      logger,
      deadlineMs: 5_000,
      exit: (c) => void order.push(`exit:${String(c)}`),
      release: async () => {
        await stopChannelAdapters(new Map([["telegram", channel]]), logger, { timeoutMs: 2_000, startTimer: clock.startTimer });
        order.push("cron", "ws", "pid");
      },
      drain: async () => void order.push("drain"),
      dispose: () => disposeResources([resource], logger, { timeoutMs: 1_000, startTimer: clock.startTimer }),
      startDeadline: () => {},
    });
    await shutdown(SIGTERM);
    expect(order).toEqual(["channel", "cron", "ws", "pid", "drain", "dispose:mcp-server", "exit:0"]);
  });

  it("T-R3 자원이 상한을 넘겨도 release가 돌아오고 exit(0)이며 forced는 없다(전체 상한 미발화)", async () => {
    const r = release([fakeResource("mcp-server", () => new Promise<void>(() => {}))]);
    const exits: number[] = [];
    const shutdown = createShutdown({
      logger: r.logger,
      deadlineMs: 5_000,
      exit: (c) => void exits.push(c),
      release: r.run,
      drain: noop,
      dispose: noop,
      startDeadline: () => {},
    });
    const done = shutdown(SIGTERM);
    await flush();
    r.clock.fireAll();
    await done;
    expect(exits).toEqual([0]);
    expect(entriesOfEvent(r.logger, "gateway.resource.dispose.timeout")).toHaveLength(1);
    expect(entriesOfEvent(r.logger, "gateway.shutdown.forced")).toHaveLength(0);
  });
});

/**
 * T-554 D4 · T5: 두 종료 단계가 마감 하나(`raceDeadline`)를 나눠 쓴 뒤에도 기본 타이머(주입 없음)로 같은 동작인가.
 * 로그 이름·필드는 이 run 전과 문자열로 같다.
 */
describe("종료 단계 마감 — 기본 타이머 (T-554 T5)", () => {
  const TIMEOUT = 1_000;
  /** Each step with its pre-T-554 event names and subject field, run over items that each own one task. */
  const STEPS = [
    {
      name: "stopChannelAdapters",
      field: "channel",
      events: { done: "gateway.channel.stopped", timeout: "gateway.channel.stop.timeout", failed: "gateway.channel.stop.failed" },
      run: (items: Array<[string, () => Promise<void>]>, logger: InMemoryStructuredLogger, timeoutMs: number = TIMEOUT) =>
        stopChannelAdapters(new Map(items.map(([n, task]) => [n, fakeAdapter(task)])), logger, { timeoutMs }),
    },
    {
      name: "disposeResources",
      field: "name",
      events: { done: "gateway.resource.disposed", timeout: "gateway.resource.dispose.timeout", failed: "gateway.resource.dispose.failed" },
      run: (items: Array<[string, () => Promise<void>]>, logger: InMemoryStructuredLogger, timeoutMs: number = TIMEOUT) =>
        disposeResources(items.map(([n, task]) => fakeResource(n, task)), logger, { timeoutMs }),
    },
    {
      name: "settleWrites",
      field: "name",
      events: { done: "gateway.writes.settled", timeout: "gateway.writes.settle.timeout", failed: "gateway.writes.settle.failed" },
      run: (items: Array<[string, () => Promise<void>]>, logger: InMemoryStructuredLogger, timeoutMs: number = TIMEOUT) =>
        settleWrites(items.map(([n, task]) => ({ name: n, settle: task })), logger, { timeoutMs }),
    },
  ] as const;

  /** A log entry without its time, so the rest can be compared whole. */
  const shapeOf = (entry: Record<string, unknown>) => {
    const { at: _at, ...rest } = entry;
    return rest;
  };

  for (const step of STEPS) {
    it(`${step.name} ① 마감 안에 끝나면 done 한 줄, timeout 없음, 타이머 해제`, async () => {
      vi.useFakeTimers();
      try {
        const logger = new InMemoryStructuredLogger();
        await step.run([["a", async () => {}]], logger);
        expect((logger.snapshot() as Array<Record<string, unknown>>).map(shapeOf)).toEqual([
          { level: "info", event: step.events.done, [step.field]: "a" },
        ]);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it(`${step.name} ② 마감을 넘기면 그 시각에 timeout 한 줄, 끝나면 타이머 해제`, async () => {
      vi.useFakeTimers();
      try {
        const logger = new InMemoryStructuredLogger();
        let settled = false;
        void step.run([["hung", () => new Promise<void>(() => {})]], logger).then(() => {
          settled = true;
        });
        await vi.advanceTimersByTimeAsync(TIMEOUT - 1);
        expect(settled).toBe(false);
        expect(vi.getTimerCount()).toBe(1);

        await vi.advanceTimersByTimeAsync(1);
        expect(settled).toBe(true);
        expect((logger.snapshot() as Array<Record<string, unknown>>).map(shapeOf)).toEqual([
          { level: "warn", event: step.events.timeout, [step.field]: "hung", timeoutMs: TIMEOUT },
        ]);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    // Real timers on purpose: a `setTimeout` spy laid over fake timers leaves the fake one installed in the
    // shared worker after both are restored, and later files' real timers never fire.
    it(`${step.name} ④ 기본 타이머는 프로세스를 붙잡지 않는다 (unref)`, async () => {
      const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
      try {
        const SHORT = 20;
        await step.run([["hung", () => new Promise<void>(() => {})]], new InMemoryStructuredLogger(), SHORT);
        const index = setTimeoutSpy.mock.calls.findIndex((call) => call[1] === SHORT);
        expect(index).toBeGreaterThanOrEqual(0);
        const handle = setTimeoutSpy.mock.results[index]?.value as { hasRef(): boolean };
        expect(handle.hasRef()).toBe(false);
      } finally {
        setTimeoutSpy.mockRestore();
      }
    });

    it(`${step.name} ③ reject 는 failed 에 오류가 담기고 다른 항목은 계속, 함수는 reject 하지 않는다`, async () => {
      vi.useFakeTimers();
      try {
        const logger = new InMemoryStructuredLogger();
        await expect(
          step.run(
            [
              ["bad", () => Promise.reject(new Error("boom"))],
              ["ok", async () => {}],
            ],
            logger,
          ),
        ).resolves.toBeUndefined();
        const shapes = (logger.snapshot() as Array<Record<string, unknown>>).map(shapeOf);
        expect(shapes).toHaveLength(2);
        expect(shapes).toContainEqual({ level: "warn", event: step.events.failed, [step.field]: "bad", error: "boom" });
        expect(shapes).toContainEqual({ level: "info", event: step.events.done, [step.field]: "ok" });
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });
  }
});

/** T-1230 — 종료가 세 단계(release → drain → dispose)로 돈다. */
describe("종료 세 단계 — release → drain → dispose (T-1230)", () => {
  function steps(overrides: Partial<Pick<ShutdownDeps, "release" | "drain" | "dispose">> = {}) {
    const logger = new InMemoryStructuredLogger();
    const order: string[] = [];
    const calls = { release: 0, drain: 0, dispose: 0 };
    let fireDeadline: () => void = () => {};
    const step = (name: keyof typeof calls) =>
      overrides[name] ??
      (async () => {
        calls[name] += 1;
        order.push(name);
      });
    const shutdown = createShutdown({
      logger,
      deadlineMs: 5_000,
      exit: (code) => void order.push(`exit:${String(code)}`),
      release: step("release"),
      drain: step("drain"),
      dispose: step("dispose"),
      startDeadline: (onDeadline) => {
        fireDeadline = onDeadline;
      },
    });
    return { shutdown, logger, order, calls, fireDeadline: () => fireDeadline() };
  }

  it("SD-1 세 단계를 순서대로 부르고 gateway.shutdown 은 dispose 뒤, exit 0", async () => {
    const t = steps();
    await t.shutdown(SIGTERM);
    expect(t.order).toEqual(["release", "drain", "dispose", "exit:0"]);
    expect(entriesOfEvent(t.logger, "gateway.shutdown")).toHaveLength(1);
  });

  it("SD-2 drain 이 reject 해도 dispose·exit(0) 은 한 번씩, 실패는 단계 이름과 함께 한 줄", async () => {
    const order: string[] = [];
    const t = steps({
      drain: () => Promise.reject(new Error("disk")),
      dispose: async () => void order.push("dispose"),
    });
    await t.shutdown(SIGTERM);
    expect(order).toEqual(["dispose"]);
    expect(t.order).toEqual(["release", "exit:0"]);
    expect(entriesOfEvent(t.logger, "gateway.shutdown.step.failed")).toEqual([
      expect.objectContaining({ step: "drain", error: "disk" }),
    ]);
    expect(entriesOfEvent(t.logger, "gateway.shutdown.forced")).toHaveLength(0);
  });

  it("SD-2 release 가 reject 해도 drain·dispose 가 불리고 exit 0", async () => {
    const t = steps({ release: () => Promise.reject(new Error("ws")) });
    await t.shutdown(SIGTERM);
    expect(t.order).toEqual(["drain", "dispose", "exit:0"]);
    expect(entriesOfEvent(t.logger, "gateway.shutdown.step.failed")).toEqual([expect.objectContaining({ step: "release" })]);
  });

  it("SD-3 drain 이 동기로 throw 해도 SD-2 와 같다", async () => {
    const t = steps({
      drain: () => {
        throw new Error("sync");
      },
    });
    await t.shutdown(SIGTERM);
    expect(t.order).toEqual(["release", "dispose", "exit:0"]);
    expect(entriesOfEvent(t.logger, "gateway.shutdown.step.failed")).toEqual([
      expect.objectContaining({ step: "drain", error: "sync" }),
    ]);
  });

  it("SD-4 drain 이 돌아오지 않으면 전체 상한에서 forced, exit 1 한 번", async () => {
    const t = steps({ drain: () => new Promise<void>(() => {}) });
    void t.shutdown(SIGTERM);
    await flush();
    expect(t.order).toEqual(["release"]);
    t.fireDeadline();
    expect(entriesOfEvent(t.logger, "gateway.shutdown.forced")).toHaveLength(1);
    expect(t.order).toEqual(["release", "exit:1"]);
  });

  it("SD-5 도는 중 두 번째 계기가 와도 단계마다 한 번씩", async () => {
    let finish: () => void = () => {};
    const t = steps({
      drain: () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    });
    const first = t.shutdown(SIGTERM);
    await t.shutdown({ reason: "idle", trigger: "run-ended" });
    finish();
    await first;
    expect(t.calls).toEqual({ release: 1, drain: 0, dispose: 1 });
    expect(t.order.filter((o) => o.startsWith("exit"))).toEqual(["exit:0"]);
  });

  it("SD-6 drain 을 빠뜨린 ShutdownDeps 는 타입 오류다", () => {
    // @ts-expect-error — drain is required: an assembly cannot forget the drain step.
    const deps: ShutdownDeps = { logger: new InMemoryStructuredLogger(), release: noop, dispose: noop, exit: () => {}, deadlineMs: 1 };
    expect(deps).toBeDefined();
  });
});

/** T-1230 — drain 의 쓰기 큐 비우기. 마감 하나(`raceDeadline`)를 채널·자원과 나눠 쓴다. */
describe("settleWrites (T-1230)", () => {
  const queue = (name: string, settle: () => Promise<void>) => ({ name, settle: vi.fn(settle) }) satisfies PendingWrites;

  it("SW-1 큐마다 한 번 부르고 settled 를 이름과 함께 남기며 타이머를 푼다", async () => {
    const logger = new InMemoryStructuredLogger();
    const clock = fakeTimers();
    const a = queue("transcript", async () => {});
    const b = queue("session-store", async () => {});
    await settleWrites([a, b], logger, { timeoutMs: 1_000, startTimer: clock.startTimer });
    expect(a.settle).toHaveBeenCalledTimes(1);
    expect(b.settle).toHaveBeenCalledTimes(1);
    expect(entriesOfEvent(logger, "gateway.writes.settled").map((e) => e["name"]).sort()).toEqual(["session-store", "transcript"]);
    expect(clock.timers.every((t) => t.cancelled)).toBe(true);
  });

  it("SW-2 빈 목록은 바로 끝나고 로그·타이머가 없다", async () => {
    const logger = new InMemoryStructuredLogger();
    const clock = fakeTimers();
    await settleWrites([], logger, { timeoutMs: 1_000, startTimer: clock.startTimer });
    expect(logger.snapshot()).toEqual([]);
    expect(clock.timers).toHaveLength(0);
  });

  it("SW-3 돌아오지 않는 큐는 상한 발화 뒤 timeout 한 줄, 다른 쪽 settled 는 유지", async () => {
    const logger = new InMemoryStructuredLogger();
    const clock = fakeTimers();
    const done = settleWrites(
      [queue("session-store", () => new Promise<void>(() => {})), queue("transcript", async () => {})],
      logger,
      { timeoutMs: 1_000, startTimer: clock.startTimer },
    );
    await flush();
    clock.fireAll();
    await done;
    expect(entriesOfEvent(logger, "gateway.writes.settle.timeout")).toEqual([
      expect.objectContaining({ name: "session-store", timeoutMs: 1_000 }),
    ]);
    expect(entriesOfEvent(logger, "gateway.writes.settled")).toEqual([expect.objectContaining({ name: "transcript" })]);
  });

  it("SW-4 넘긴 상한이 타이머에 그대로 간다", async () => {
    const clock = fakeTimers();
    await settleWrites([queue("transcript", async () => {})], new InMemoryStructuredLogger(), { timeoutMs: 777, startTimer: clock.startTimer });
    expect(clock.timers.map((t) => t.ms)).toEqual([777]);
  });

  it("SW-5 reject·동기 throw 는 failed 한 줄씩, 함수는 reject 하지 않는다", async () => {
    const logger = new InMemoryStructuredLogger();
    const clock = fakeTimers();
    await expect(
      settleWrites(
        [
          queue("bad", () => Promise.reject(new Error("x"))),
          queue("sync", () => {
            throw new Error("y");
          }),
          queue("ok", async () => {}),
        ],
        logger,
        { timeoutMs: 1_000, startTimer: clock.startTimer },
      ),
    ).resolves.toBeUndefined();
    expect(entriesOfEvent(logger, "gateway.writes.settle.failed").map((e) => e["name"]).sort()).toEqual(["bad", "sync"]);
    expect(entriesOfEvent(logger, "gateway.writes.settled")).toEqual([expect.objectContaining({ name: "ok" })]);
  });

  it("SW-6 병렬 — 앞 큐가 pending 이어도 뒤 큐가 이미 불렸다", async () => {
    const clock = fakeTimers();
    const first = queue("a", () => new Promise<void>(() => {}));
    const second = queue("b", async () => {});
    void settleWrites([first, second], new InMemoryStructuredLogger(), { timeoutMs: 1_000, startTimer: clock.startTimer });
    await flush();
    expect(second.settle).toHaveBeenCalledTimes(1);
  });

  it("SW-7 상한 안에 끝난 뒤 타이머가 늦게 발화해도 timeout 이 없다", async () => {
    const logger = new InMemoryStructuredLogger();
    const clock = fakeTimers();
    await settleWrites([queue("transcript", async () => {})], logger, { timeoutMs: 1_000, startTimer: clock.startTimer });
    clock.timers.forEach((t) => t.fire());
    await flush();
    expect(entriesOfEvent(logger, "gateway.writes.settle.timeout")).toHaveLength(0);
  });
});

// T-2430 H3~H8 — 도는 Gateway 가 30초마다 토큰을 다시 묻고 Telegram 을 붙이고 떼는 일. 시계와 어댑터는 가짜다.
import { describe, expect, it } from "vitest";
import type { ChannelAdapter } from "../../../../src/contracts/channels/adapter.js";
import {
  TOKEN_WATCH_INTERVAL_MS,
  createTelegramTokenWatch,
} from "../../../../src/entrypoints/gateway/assembly/telegram-token-watch.js";
import type { TelegramToken } from "../../../../src/platform/config/secret-sources.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";

const on = (token: string): TelegramToken => ({ kind: "on", token });

function setup(options: { running?: string; unreadableAtStart?: boolean; token: TelegramToken }) {
  const log: string[] = [];
  const channels = new Map<string, ChannelAdapter>();
  const logger = new InMemoryStructuredLogger();
  let token = options.token;
  let pending: (() => void) | undefined;
  let intervalMs = 0;
  let reads = 0;
  const failing = new Set<string>();
  let stopGate: Promise<void> = Promise.resolve();
  let attachGate: Promise<void> = Promise.resolve();
  const adapterFor = (name: string) =>
    ({
      stop: async () => {
        log.push(`stopping ${name}`);
        await stopGate;
        log.push(`stopped ${name}`);
      },
    }) as unknown as ChannelAdapter;
  const watch = createTelegramTokenWatch({
    readToken: async () => {
      reads += 1;
      return token;
    },
    recheck: async () => void log.push("recheck"),
    channels,
    logger,
    startTimer: (turn, ms) => {
      pending = turn;
      intervalMs = ms;
      return () => (pending = undefined);
    },
  });
  let running: { token: string; adapter: ChannelAdapter } | undefined;
  if (options.running !== undefined) {
    running = { token: options.running, adapter: adapterFor(options.running) };
    channels.set("telegram", running.adapter);
  }
  watch.start({
    running,
    unreadableAtStart: options.unreadableAtStart ?? false,
    attach: async (value) => {
      log.push(`attach ${value}`);
      await attachGate;
      if (failing.has(value)) throw new Error("cannot attach");
      const adapter = adapterFor(value);
      channels.set("telegram", adapter);
      return adapter;
    },
    onBack: () => void log.push("told owner"),
  });
  const settle = async () => {
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
  };
  return {
    log, channels, logger, watch, failing, settle,
    setToken: (next: TelegramToken) => (token = next),
    holdStop: (gate: Promise<void>) => (stopGate = gate),
    holdAttach: (gate: Promise<void>) => (attachGate = gate),
    fire: async () => {
      const turn = pending;
      pending = undefined;
      turn?.();
      await settle();
    },
    timerSet: () => pending !== undefined,
    interval: () => intervalMs,
    reads: () => reads,
    acts: () => log.filter((line) => line !== "recheck"),
  };
}

describe("Telegram 토큰 감시 (T-2430)", () => {
  it("H3 시작 때 못 읽던 토큰이 읽히면 한 번 붙고 소유자에게 한 번 알린다", async () => {
    const h = setup({ token: { kind: "unreadable" }, unreadableAtStart: true });
    expect([h.interval(), TOKEN_WATCH_INTERVAL_MS]).toEqual([30_000, 30_000]);
    await h.fire();
    expect(h.acts()).toEqual([]);
    h.setToken(on("t1"));
    await h.fire();
    await h.fire();
    expect(h.acts()).toEqual(["attach t1", "told owner"]);
    expect(h.channels.has("telegram")).toBe(true);
  });

  it("처음 넣은 토큰은 붙이되 '다시 연결' 알림은 없다", async () => {
    const h = setup({ token: { kind: "off" } });
    h.setToken(on("t1"));
    await h.fire();
    expect(h.acts()).toEqual(["attach t1"]);
  });

  it("H4 도는 중 못 읽으면 어댑터를 건드리지 않고, 다시 읽혀도 알리지 않는다", async () => {
    const h = setup({ running: "t1", token: { kind: "unreadable" } });
    await h.fire();
    h.setToken(on("t1"));
    await h.fire();
    expect(h.acts()).toEqual([]);
    expect(h.channels.has("telegram")).toBe(true);
  });

  it("H5 토큰이 바뀌면 옛 어댑터가 다 멈춘 뒤에 새 어댑터를 붙인다", async () => {
    const h = setup({ running: "t1", token: on("t2") });
    let release: () => void = () => undefined;
    h.holdStop(new Promise((resolve) => (release = resolve)));
    await h.fire();
    expect(h.acts()).toEqual(["stopping t1"]);
    expect(h.channels.has("telegram")).toBe(false);
    release();
    await h.settle();
    expect(h.acts()).toEqual(["stopping t1", "stopped t1", "attach t2"]);
  });

  it("H6 토큰이 없어지면 멈추고, 설정·환경의 토큰이 남아 있으면 그것으로 다시 붙는다", async () => {
    const h = setup({ running: "t1", token: { kind: "off" } });
    await h.fire();
    expect(h.acts()).toEqual(["stopping t1", "stopped t1"]);
    expect(h.channels.has("telegram")).toBe(false);
    h.setToken(on("env"));
    await h.fire();
    expect(h.acts().at(-1)).toBe("attach env");
  });

  it("H7 붙이기가 실패하면 기록하고 다음 차례에 다시 해 본다", async () => {
    const h = setup({ running: "t1", token: on("t2") });
    h.failing.add("t2");
    await h.fire();
    expect(h.logger.snapshot().map((line) => line.event)).toContain("telegram.token_watch_failed");
    expect(h.timerSet()).toBe(true);
    h.failing.clear();
    await h.fire();
    expect(h.acts().filter((line) => line === "attach t2")).toHaveLength(2);
    expect(h.channels.has("telegram")).toBe(true);
    expect(JSON.stringify(h.logger.snapshot())).not.toContain('"t2"');
  });

  it("H8 끝난 뒤에는 타이머도 읽기도 없고, 붙이던 중이면 붙은 것을 멈춘다", async () => {
    const idle = setup({ running: "t1", token: on("t1") });
    await idle.watch.dispose();
    expect([idle.timerSet(), idle.reads()]).toEqual([false, 0]);

    const busy = setup({ token: on("t1") });
    let release: () => void = () => undefined;
    busy.holdAttach(new Promise((resolve) => (release = resolve)));
    await busy.fire();
    const disposed = busy.watch.dispose();
    release();
    await disposed;
    expect(busy.acts()).toEqual(["attach t1", "stopping t1", "stopped t1"]);
    expect([busy.channels.has("telegram"), busy.timerSet()]).toEqual([false, false]);
  });
});

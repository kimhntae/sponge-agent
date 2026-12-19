/**
 * HeldInboxRepush — 결과 전송이 실패해 보관함에 들어가면 간격을 늘려 가며 보관함을 다시 밀어 보낸다 (T-1660).
 *
 * 간격 30s·2m·8m·30m 네 번, 다 나가면 멈추고, 상한 뒤에는 로그 한 줄을 남기고 다음 메시지를 기다린다.
 * 타이머는 한 번에 하나, `settle`·`stop` 뒤 낡은 타이머는 아무것도 하지 않는다.
 */
import { describe, expect, it, vi } from "vitest";
import { HELD_REPUSH_DELAYS_MS, HeldInboxRepush } from "../../../../src/adapters/channels/telegram/held-inbox-repush.js";
import type { PollingTimers } from "../../../../src/adapters/channels/telegram/polling-supervisor.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";

function manualTimers() {
  const pending: Array<{ fn: () => void; ms: number }> = [];
  const unref = vi.fn();
  const timers: PollingTimers = {
    set: (fn, ms) => {
      pending.push({ fn, ms });
      return { unref };
    },
  };
  return { timers, pending, unref };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

/** 맨 앞 타이머를 깨우고 그 push 가 끝나기를 기다린다. */
async function fireNext(t: ReturnType<typeof manualTimers>): Promise<number> {
  const next = t.pending.shift()!;
  next.fn();
  await flush();
  return next.ms;
}

function setup(push: () => Promise<boolean>) {
  const t = manualTimers();
  const logger = new InMemoryStructuredLogger();
  const pushSpy = vi.fn(push);
  const repush = new HeldInboxRepush({ push: pushSpy, timers: t.timers, logger });
  return { t, logger, push: pushSpy, repush };
}

const events = (logger: InMemoryStructuredLogger, name: string) => logger.snapshot().filter((e) => e.event === name);

describe("HeldInboxRepush (T-1660)", () => {
  it("간격 상수는 30s·2m·8m·30m", () => {
    expect(HELD_REPUSH_DELAYS_MS).toEqual([30_000, 120_000, 480_000, 1_800_000]);
  });

  it("R-01 kick 한 번이면 30s 타이머 하나(unref)와 scheduled 로그, push 는 아직 없다", () => {
    const { t, logger, push, repush } = setup(async () => false);
    repush.kick();
    expect(t.pending.map((p) => p.ms)).toEqual([30_000]);
    expect(t.unref).toHaveBeenCalledTimes(1);
    expect(events(logger, "telegram.missed.repush_scheduled")).toHaveLength(1);
    expect(push).not.toHaveBeenCalled();
  });

  it("R-02 R-03 계속 실패하면 30s→2m→8m→30m 네 번 push 하고 gave_up 한 줄 뒤 멈춘다", async () => {
    const { t, logger, push, repush } = setup(async () => false);
    repush.kick();
    const waits: number[] = [];
    while (t.pending.length > 0) waits.push(await fireNext(t));
    expect(waits).toEqual([30_000, 120_000, 480_000, 1_800_000]);
    expect(push).toHaveBeenCalledTimes(4);
    const gaveUp = events(logger, "telegram.missed.repush_gave_up");
    expect(gaveUp).toHaveLength(1);
    expect(gaveUp[0]!.level).toBe("warn");
    await flush();
    expect(t.pending).toHaveLength(0);
    expect(push).toHaveBeenCalledTimes(4);
  });

  it("R-04 첫 push 가 다 내보내면 멈추고 gave_up 은 없다", async () => {
    const { t, logger, push, repush } = setup(async () => true);
    repush.kick();
    await fireNext(t);
    expect(push).toHaveBeenCalledTimes(1);
    expect(t.pending).toHaveLength(0);
    expect(events(logger, "telegram.missed.repush_gave_up")).toHaveLength(0);
  });

  it("R-05 기다리는 중 kick 은 횟수를 처음으로 — 낡은 타이머는 무시되고 살아 있는 push 는 하나", async () => {
    const { t, push, repush } = setup(async () => false);
    repush.kick();
    await fireNext(t); // 1st push failed → 2m wait
    expect(t.pending.map((p) => p.ms)).toEqual([120_000]);
    repush.kick(); // new failure → back to 30s
    expect(t.pending.map((p) => p.ms)).toEqual([120_000, 30_000]);
    await fireNext(t); // stale 2m timer: nothing
    expect(push).toHaveBeenCalledTimes(1);
    await fireNext(t); // live 30s timer
    expect(push).toHaveBeenCalledTimes(2);
    expect(t.pending.map((p) => p.ms)).toEqual([120_000]);
  });

  it("R-06 push 하는 도중 kick 이 오면 그 push 가 다 내보냈어도 30s 부터 다시 건다", async () => {
    let release!: (v: boolean) => void;
    const { t, push, repush } = setup(() => new Promise<boolean>((r) => (release = r)));
    repush.kick();
    t.pending.shift()!.fn();
    expect(push).toHaveBeenCalledTimes(1);
    repush.kick();
    expect(t.pending).toHaveLength(0);
    release(true);
    await flush();
    expect(t.pending.map((p) => p.ms)).toEqual([30_000]);
  });

  it("R-07 기다리는 중 stop 이면 타이머가 깨어나도 push 는 없고, 그 뒤 kick 도 무시된다", async () => {
    const { t, push, repush } = setup(async () => false);
    repush.kick();
    repush.stop();
    await fireNext(t);
    expect(push).not.toHaveBeenCalled();
    repush.kick();
    expect(t.pending).toHaveLength(0);
  });

  it("R-08 push 도중 stop 이면 실패로 끝나도 다음 타이머가 없다", async () => {
    let release!: (v: boolean) => void;
    const { t, repush } = setup(() => new Promise<boolean>((r) => (release = r)));
    repush.kick();
    t.pending.shift()!.fn();
    repush.stop();
    release(false);
    await flush();
    expect(t.pending).toHaveLength(0);
  });

  it("R-09 push 가 던지면 실패와 같이 다음 간격으로 간다 — 밖으로 새지 않는다", async () => {
    const { t, logger, push, repush } = setup(async () => {
      throw new Error("boom");
    });
    repush.kick();
    await fireNext(t);
    expect(push).toHaveBeenCalledTimes(1);
    expect(t.pending.map((p) => p.ms)).toEqual([120_000]);
    expect(events(logger, "telegram.missed.repush_failed")).toHaveLength(1);
  });

  it("R-10 settle 뒤 낡은 타이머는 push 하지 않고, 다음 kick 은 처음부터", async () => {
    const { t, push, repush } = setup(async () => false);
    repush.kick();
    repush.settle();
    await fireNext(t);
    expect(push).not.toHaveBeenCalled();
    repush.kick();
    expect(t.pending.map((p) => p.ms)).toEqual([30_000]);
  });
});

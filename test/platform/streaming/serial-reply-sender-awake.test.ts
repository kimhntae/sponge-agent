import { afterEach, describe, expect, it, vi } from "vitest";
import type { AwakeTimer } from "../../../src/platform/clock/wake-signal.js";
import { SerialReplySender } from "../../../src/platform/streaming/serial-reply-sender.js";

/** Fires only when the test says the awake time has passed. */
class FakeAwakeTimer implements AwakeTimer {
  readonly calls: { ms: number; fire: () => void; cancel: ReturnType<typeof vi.fn> }[] = [];
  awakeTimeout(ms: number, fire: () => void): () => void {
    const cancel = vi.fn();
    this.calls.push({ ms, fire, cancel });
    return cancel;
  }
}

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

afterEach(() => {
  vi.useRealTimers();
});

describe("SerialReplySender — 깨어 있던 시간 (T-1564)", () => {
  it("AW-S1 전송 시간 초과는 주입한 타이머가 정한다 — 남은 블록을 버리고 onAbort 1회", async () => {
    const timer = new FakeAwakeTimer();
    const onAbort = vi.fn();
    const sender = new SerialReplySender({ timer, sendTimeoutMs: 15_000, deliver: () => new Promise<void>(() => {}), onAbort });
    sender.send("a");
    sender.send("b");
    sender.send("c");
    await flush();
    expect(timer.calls).toHaveLength(1);
    expect(timer.calls[0]!.ms).toBe(15_000);
    timer.calls[0]!.fire();
    await sender.idle();
    expect(onAbort).toHaveBeenCalledTimes(1);
    expect(onAbort.mock.calls[0]![0]).toMatchObject({ droppedCount: 2 });
    expect(String(onAbort.mock.calls[0]![0].reason)).toMatch(/timed out/);
    expect(sender.undelivered()).toEqual(["a", "b", "c"]);
  });

  it("AW-S2 벽시계가 제한을 넘겨도 시간 초과가 아니다", async () => {
    vi.useFakeTimers();
    const timer = new FakeAwakeTimer();
    const onAbort = vi.fn();
    const sent: string[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sender = new SerialReplySender({
      timer,
      sendTimeoutMs: 15_000,
      deliver: async (t) => {
        if (t === "a") await gate;
        sent.push(t);
      },
      onAbort,
    });
    sender.send("a");
    sender.send("b");
    sender.send("c");
    await vi.advanceTimersByTimeAsync(60_000);
    release();
    await sender.idle();
    expect(onAbort).not.toHaveBeenCalled();
    expect(sent).toEqual(["a", "b", "c"]);
  });

  it("AW-S3 전송이 끝나면 타이머를 끄고, 늦게 불려도 결과가 바뀌지 않는다", async () => {
    const timer = new FakeAwakeTimer();
    const onAbort = vi.fn();
    const sent: string[] = [];
    const sender = new SerialReplySender({ timer, deliver: async (t) => { sent.push(t); }, onAbort });
    const done = [sender.send("a"), sender.send("b"), sender.send("c")];
    await Promise.all(done);
    expect(timer.calls).toHaveLength(3);
    for (const call of timer.calls) expect(call.cancel).toHaveBeenCalledTimes(1);
    for (const call of timer.calls) call.fire();
    await flush();
    expect(onAbort).not.toHaveBeenCalled();
    expect(sent).toEqual(["a", "b", "c"]);
    expect(sender.undelivered()).toEqual([]);
  });

  it("AW-S5 타이머를 주지 않으면 지금처럼 벽시계로 시간 초과된다", async () => {
    vi.useFakeTimers();
    const onAbort = vi.fn();
    const sender = new SerialReplySender({ sendTimeoutMs: 100, deliver: () => new Promise<void>(() => {}), onAbort });
    sender.send("slow");
    sender.send("x");
    await vi.advanceTimersByTimeAsync(200);
    await sender.idle();
    expect(onAbort).toHaveBeenCalledTimes(1);
    expect(String(onAbort.mock.calls[0]![0].reason)).toMatch(/timed out/);
  });
});

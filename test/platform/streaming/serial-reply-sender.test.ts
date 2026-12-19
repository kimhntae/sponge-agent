import { describe, expect, it, vi } from "vitest";
import { SerialReplySender } from "../../../src/platform/streaming/serial-reply-sender.js";

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

describe("SerialReplySender — 직렬 전송", () => {
  it("보낸 순서대로 전달한다", async () => {
    const sent: string[] = [];
    const sender = new SerialReplySender({ deliver: async (t) => { sent.push(t); } });
    sender.send("a");
    sender.send("b");
    sender.send("c");
    await tick();
    expect(sent).toEqual(["a", "b", "c"]);
  });

  it("동시에 두 개를 전달하지 않는다", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const sender = new SerialReplySender({
      deliver: async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight -= 1;
      },
    });
    for (let i = 0; i < 4; i++) sender.send(`m${i}`);
    await tick(100);
    expect(maxInFlight).toBe(1);
  });
});

describe("SerialReplySender — 중지", () => {
  it("stop 뒤에 보낸 것은 버리고, 이미 줄 선 것은 전달한다", async () => {
    const sent: string[] = [];
    const sender = new SerialReplySender({ deliver: async (t) => { await tick(5); sent.push(t); } });
    sender.send("before");
    sender.stop();
    sender.send("after");
    await tick(50);
    expect(sent).toEqual(["before"]);
  });
});

describe("SerialReplySender — 실패·시간 초과", () => {
  it("한 번이 시간 초과되면 남은 것을 버리고 onAbort 로 알린다", async () => {
    vi.useFakeTimers();
    const sent: string[] = [];
    const onAbort = vi.fn();
    const sender = new SerialReplySender({
      sendTimeoutMs: 100,
      deliver: (t) => (t === "slow" ? new Promise<void>(() => {}) : Promise.resolve().then(() => { sent.push(t); })),
      onAbort,
    });
    sender.send("slow");
    sender.send("x");
    sender.send("y");
    await vi.advanceTimersByTimeAsync(200);
    vi.useRealTimers();
    expect(sent).toEqual([]);
    expect(onAbort).toHaveBeenCalledTimes(1);
    expect(onAbort.mock.calls[0]![0].reason).toMatch(/timed out/);
    expect(onAbort.mock.calls[0]![0].droppedCount).toBe(2);
  });

  it("전달 오류도 사유·버린 수와 함께 onAbort 로 알리고, 이후 send 는 무시한다 (ISSUE-R3)", async () => {
    const onAbort = vi.fn();
    const deliver = vi.fn(async (t: string) => { if (t === "bad") throw new Error("boom"); });
    const sender = new SerialReplySender({ deliver, onAbort });
    sender.send("bad");
    sender.send("later");
    await tick();
    sender.send("afterAbort");
    await tick();
    expect(onAbort).toHaveBeenCalledWith({ reason: "boom", droppedCount: 1 });
    expect(deliver).toHaveBeenCalledTimes(1);
  });
});

describe("SerialReplySender — 블록 완료 promise·블록 타입 (T-1358)", () => {
  it("T-1358 send 가 돌려준 promise 는 그 블록이 전달된 뒤 풀린다", async () => {
    const sent: string[] = [];
    const sender = new SerialReplySender({ deliver: async (t) => { await tick(5); sent.push(t); } });
    sender.send("a");
    await sender.send("b");
    expect(sent).toEqual(["a", "b"]);
  });

  it("T-1358 stop 뒤 send 의 promise 는 바로 풀리고 거부하지 않는다", async () => {
    const deliver = vi.fn(async () => undefined);
    const sender = new SerialReplySender({ deliver });
    sender.stop();
    await expect(sender.send("ignored")).resolves.toBeUndefined();
    expect(deliver).not.toHaveBeenCalled();
  });

  it("T-1358 전달이 던져도, 그 뒤 건너뛴 블록도 promise 는 풀리고 거부하지 않는다", async () => {
    const sender = new SerialReplySender({
      deliver: async (t) => { if (t === "bad") throw new Error("boom"); },
      onAbort: () => undefined,
    });
    const bad = sender.send("bad");
    const skipped = sender.send("skipped");
    await expect(bad).resolves.toBeUndefined();
    await expect(skipped).resolves.toBeUndefined();
  });

  it("T-1358 시간 초과로 버려진 블록의 promise 도 풀린다", async () => {
    vi.useFakeTimers();
    const sender = new SerialReplySender({
      sendTimeoutMs: 100,
      deliver: () => new Promise<void>(() => {}),
      onAbort: () => undefined,
    });
    let settled = 0;
    void sender.send("slow").then(() => { settled += 1; });
    void sender.send("dropped").then(() => { settled += 1; });
    await vi.advanceTimersByTimeAsync(200);
    vi.useRealTimers();
    expect(settled).toBe(2);
  });

  it("T-1358 블록 타입을 정하면 deliver 가 그 블록을 그대로 받는다", async () => {
    const got: { text: string; tag: number }[] = [];
    const sender = new SerialReplySender<{ text: string; tag: number }>({ deliver: async (b) => { got.push(b); } });
    await sender.send({ text: "x", tag: 1 });
    expect(got).toEqual([{ text: "x", tag: 1 }]);
  });
});

describe("SerialReplySender — 못 보낸 블록 (T-1518)", () => {
  it("T-1518 S1 모두 전달되면 undelivered 는 비어 있다", async () => {
    const sender = new SerialReplySender({ deliver: async () => undefined });
    sender.send("a");
    sender.send("b");
    await sender.send("c");
    expect(sender.undelivered()).toEqual([]);
  });

  it("T-1518 S2 실패한 블록과 그 뒤 버려진 블록이 순서대로 남고, onAbort 인자는 그대로다", async () => {
    const onAbort = vi.fn();
    const deliver = vi.fn(async (t: string) => { if (t === "b2") throw new Error("boom"); });
    const sender = new SerialReplySender({ deliver, onAbort });
    sender.send("b1");
    sender.send("b2");
    sender.send("b3");
    sender.send("b4");
    await sender.idle();
    expect(sender.undelivered()).toEqual(["b2", "b3", "b4"]);
    expect(onAbort).toHaveBeenCalledWith({ reason: "boom", droppedCount: 2 });
    expect(deliver.mock.calls.map(([t]) => t)).toEqual(["b1", "b2"]);
  });

  it("T-1518 S3 시간 초과된 블록과 기다리던 블록이 순서대로 남는다", async () => {
    vi.useFakeTimers();
    const sender = new SerialReplySender({
      sendTimeoutMs: 100,
      deliver: (t) => (t === "slow" ? new Promise<void>(() => {}) : Promise.resolve()),
      onAbort: () => undefined,
    });
    sender.send("ok");
    sender.send("slow");
    sender.send("x");
    await vi.advanceTimersByTimeAsync(200);
    vi.useRealTimers();
    expect(sender.undelivered()).toEqual(["slow", "x"]);
  });

  it("T-1518 S4 중단 뒤 보낸 블록은 전달하지 않고 끝에 순서대로 붙으며 promise 는 풀린다", async () => {
    const deliver = vi.fn(async (t: string) => { if (t === "bad") throw new Error("boom"); });
    const sender = new SerialReplySender({ deliver, onAbort: () => undefined });
    await sender.send("bad");
    await expect(sender.send("b5")).resolves.toBeUndefined();
    await expect(sender.send("b6")).resolves.toBeUndefined();
    expect(sender.undelivered()).toEqual(["bad", "b5", "b6"]);
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it("T-1518 S5 중단 없이 stop 한 뒤 보낸 블록은 남기지 않는다", async () => {
    const sender = new SerialReplySender({ deliver: async () => undefined });
    sender.stop();
    await sender.send("after-stop");
    expect(sender.undelivered()).toEqual([]);
  });

  it("T-1518 S6 idle 은 진행 중 전달이 끝난 뒤에 풀리고, 그때 실패한 블록이 목록에 있다", async () => {
    let fail: (e: Error) => void = () => undefined;
    const sender = new SerialReplySender({
      deliver: () => new Promise<void>((_, reject) => { fail = reject; }),
      onAbort: () => undefined,
    });
    sender.send("inflight");
    let idle = false;
    const waiting = sender.idle().then(() => { idle = true; });
    await tick(5);
    expect(idle).toBe(false);
    fail(new Error("late"));
    await waiting;
    expect(sender.undelivered()).toEqual(["inflight"]);
  });

  it("T-1518 S7 진행 중 전달이 없으면 idle 은 바로 풀린다", async () => {
    vi.useFakeTimers();
    const sender = new SerialReplySender({
      deliver: async (t: string) => { if (t === "bad") throw new Error("x"); },
      onAbort: () => undefined,
    });
    await expect(sender.idle()).resolves.toBeUndefined();
    await sender.send("bad");
    await expect(sender.idle()).resolves.toBeUndefined();
    vi.useRealTimers();
  });
});

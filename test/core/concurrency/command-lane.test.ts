import { describe, expect, it } from "vitest";
import { CommandLaneRegistry, summarizeLanes } from "../../../src/core/concurrency/command-lane.js";
import { flush } from "../../helpers/async.js";

describe("command lane 레지스트리", () => {
  it("빈 lane 이름 → main으로 정규화 — 공백 키와 main 은 한 레인에서 차례로 돈다", async () => {
    const registry = new CommandLaneRegistry();
    let release!: () => void;
    const first = registry.enqueue("   ", () => new Promise<void>((res) => { release = res; }));
    const second = registry.enqueue("main", async () => undefined);
    const third = registry.enqueue("", async () => undefined);
    await flush();

    expect(registry.snapshot()).toEqual([{ key: "main", running: true, queued: 2 }]);
    release();
    await Promise.all([first, second, third]);
  });

  it("H8-1 (T-577) 일이 끝난 레인은 레지스트리에서 사라진다", async () => {
    const registry = new CommandLaneRegistry();
    await registry.enqueue("project:main:a", async () => "a");
    await registry.enqueue("project:main:b", async () => {
      throw new Error("boom");
    }).catch(() => undefined);
    await flush();

    expect(registry.snapshot()).toEqual([]);
  });

  it("H8-2 (T-577) 레인이 지워지는 순간에 들어온 작업도 같은 세션과 겹쳐 돌지 않는다 — 동시 실행 최댓값 1", async () => {
    const registry = new CommandLaneRegistry();
    const key = "project:main:busy";
    let inFlight = 0;
    let maxInFlight = 0;
    const order: string[] = [];
    const task = (name: string) => async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      order.push(`start:${name}`);
      await flush();
      order.push(`end:${name}`);
      inFlight -= 1;
    };

    // Each settled task enqueues the next one right as its lane goes idle (and is removed), plus a burst
    // from outside in the same tick — the moments a removed-then-recreated lane could double up.
    const chained: Promise<void>[] = [];
    const enqueueChain = (n: number): Promise<void> =>
      registry.enqueue(key, task(`c${n}`)).then(() => {
        if (n < 5) chained.push(enqueueChain(n + 1));
      });
    chained.push(enqueueChain(0));
    const burst = [1, 2, 3].map((n) => registry.enqueue(key, task(`b${n}`)));
    await Promise.all(burst);
    for (let i = 0; i < 20 && chained.length < 6; i += 1) await flush();
    await Promise.all(chained);
    await flush();

    expect(maxInFlight).toBe(1);
    expect(order.filter((e) => e.startsWith("start:"))).toHaveLength(9);
    for (let i = 0; i < order.length; i += 2) {
      expect(order[i]!.slice("start:".length)).toBe(order[i + 1]!.slice("end:".length));
    }
    expect(registry.snapshot()).toEqual([]);
  });

  it("거부된 task가 다음 큐 task를 막지 않음", async () => {
    const registry = new CommandLaneRegistry();
    const started: string[] = [];
    let releaseFirst: (err: Error) => void;

    const first = registry.enqueue("project:main:errors", async () => {
      started.push("first");
      return await new Promise<string>((_, reject) => {
        releaseFirst = reject;
      });
    });
    const second = registry.enqueue("project:main:errors", async () => {
      started.push("second");
      return "recovered";
    });

    await flush();
    releaseFirst!(new Error("boom"));

    await expect(first).rejects.toThrow("boom");
    await expect(second).resolves.toBe("recovered");
    expect(started).toEqual(["first", "second"]);
  });

  it("snapshot이 내부 노출 없이 실행 중·대기 중 lane 상태 보고", async () => {
    const registry = new CommandLaneRegistry();
    let releaseFirst: (value: string) => void;

    void registry.enqueue("project:main:snapshot", async () => {
      return await new Promise<string>((resolve) => {
        releaseFirst = resolve;
      });
    });
    void registry.enqueue("project:main:snapshot", async () => "second");

    await flush();

    const snapshot = registry.snapshot();
    snapshot[0]!.queued = 999;

    expect(registry.snapshot()).toEqual([
      {
        key: "project:main:snapshot",
        running: true,
        queued: 1,
      },
    ]);

    releaseFirst!("done");
    await flush();
  });
});

describe("summarizeLanes — health 의 레인 칸", () => {
  it("H-20 빈 배열은 모두 0", () => {
    expect(summarizeLanes([])).toEqual({ running: 0, queued: 0, maxQueued: 0 });
  });

  it("H-21 유휴 레인만 있으면 모두 0 — 유휴 레인은 running 에 세지 않는다", () => {
    expect(summarizeLanes([
      { key: "a", running: false, queued: 0 },
      { key: "b", running: false, queued: 0 },
    ])).toEqual({ running: 0, queued: 0, maxQueued: 0 });
  });

  it("H-22 한 세션에 몰린 대기 — 실행 중 작업은 queued 에 들지 않는다", () => {
    expect(summarizeLanes([
      { key: "a", running: true, queued: 10 },
      { key: "b", running: false, queued: 0 },
    ])).toEqual({ running: 1, queued: 10, maxQueued: 10 });
  });

  it("H-23 고르게 퍼진 대기는 maxQueued 로 H-22 와 갈린다", () => {
    const lanes = Array.from({ length: 10 }, (_, i) => ({ key: `k${i}`, running: true, queued: 1 }));
    expect(summarizeLanes(lanes)).toEqual({ running: 10, queued: 10, maxQueued: 1 });
  });

  it("H-24 실제 레지스트리 — 실행 중 1·같은 레인 대기 2, 끝나면 모두 0", async () => {
    const registry = new CommandLaneRegistry();
    await registry.enqueue("project:main:done", async () => "finished");
    let release!: () => void;
    const first = registry.enqueue("project:main:busy", () => new Promise<void>((res) => { release = res; }));
    const second = registry.enqueue("project:main:busy", async () => undefined);
    const third = registry.enqueue("project:main:busy", async () => undefined);
    await flush();

    expect(summarizeLanes(registry.snapshot())).toEqual({ running: 1, queued: 2, maxQueued: 2 });

    release();
    await Promise.all([first, second, third]);
    await flush();
    expect(summarizeLanes(registry.snapshot())).toEqual({ running: 0, queued: 0, maxQueued: 0 });
  });
});

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { DraftStream } from "../../../src/platform/streaming/draft-stream.js";

/**
 * DraftStream 단위 테스트.
 *
 * 핵심은 `committedLength` 불변식이다 — 종료가 어떻게 나든
 * `committedLength + body.slice(committedLength).length === body.length`가
 * 성립해야 중복도 유실도 없다.
 */

function makeStream(overrides: {
  onRender?: (text: string) => Promise<void>;
  throttleMs?: number;
  maxLength?: number;
  onGiveUp?: (info: { reason: string; committedLength: number }) => void;
  nowMs?: () => number;
} = {}) {
  const rendered: string[] = [];
  const onRender =
    overrides.onRender ?? ((text: string) => { rendered.push(text); return Promise.resolve(); });
  const stream = new DraftStream({
    onRender,
    throttleMs: overrides.throttleMs ?? 1000,
    maxLength: overrides.maxLength ?? 4096,
    ...(overrides.onGiveUp ? { onGiveUp: overrides.onGiveUp } : {}),
    ...(overrides.nowMs ? { nowMs: overrides.nowMs } : {}),
  });
  return { stream, rendered };
}

/** 렌더 마이크로태스크가 정착할 때까지 흘린다 (타이머는 fake라 실시간 대기 없음). */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------
// 3.1 불변식
// ---------------------------------------------------------------------------

describe("DraftStream — 불변식", () => {
  it("U-01: committedLength는 항상 0 이상 body.length 이하", async () => {
    const { stream } = makeStream();
    expect(stream.committedLength).toBe(0);

    stream.pushDelta("hello");
    await settle();
    expect(stream.committedLength).toBeGreaterThanOrEqual(0);
    expect(stream.committedLength).toBeLessThanOrEqual(stream.body.length);

    stream.pushDelta(" world");
    await settle();
    expect(stream.committedLength).toBeLessThanOrEqual(stream.body.length);
  });

  it("U-02: onRender가 pending인 동안에는 committedLength가 늘지 않는다", async () => {
    let release: (() => void) | null = null;
    const { stream } = makeStream({
      onRender: () => new Promise<void>((resolve) => { release = resolve; }),
    });

    stream.pushDelta("abc");
    await settle();
    expect(stream.committedLength).toBe(0); // 아직 resolve 안 됨

    release!();
    await settle();
    expect(stream.committedLength).toBe(3);
  });

  it("U-03: committedLength는 단조 증가한다", async () => {
    const { stream } = makeStream({ throttleMs: 0 });
    const seen: number[] = [];

    for (const part of ["a", "bb", "ccc"]) {
      stream.pushDelta(part);
      await settle();
      vi.advanceTimersByTime(10);
      await settle();
      seen.push(stream.committedLength);
    }

    for (let i = 1; i < seen.length; i += 1) {
      expect(seen[i]!).toBeGreaterThanOrEqual(seen[i - 1]!);
    }
  });

  it("U-04: finalize 이후 pushDelta는 상태를 바꾸지 않는다", async () => {
    const { stream, rendered } = makeStream();
    stream.pushDelta("abc");
    await settle();
    await stream.finalize();

    const bodyBefore = stream.body;
    const committedBefore = stream.committedLength;
    const renderCountBefore = stream.renderCount;
    const rendersBefore = rendered.length;

    stream.pushDelta("XYZ");
    await settle();
    vi.advanceTimersByTime(5000);
    await settle();

    expect(stream.body).toBe(bodyBefore);
    expect(stream.committedLength).toBe(committedBefore);
    expect(stream.renderCount).toBe(renderCountBefore);
    expect(rendered.length).toBe(rendersBefore);
  });

  it("U-05: 렌더 in-flight 중 도착한 델타는 병합돼 렌더가 중첩되지 않는다", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    let release: (() => void) | null = null;

    const { stream } = makeStream({
      throttleMs: 0,
      onRender: () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        return new Promise<void>((resolve) => {
          release = () => { inFlight -= 1; resolve(); };
        });
      },
    });

    stream.pushDelta("1");
    await settle();
    // 첫 렌더가 아직 진행 중인 상태에서 델타가 계속 도착한다
    for (const d of ["2", "3", "4", "5"]) stream.pushDelta(d);
    await settle();

    expect(maxInFlight).toBe(1);

    release!();
    await settle();
    vi.advanceTimersByTime(10);
    await settle();

    expect(maxInFlight).toBe(1);
  });

});

// ---------------------------------------------------------------------------
// 3.2 throttle
// ---------------------------------------------------------------------------

describe("DraftStream — throttle", () => {
  it("U-07: 첫 델타는 타이머 진행 없이 즉시 렌더된다", async () => {
    const { stream, rendered } = makeStream();
    stream.pushDelta("first");
    await settle();
    expect(rendered).toEqual(["first"]);
  });

  it("U-32: 렌더 텍스트는 본문 그대로다 — 덧붙는 줄이 없다", async () => {
    const { stream, rendered } = makeStream();
    stream.pushDelta("abc");
    await settle();
    expect(rendered).toEqual(["abc"]);
    expect(stream.committedLength).toBe(3);
  });

  it("U-08: 100ms 간격 델타 10개(총 1000ms)에도 렌더는 2회 이하", async () => {
    const { stream, rendered } = makeStream({ throttleMs: 1000 });

    stream.pushDelta("x");
    await settle();
    for (let i = 0; i < 10; i += 1) {
      vi.advanceTimersByTime(100);
      stream.pushDelta("x");
      await settle();
    }

    expect(rendered.length).toBeLessThanOrEqual(2);
  });

  it("U-09: 마지막 델타 후 throttle이 만료되면 trailing edge 렌더가 일어난다", async () => {
    const { stream, rendered } = makeStream({ throttleMs: 1000 });

    stream.pushDelta("a");
    await settle();
    expect(rendered.length).toBe(1);

    vi.advanceTimersByTime(100);
    stream.pushDelta("b"); // throttle 안이라 즉시 렌더되지 않는다
    await settle();
    expect(rendered.length).toBe(1);

    vi.advanceTimersByTime(1000);
    await settle();
    expect(rendered.length).toBe(2);
    expect(rendered[1]).toBe("ab"); // 마지막 변경이 유실되지 않았다
  });

  it("U-10: 시간이 흐르지 않으면 델타 200개도 렌더 1회", async () => {
    const { stream, rendered } = makeStream({ throttleMs: 1000 });
    for (let i = 0; i < 200; i += 1) stream.pushDelta("t");
    await settle();
    expect(rendered.length).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 3.3 종료 4경로 — committed + remainder === body
// ---------------------------------------------------------------------------

describe("DraftStream — 종료 경로", () => {
  /** 어떤 경로로 끝나든 성립해야 하는 등식. */
  function assertNoLossNoDuplicate(stream: DraftStream): void {
    const remainder = stream.body.slice(stream.committedLength);
    expect(stream.committedLength + remainder.length).toBe(stream.body.length);
  }

  it("U-11: 정상 종료 — 잔여분 0, 마지막 편집이 곧 최종본", async () => {
    const { stream } = makeStream();
    stream.pushDelta("a".repeat(100));
    await settle();
    await stream.finalize();

    expect(stream.committedLength).toBe(100);
    expect(stream.body.slice(stream.committedLength)).toBe("");
    assertNoLossNoDuplicate(stream);
  });

  it("U-26: 첫 렌더가 in-flight인 채 finalize — 그 렌더를 기다려 committed에 반영한다 (중복 전송 없음)", async () => {
    // claudecode는 본문을 블록 1건으로 run 종료 직전에 준다 — 첫 sendMessage가 도는 중에
    // finalize가 오는 게 일상이다. 예전엔 finalize가 in-flight 렌더를 무시하고 committed 0으로
    // 봉인해, 호출부가 전문을 또 보내고 미리보기도 도착해 같은 답이 두 번 보였다.
    let release!: () => void;
    const rendered: string[] = [];
    const { stream } = makeStream({
      onRender: (text) => {
        rendered.push(text);
        return new Promise<void>((r) => { release = r; });
      },
    });
    stream.pushDelta("hello world");
    await settle();
    expect(rendered).toEqual(["hello world"]);

    // 호출부는 finalize가 끝나자마자 잔여분을 계산한다 — in-flight 렌더보다 먼저 끝나면 안 된다.
    let finished = false;
    const done = stream.finalize().then(() => { finished = true; });
    await settle();
    expect(finished).toBe(false);

    release();
    await done;

    expect(stream.committedLength).toBe("hello world".length);
    expect(stream.body.slice(stream.committedLength)).toBe("");
    expect(rendered).toEqual(["hello world"]);
    assertNoLossNoDuplicate(stream);
  });

  it("U-27: in-flight 렌더 뒤에 델타가 더 왔다면 finalize가 마지막 본문까지 렌더한다", async () => {
    const releases: Array<() => void> = [];
    const rendered: string[] = [];
    const { stream } = makeStream({
      onRender: (text) => {
        rendered.push(text);
        return new Promise<void>((r) => { releases.push(r); });
      },
    });
    stream.pushDelta("part1 ");
    await settle();
    stream.pushDelta("part2");

    const done = stream.finalize();
    releases.shift()!();
    await settle();
    releases.shift()?.();
    await done;

    expect(rendered.at(-1)).toBe("part1 part2");
    expect(stream.committedLength).toBe("part1 part2".length);
    assertNoLossNoDuplicate(stream);
  });

  it("U-12: 4096 초과 — 안전 경계까지만 전달되고 나머지는 잔여분으로 남는다", async () => {
    const giveUps: Array<{ reason: string; committedLength: number }> = [];
    const { stream, rendered } = makeStream({
      maxLength: 4096,
      onGiveUp: (info) => giveUps.push(info),
    });

    stream.pushDelta("x".repeat(5000));
    await settle();

    expect(stream.committedLength).toBeGreaterThan(0);
    expect(stream.committedLength).toBeLessThanOrEqual(4096);
    expect(rendered).toHaveLength(1);
    expect(rendered[0]!.length).toBe(stream.committedLength);
    expect(stream.body.startsWith(rendered[0]!)).toBe(true);
    expect(giveUps.map((g) => g.reason)).toEqual(["truncated"]);
    assertNoLossNoDuplicate(stream);

    // 포기한 뒤에는 델타가 더 와도 렌더하지 않는다
    stream.pushDelta("y");
    await settle();
    vi.advanceTimersByTime(2000);
    await settle();
    expect(rendered).toHaveLength(1);

    await stream.finalize();
    assertNoLossNoDuplicate(stream);
  });

  it("U-25: 이미 상한까지 보낸 뒤 델타가 더 와도 불필요한 렌더를 하지 않는다", async () => {
    const giveUps: Array<{ reason: string; committedLength: number }> = [];
    const { stream, rendered } = makeStream({
      maxLength: 50,
      throttleMs: 0,
      onGiveUp: (info) => giveUps.push(info),
    });

    // 정확히 상한까지 채워 한 번 렌더된다 (개행이 없어 하드 컷 = 전체)
    stream.pushDelta("q".repeat(50));
    await settle();
    const rendersAtCap = rendered.length;
    expect(stream.committedLength).toBe(50);

    // 더 밀어넣어도 보낼 수 있는 게 없으므로 API를 두드리지 않는다
    vi.advanceTimersByTime(10);
    stream.pushDelta("q".repeat(20));
    await settle();
    vi.advanceTimersByTime(10);
    await settle();

    expect(rendered.length).toBe(rendersAtCap);
    expect(giveUps.map((g) => g.reason)).toContain("truncated");
    // 잔여분은 호출부가 보낸다 — 유실 없음
    expect(stream.body.slice(stream.committedLength)).toBe("q".repeat(20));
  });

  it("U-13: 2회차 렌더 실패 — 1회차 성공 지점까지만 committed", async () => {
    let calls = 0;
    const giveUps: Array<{ reason: string; committedLength: number }> = [];
    const { stream } = makeStream({
      throttleMs: 1000,
      onRender: () => {
        calls += 1;
        if (calls >= 2) return Promise.reject(new Error("429"));
        return Promise.resolve();
      },
      onGiveUp: (info) => giveUps.push(info),
    });

    stream.pushDelta("first");
    await settle();
    expect(stream.committedLength).toBe(5);

    vi.advanceTimersByTime(1000);
    stream.pushDelta("second");
    await settle();
    vi.advanceTimersByTime(1000);
    await settle();

    expect(stream.committedLength).toBe(5);
    expect(giveUps.map((g) => g.reason)).toEqual(["render_failed"]);
    expect(stream.body.slice(stream.committedLength)).toBe("second");
    assertNoLossNoDuplicate(stream);

    // 포기한 뒤에는 델타가 더 와도 렌더하지 않는다
    const callsAfterGiveUp = calls;
    vi.advanceTimersByTime(1000);
    stream.pushDelta("third");
    await settle();
    vi.advanceTimersByTime(1000);
    await settle();
    expect(calls).toBe(callsAfterGiveUp);
  });

  it("U-14: 첫 렌더부터 실패 — committed 0, 잔여분이 전문", async () => {
    const giveUps: Array<{ reason: string; committedLength: number }> = [];
    const onRender = vi.fn(() => Promise.reject(new Error("network down")));
    const { stream } = makeStream({
      onRender,
      onGiveUp: (info) => giveUps.push(info),
    });

    stream.pushDelta("whole message");
    await settle();

    expect(stream.committedLength).toBe(0);
    expect(onRender).toHaveBeenCalledTimes(1);
    expect(stream.body.slice(stream.committedLength)).toBe("whole message");
    expect(giveUps[0]?.reason).toBe("render_failed");
    assertNoLossNoDuplicate(stream);

    // finalize가 포기 상태에서 다시 API를 두드리지 않는다
    await stream.finalize();
    expect(stream.committedLength).toBe(0);
    expect(onRender).toHaveBeenCalledTimes(1);
  });

  it("렌더 실패는 호출부로 전파되지 않는다 (미리보기 실패가 본문을 깨뜨리지 않음)", async () => {
    const { stream } = makeStream({
      onRender: () => Promise.reject(new Error("boom")),
    });
    stream.pushDelta("text");
    await expect(settle()).resolves.toBeUndefined();
    await expect(stream.finalize()).resolves.toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 3.4 빈 렌더 건너뛰기 — 빈 텍스트는 어느 채널도 그리지 못한다(Telegram 400)
// ---------------------------------------------------------------------------

describe("DraftStream — 빈 렌더 건너뛰기", () => {
  it("U-28: 공백뿐인 본문은 렌더하지 않고 스트리밍을 유지한다", async () => {
    // Telegram처럼 빈 텍스트 편집을 거부하는 채널을 모사한다.
    const rendered: string[] = [];
    const onGiveUp = vi.fn();
    const { stream } = makeStream({
      throttleMs: 0,
      onGiveUp,
      onRender: (text) => {
        if (text.trim().length === 0) return Promise.reject(new Error("400: message text is empty"));
        rendered.push(text);
        return Promise.resolve();
      },
    });

    stream.pushDelta("  ");
    await settle();
    expect(rendered).toEqual([]);

    vi.advanceTimersByTime(10);
    stream.replaceBody("판 1");
    await settle();
    expect(rendered).toEqual(["판 1"]);

    vi.advanceTimersByTime(10);
    stream.replaceBody("");
    await settle();
    vi.advanceTimersByTime(10);
    await settle();

    expect(rendered).toEqual(["판 1"]);
    expect(stream.renderCount).toBe(1);
    expect(stream.committedLength).toBe(0);
    expect(onGiveUp).not.toHaveBeenCalled();

    // 이어지는 본문은 평소대로 렌더된다.
    vi.advanceTimersByTime(10);
    stream.pushDelta("정리했습니다");
    await settle();
    expect(rendered.at(-1)).toBe("정리했습니다");
  });

  it("U-29: 빈 렌더를 건너뛴 뒤 finalize — 본문 전체가 렌더로 전달되고 잔여분이 없다", async () => {
    const { stream, rendered } = makeStream({ throttleMs: 0 });
    stream.replaceBody("");
    await settle();
    expect(rendered).toEqual([]);

    vi.advanceTimersByTime(10);
    stream.pushDelta("ab");
    await settle();
    stream.pushDelta("c");
    await stream.finalize();

    expect(rendered).not.toContain("");
    expect(rendered.at(-1)).toBe("abc");
    expect(stream.committedLength).toBe(stream.body.length);
    expect(stream.body.slice(stream.committedLength)).toBe("");
  });
});

// ---------------------------------------------------------------------------
// 3.5 타이머 정리
// ---------------------------------------------------------------------------

describe("DraftStream — 타이머 정리", () => {
  it("U-20: finalize 후 잔존 타이머 0", async () => {
    const { stream } = makeStream();
    stream.pushDelta("a");
    await settle();
    vi.advanceTimersByTime(100);
    stream.pushDelta("b"); // throttle 대기 타이머 생성
    await settle();

    await stream.finalize();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("U-21: abandon 후 잔존 타이머 0이고 추가 렌더 없음", async () => {
    const { stream, rendered } = makeStream();
    stream.pushDelta("a");
    await settle();
    vi.advanceTimersByTime(100);
    stream.pushDelta("b");
    await settle();

    const before = rendered.length;
    stream.abandon();
    expect(vi.getTimerCount()).toBe(0);

    vi.advanceTimersByTime(10_000);
    await settle();
    expect(rendered.length).toBe(before);
  });

  it("U-22: 렌더 실패 후 잔존 타이머 0", async () => {
    const { stream } = makeStream({
      onRender: () => Promise.reject(new Error("fail")),
    });
    stream.pushDelta("a");
    await settle();
    expect(vi.getTimerCount()).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 3.6 provider 입도 무관성
// ---------------------------------------------------------------------------

describe("DraftStream — provider 입도 무관성", () => {
  it("U-23: 블록 1건과 토큰 6건이 같은 최종 결과를 만든다", async () => {
    const coarse = makeStream();          // claudecode 모사
    const fine = makeStream();            // 토큰 스트리밍 모사

    coarse.stream.pushDelta("abcdef");
    for (const ch of ["a", "b", "c", "d", "e", "f"]) fine.stream.pushDelta(ch);
    await settle();

    await coarse.stream.finalize();
    await fine.stream.finalize();

    expect(coarse.stream.body).toBe(fine.stream.body);
    expect(coarse.rendered.at(-1)).toBe(fine.rendered.at(-1));
    expect(coarse.stream.committedLength).toBe(fine.stream.committedLength);
  });
});

// ---------------------------------------------------------------------------
// replaceBody throttled — 도구 상태판처럼 본문을 자주 통째로 바꾸는 소비자
// ---------------------------------------------------------------------------

describe("DraftStream — replaceBody throttled", () => {
  it("U-30: throttled 교체는 throttle 창 안에서 렌더를 1회로 모은다", async () => {
    const { stream, rendered } = makeStream({ throttleMs: 1000 });
    stream.replaceBody("a");
    await settle();
    stream.replaceBody("b", { throttled: true });
    stream.replaceBody("c", { throttled: true });
    await settle();
    expect(rendered).toEqual(["a"]);

    vi.advanceTimersByTime(1000);
    await settle();
    expect(rendered).toEqual(["a", "c"]);
  });

  it("U-31: 기본 교체는 throttle을 기다리지 않는다 (기존 동작)", async () => {
    const { stream, rendered } = makeStream({ throttleMs: 1000 });
    stream.replaceBody("a");
    await settle();
    stream.replaceBody("b");
    await settle();
    expect(rendered).toEqual(["a", "b"]);
  });
});

// ---------------------------------------------------------------------------
// 주입 시계(T-133) — 스로틀 경과는 `nowMs` 만 본다. 타이머는 fake timers 가 진행하고 실시계 값은 무관하다.
// 시계가 0 에서 시작해도 "첫 렌더/즉시 렌더" 로 오인되지 않아야 한다.
// ---------------------------------------------------------------------------

describe("DraftStream — 주입 시계", () => {
  const T = 1000;

  function clocked(overrides: Parameters<typeof makeStream>[0] = {}) {
    const clock = { t: 0 };
    const made = makeStream({ throttleMs: T, nowMs: () => clock.t, ...overrides });
    return { clock, ...made };
  }

  beforeEach(() => {
    vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
  });

  it("DS-01 시계 0 에서도 첫 델타는 기다리지 않고 렌더된다", async () => {
    const { stream, rendered } = clocked();
    stream.pushDelta("a");
    await settle();
    expect(rendered).toEqual(["a"]);
  });

  it("DS-02 시계 0 에서 첫 렌더 직후 델타는 스로틀에 걸리고 T 뒤 트레일링으로 나간다", async () => {
    const { stream, rendered } = clocked();
    stream.pushDelta("a");
    await settle();
    stream.pushDelta("b");
    await settle();
    expect(rendered).toEqual(["a"]); // 성공 렌더가 lastRenderAt=0 을 남겨도 즉시 렌더로 오인되지 않는다

    vi.advanceTimersByTime(T);
    await settle();
    expect(rendered).toEqual(["a", "ab"]);
  });

  it("DS-03 남은 지연은 주입 시계 기준으로 계산된다", async () => {
    const { stream, rendered, clock } = clocked();
    clock.t = 1_000;
    stream.pushDelta("a");
    await settle();
    clock.t = 1_000 + T - 10;
    stream.pushDelta("b");
    await settle();

    vi.advanceTimersByTime(9);
    await settle();
    expect(rendered).toEqual(["a"]);
    vi.advanceTimersByTime(1);
    await settle();
    expect(rendered).toEqual(["a", "ab"]);
  });

  it("DS-04 경과가 T 와 같으면 스로틀 밖이라 바로 렌더된다", async () => {
    const { stream, rendered, clock } = clocked();
    stream.pushDelta("a");
    await settle();
    clock.t = T;
    stream.pushDelta("b");
    await settle(); // 타이머를 진행하지 않는다
    expect(rendered).toEqual(["a", "ab"]);
  });

  it("DS-05 시계 0 에서 첫 렌더가 실패하면 포기하고 다시 부르지 않는다 (lastRenderAt 을 남기지 않는다)", async () => {
    let calls = 0;
    const giveUps: Array<{ reason: string; committedLength: number }> = [];
    const { stream } = clocked({
      onRender: () => {
        calls += 1;
        return Promise.reject(new Error("network down"));
      },
      onGiveUp: (info) => giveUps.push(info),
    });
    stream.pushDelta("a");
    await settle();
    stream.pushDelta("b");
    await settle();
    expect(calls).toBe(1);
    expect(stream.committedLength).toBe(0);
    expect(giveUps).toEqual([{ reason: "render_failed", committedLength: 0 }]);
  });

  it("DS-06 렌더 이력이 있어도 비-throttled replaceBody 는 시계 0 에서 바로 렌더된다", async () => {
    const { stream, rendered } = clocked();
    stream.replaceBody("a");
    await settle();
    stream.replaceBody("b");
    await settle(); // 타이머를 진행하지 않는다
    expect(rendered).toEqual(["a", "b"]);
  });

  it("DS-07 replaceBody 즉시 렌더 뒤 다음 델타는 다시 스로틀에 걸린다", async () => {
    const { stream, rendered } = clocked();
    stream.replaceBody("a");
    await settle();
    stream.replaceBody("b");
    await settle();
    stream.pushDelta("c");
    await settle();
    expect(rendered).toEqual(["a", "b"]);

    vi.advanceTimersByTime(T);
    await settle();
    expect(rendered).toEqual(["a", "b", "bc"]);
  });
});

describe("DraftStream — discard (T-1282)", () => {
  it("진행 중 render 가 reject 해도 discard 는 resolve 한다", async () => {
    let fail: (err: Error) => void = () => undefined;
    const { stream } = makeStream({ onRender: () => new Promise<void>((_, reject) => { fail = reject; }) });
    stream.pushDelta("hello");
    await settle();
    const done = stream.discard();
    fail(new Error("edit failed"));
    await expect(done).resolves.toBeUndefined();
  });

  it("첫 render 가 날아가는 중이면 끝난 뒤 resolve 하고, 이후 타이머·render 는 없다", async () => {
    let finish: () => void = () => undefined;
    const onRender = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    const { stream } = makeStream({ onRender });
    stream.pushDelta("first");
    await settle();
    expect(onRender).toHaveBeenCalledTimes(1);
    let resolved = false;
    const done = stream.discard().then(() => { resolved = true; });
    stream.pushDelta(" more");
    await settle();
    expect(resolved).toBe(false);
    finish();
    await done;
    expect(resolved).toBe(true);
    await vi.advanceTimersByTimeAsync(5000);
    expect(onRender).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// 보내는 중 교체 (T-1799) — 옛 본문의 보내기가 끝나도 그 길이를 새 본문에서 전달된 글자 수로 세지 않는다.
// 전달된 글은 "마지막으로 성공한 onRender 의 글 + 나머지" 다.
// ---------------------------------------------------------------------------

describe("DraftStream — 보내는 중 교체 (T-1799)", () => {
  const T = 1000;
  const OLD = "1234567890";

  /** 첫 보내기만 붙잡는다. 이후 보내기는 바로 성공한다. `shown` 은 성공한 글이다. */
  function heldFirst(options: { maxLength?: number } = {}) {
    const shown: string[] = [];
    const giveUps: Array<{ reason: string; committedLength: number }> = [];
    let release: () => void = () => undefined;
    let fail: (err: Error) => void = () => undefined;
    let calls = 0;
    const { stream } = makeStream({
      throttleMs: T,
      ...options,
      onGiveUp: (info) => giveUps.push(info),
      onRender: async (text) => {
        calls += 1;
        if (calls === 1) {
          await new Promise<void>((resolve, reject) => {
            release = resolve;
            fail = reject;
          });
        }
        shown.push(text);
      },
    });
    const remainder = () => stream.body.slice(stream.committedLength);
    return {
      stream,
      shown,
      giveUps,
      calls: () => calls,
      release: () => release(),
      fail: () => fail(new Error("send failed")),
      remainder,
      delivered: () => (shown.at(-1) ?? "") + remainder(),
    };
  }

  /** 첫 보내기가 나가는 동안 `change` 를 하고, finalize 를 부른 뒤 보내기를 끝낸다. */
  async function changeInFlightThenFinalize(change: (stream: DraftStream) => void) {
    const held = heldFirst();
    held.stream.pushDelta(OLD);
    await settle();
    change(held.stream);
    const done = held.stream.finalize();
    held.release();
    await done;
    return held;
  }

  it.each([
    ["C1 더 짧은 본문", "short"],
    ["C2 글자 수가 같은 다른 본문", "abcdefghij"],
    ["C3 글자까지 같은 본문", OLD],
    ["C4 더 긴 본문", "abcdefghijklmno"],
    ["C4 옛 본문으로 시작하는 더 긴 본문", `${OLD}!`],
  ])("T-1799 %s — finalize 가 새 본문을 한 번 그린다", async (_name, next) => {
    const held = await changeInFlightThenFinalize((stream) => stream.replaceBody(next));
    expect(held.shown).toEqual([OLD, next]);
    expect(held.stream.renderCount).toBe(2);
    expect(held.stream.committedLength).toBe(next.length);
    expect(held.remainder()).toBe("");
  });

  it("T-1799 C1 throttled 교체도 finalize 가 새 본문을 그린다 (상태 메시지가 쓰는 길)", async () => {
    const held = await changeInFlightThenFinalize((stream) => stream.replaceBody("short", { throttled: true }));
    expect(held.shown).toEqual([OLD, "short"]);
    expect(held.remainder()).toBe("");
  });

  it("T-1799 C1 보내기가 끝난 뒤 다음 전송 전에 finalize 해도 새 본문을 그린다", async () => {
    const held = heldFirst();
    held.stream.pushDelta(OLD);
    await settle();
    held.stream.replaceBody("short");
    held.release();
    await settle();
    expect(held.stream.committedLength).toBe(0);
    await held.stream.finalize();
    expect(held.shown).toEqual([OLD, "short"]);
    expect(held.remainder()).toBe("");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("T-1799 C1 빈 본문으로 바꾸면 전달된 글자 수가 본문 길이를 넘지 않는다", async () => {
    const held = await changeInFlightThenFinalize((stream) => stream.replaceBody(""));
    expect(held.shown).toEqual([OLD]);
    expect(held.stream.committedLength).toBe(0);
  });

  it("T-1799 C5 여러 번 바꾸면 finalize 가 마지막 본문만 그린다", async () => {
    const held = await changeInFlightThenFinalize((stream) => {
      stream.replaceBody("a much longer middle body");
      stream.replaceBody("mid");
      stream.replaceBody("last");
    });
    expect(held.shown).toEqual([OLD, "last"]);
    expect(held.remainder()).toBe("");
  });

  it("T-1799 C5 다음 보내기 중에 또 바꿔도 마지막 본문을 그린다", async () => {
    const shown: string[] = [];
    const releases: Array<() => void> = [];
    const { stream } = makeStream({
      throttleMs: T,
      onRender: async (text) => {
        await new Promise<void>((resolve) => releases.push(resolve));
        shown.push(text);
      },
    });
    stream.pushDelta(OLD);
    await settle();
    stream.replaceBody("second");
    releases[0]!();
    await settle();
    vi.advanceTimersByTime(T);
    await settle();
    stream.replaceBody("3rd");
    const done = stream.finalize();
    releases[1]!();
    await settle();
    expect(releases).toHaveLength(3);
    releases[2]!();
    await done;
    expect(shown).toEqual([OLD, "second", "3rd"]);
    expect(stream.committedLength).toBe("3rd".length);
  });

  it("T-1799 C6 이어 붙이기만 하면 보낸 길이를 세고, finalize 가 글 전체를 한 번 더 그린다", async () => {
    const held = heldFirst();
    held.stream.pushDelta(OLD);
    await settle();
    held.stream.pushDelta("abc");
    held.release();
    await settle();
    expect(held.stream.committedLength).toBe(OLD.length);
    expect(held.delivered()).toBe(`${OLD}abc`);

    await held.stream.finalize();
    expect(held.shown).toEqual([OLD, `${OLD}abc`]);
    expect(held.remainder()).toBe("");
  });

  it("T-1799 C7 바뀐 것이 없으면 finalize 가 다시 그리지 않는다", async () => {
    const held = await changeInFlightThenFinalize(() => undefined);
    expect(held.shown).toEqual([OLD]);
    expect(held.stream.renderCount).toBe(1);
    expect(held.remainder()).toBe("");
  });

  it("T-1799 C7 보내는 중 이어 붙인 글이 다음 전송으로 나갔으면 finalize 가 다시 그리지 않는다", async () => {
    const held = heldFirst();
    held.stream.pushDelta(OLD);
    await settle();
    held.stream.pushDelta("abc");
    held.release();
    await settle();
    vi.advanceTimersByTime(T);
    await settle();
    await held.stream.finalize();
    expect(held.shown).toEqual([OLD, `${OLD}abc`]);
  });

  it("T-1799 C8 바꾼 뒤 이어 붙이면 finalize 가 둘을 합친 본문을 그린다", async () => {
    const held = await changeInFlightThenFinalize((stream) => {
      stream.replaceBody("new");
      stream.pushDelta("+more");
    });
    expect(held.shown).toEqual([OLD, "new+more"]);
    expect(held.remainder()).toBe("");
  });

  it("T-1799 C8 바꾼 뒤 이어 붙인 본문을 다음 전송이 그리고, 그 뒤 이어 붙인 글만 나머지가 된다", async () => {
    const held = heldFirst();
    held.stream.pushDelta(OLD);
    await settle();
    held.stream.replaceBody("new");
    held.stream.pushDelta("+more");
    held.release();
    await settle();
    expect(held.remainder()).toBe("new+more");
    vi.advanceTimersByTime(T);
    await settle();
    expect(held.shown).toEqual([OLD, "new+more"]);
    held.stream.pushDelta("!");
    expect(held.remainder()).toBe("!");
  });

  /** 제한 10 을 넘는 새 본문. 잘린 길이(10)가 옛 본문의 길이와 같다. */
  const OVER_LIMIT = "abcdefghijKLMNO";

  it("T-1799 C9 새 본문이 제한을 넘으면 finalize 가 앞부분을 그리고 그 뒤만 나머지로 남긴다", async () => {
    const held = heldFirst({ maxLength: 10 });
    held.stream.pushDelta(OLD);
    await settle();
    held.stream.replaceBody(OVER_LIMIT);
    const done = held.stream.finalize();
    held.release();
    await done;
    expect(held.shown).toEqual([OLD, "abcdefghij"]);
    expect(held.delivered()).toBe(OVER_LIMIT);
    expect(held.giveUps).toEqual([{ reason: "truncated", committedLength: 10 }]);
  });

  it("T-1799 C10 새 본문이 제한을 넘으면 다음 전송이 앞부분을 그리고 그 뒤만 나머지로 남긴다", async () => {
    const held = heldFirst({ maxLength: 10 });
    held.stream.pushDelta(OLD);
    await settle();
    held.stream.replaceBody(OVER_LIMIT);
    held.release();
    await settle();
    vi.advanceTimersByTime(T);
    await settle();
    expect(held.shown).toEqual([OLD, "abcdefghij"]);
    expect(held.delivered()).toBe(OVER_LIMIT);
    expect(held.giveUps).toEqual([{ reason: "truncated", committedLength: 10 }]);
  });

  it("T-1799 C11 바뀐 뒤 보내기가 실패하면 새 본문 전체가 나머지다", async () => {
    const held = heldFirst();
    held.stream.pushDelta(OLD);
    await settle();
    held.stream.replaceBody("short");
    const done = held.stream.finalize();
    held.fail();
    await done;
    expect(held.shown).toEqual([]);
    expect(held.calls()).toBe(1);
    expect(held.remainder()).toBe("short");
    expect(held.giveUps).toEqual([{ reason: "render_failed", committedLength: 0 }]);
  });

  it("T-1799 C11 바뀌지 않고 보내기가 실패하면 다음 전송 없이 본문 전체가 나머지다", async () => {
    const held = heldFirst();
    held.stream.pushDelta(OLD);
    await settle();
    held.stream.pushDelta("abc");
    held.fail();
    await settle();
    vi.advanceTimersByTime(T);
    await settle();
    await held.stream.finalize();
    expect(held.calls()).toBe(1);
    expect(held.remainder()).toBe(`${OLD}abc`);
  });

  it("T-1799 C11 바뀐 뒤 보내기가 실패하면 다음 전송 없이 새 본문 전체가 나머지다", async () => {
    const held = heldFirst();
    held.stream.pushDelta(OLD);
    await settle();
    held.stream.replaceBody("short");
    held.fail();
    await settle();
    vi.advanceTimersByTime(T);
    await settle();
    expect(held.calls()).toBe(1);
    expect(held.remainder()).toBe("short");
  });

  it("T-1799 C11 옛 보내기는 성공하고 새 본문 보내기가 실패하면 새 본문 전체가 나머지다", async () => {
    let calls = 0;
    let release: () => void = () => undefined;
    const { stream } = makeStream({
      throttleMs: T,
      onRender: () => {
        calls += 1;
        return calls === 1
          ? new Promise<void>((resolve) => { release = resolve; })
          : Promise.reject(new Error("edit failed"));
      },
    });
    stream.pushDelta(OLD);
    await settle();
    stream.replaceBody("short");
    const done = stream.finalize();
    release();
    await done;
    expect(calls).toBe(2);
    expect(stream.body.slice(stream.committedLength)).toBe("short");
  });

  it("T-1799 C12 보내는 중 바꿔도 다음 전송은 보내기가 끝난 때부터 같은 간격을 기다린다", async () => {
    const held = heldFirst();
    held.stream.pushDelta(OLD);
    await settle();
    held.stream.replaceBody("new");
    held.release();
    await settle();
    vi.advanceTimersByTime(T - 1);
    held.stream.pushDelta("!");
    await settle();
    expect(held.shown).toEqual([OLD]);
    vi.advanceTimersByTime(1);
    await settle();
    expect(held.shown).toEqual([OLD, "new!"]);
    vi.advanceTimersByTime(10 * T);
    await settle();
    expect(held.calls()).toBe(2);
  });

  it.each([
    ["더 짧은", "short"],
    ["글자 수가 같은", "abcdefghij"],
    ["더 긴", "abcdefghijklmno"],
  ])("T-1799 C13 %s 본문은 다음 전송이 그리고 finalize 는 다시 그리지 않는다", async (_name, next) => {
    const held = heldFirst();
    held.stream.pushDelta(OLD);
    await settle();
    held.stream.replaceBody(next);
    held.release();
    await settle();
    vi.advanceTimersByTime(T);
    await settle();
    expect(held.shown).toEqual([OLD, next]);
    expect(held.remainder()).toBe("");
    await held.stream.finalize();
    expect(held.calls()).toBe(2);
  });

  it("T-1799 C14 잘린 옛 본문이 나가는 중에 바꾸면 포기하지 않고 finalize 가 새 본문을 그린다", async () => {
    const held = heldFirst({ maxLength: 10 });
    held.stream.pushDelta(`${OLD}tail`);
    await settle();
    held.stream.replaceBody("short");
    const done = held.stream.finalize();
    held.release();
    await done;
    expect(held.shown).toEqual([OLD, "short"]);
    expect(held.remainder()).toBe("");
    expect(held.giveUps).toEqual([]);
  });

  it("T-1799 C14 잘린 옛 본문이 나가는 중에 바꾸면 다음 전송이 새 본문을 그린다", async () => {
    const held = heldFirst({ maxLength: 10 });
    held.stream.pushDelta(`${OLD}tail`);
    await settle();
    held.stream.replaceBody("short");
    held.release();
    await settle();
    vi.advanceTimersByTime(T);
    await settle();
    expect(held.shown).toEqual([OLD, "short"]);
    expect(held.remainder()).toBe("");
    expect(held.giveUps).toEqual([]);
  });

  it("T-1799 C15 잘린 옛 본문이 나가는 중에 제한을 넘는 본문으로 바꾸면 새 본문의 앞부분을 그린 뒤 포기한다", async () => {
    const held = heldFirst({ maxLength: 10 });
    held.stream.pushDelta(`${OLD}tail`);
    await settle();
    held.stream.replaceBody(OVER_LIMIT);
    const done = held.stream.finalize();
    held.release();
    await done;
    expect(held.shown).toEqual([OLD, "abcdefghij"]);
    expect(held.delivered()).toBe(OVER_LIMIT);
    expect(held.giveUps).toEqual([{ reason: "truncated", committedLength: 10 }]);
  });

  it("T-1799 C16 잘린 옛 본문이 나가는 중에 바꾸고 이어 붙이면 평소 간격으로 그린다", async () => {
    const held = heldFirst({ maxLength: 10 });
    held.stream.pushDelta(`${OLD}tail`);
    await settle();
    held.stream.replaceBody("new");
    held.stream.pushDelta("+1");
    held.release();
    await settle();
    vi.advanceTimersByTime(T - 1);
    await settle();
    expect(held.shown).toEqual([OLD]);
    vi.advanceTimersByTime(1);
    await settle();
    expect(held.shown).toEqual([OLD, "new+1"]);
    held.stream.pushDelta("+2");
    expect(held.delivered()).toBe("new+1+2");
    vi.advanceTimersByTime(T);
    await settle();
    expect(held.shown).toEqual([OLD, "new+1", "new+1+2"]);
  });

  it("T-1799 C17 이미 포기한 뒤 바꾸면 다시 그리지 않고 새 본문 전체가 나머지다", async () => {
    const held = heldFirst({ maxLength: 10 });
    held.stream.pushDelta(`${OLD}tail`);
    await settle();
    held.release();
    await settle();
    expect(held.giveUps).toHaveLength(1);
    held.stream.replaceBody("short");
    vi.advanceTimersByTime(T);
    await settle();
    await held.stream.finalize();
    expect(held.calls()).toBe(1);
    expect(held.remainder()).toBe("short");
  });
});

/**
 * T-1515 — CDP 명령의 deadline 은 깨어 있던 시간으로 잰다 (journal 20261125_t1515-awake-timeouts, design §5 C1~C5).
 */
import { describe, expect, it } from "vitest";
import { CdpError, createCdpConnection, type CdpSocket } from "../../../src/platform/browser/cdp.js";
import type { AwakeTimer } from "../../../src/platform/clock/wake-signal.js";

type Armed = { ms: number; fire: () => void; cancelled: number };

function fakeTimer() {
  const armed: Armed[] = [];
  const timer: AwakeTimer = {
    awakeTimeout(ms, fire) {
      const entry: Armed = { ms, fire, cancelled: 0 };
      armed.push(entry);
      return () => {
        entry.cancelled++;
      };
    },
  };
  return { timer, armed };
}

function fakeSocket() {
  const frames: string[] = [];
  let onMessage: (text: string) => void = () => undefined;
  let onClose: () => void = () => undefined;
  const socket: CdpSocket = {
    send: (text) => frames.push(text),
    onMessage: (listener) => {
      onMessage = listener;
    },
    onClose: (listener) => {
      onClose = listener;
    },
    close: () => onClose(),
  };
  const idOf = (index: number): number => (JSON.parse(frames[index]!) as { id: number }).id;
  return { socket, frames, idOf, receive: (message: unknown) => onMessage(JSON.stringify(message)), drop: () => onClose() };
}

/** Records how a promise settled, every time — a second settle would show up as a second entry. */
function track<T>(promise: Promise<T>) {
  const settled: Array<{ ok: boolean; value: unknown }> = [];
  promise.then(
    (value) => settled.push({ ok: true, value }),
    (error: unknown) => settled.push({ ok: false, value: error }),
  );
  return settled;
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("createCdpConnection — 깨어 있던 시간 deadline (T-1515)", () => {
  it("C1 명령 하나에 그 deadline 으로 awakeTimeout 이 한 번 걸린다", () => {
    const { timer, armed } = fakeTimer();
    const { socket } = fakeSocket();
    const cdp = createCdpConnection(socket, { timer, timeoutMs: 4_000 });
    void cdp.send("Page.navigate").catch(() => undefined);
    void cdp.send("Input.dispatchMouseEvent", {}, { timeoutMs: 1_500 }).catch(() => undefined);
    expect(armed.map((a) => a.ms)).toEqual([4_000, 1_500]);
  });

  it("C2 응답이 오면 타이머를 풀고, 뒤늦게 차도 결과가 바뀌지 않는다", async () => {
    const { timer, armed } = fakeTimer();
    const { socket, idOf, receive } = fakeSocket();
    const cdp = createCdpConnection(socket, { timer });
    const answer = cdp.send("Page.getFrameTree");
    const settled = track(answer);
    receive({ id: idOf(0), result: { ok: 1 } });
    await expect(answer).resolves.toEqual({ ok: 1 });
    expect(armed[0]!.cancelled).toBe(1);

    armed[0]!.fire();
    await settle();
    expect(settled).toEqual([{ ok: true, value: { ok: 1 } }]);
  });

  it("C3 연결이 닫히면 기다리던 명령마다 타이머를 풀고, 뒤늦게 차도 두 번째 settle 이 없다", async () => {
    const { timer, armed } = fakeTimer();
    const { socket, drop } = fakeSocket();
    const cdp = createCdpConnection(socket, { timer });
    const first = track(cdp.send("A.one"));
    const second = track(cdp.send("A.two"));
    drop();
    await settle();
    expect(armed.map((a) => a.cancelled)).toEqual([1, 1]);
    for (const settled of [first, second]) {
      expect(settled).toHaveLength(1);
      expect(settled[0]!.value).toMatchObject({ kind: "closed" });
    }

    for (const a of armed) a.fire();
    await settle();
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
  });

  it("C4 응답 없이 타이머가 차면 기존과 같은 시간 초과 오류로 끝난다", async () => {
    const { timer, armed } = fakeTimer();
    const { socket } = fakeSocket();
    const cdp = createCdpConnection(socket, { timer, timeoutMs: 3_000 });
    const answer = cdp.send("Input.dispatchMouseEvent");
    armed[0]!.fire();
    const error: unknown = await answer.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CdpError);
    expect(error).toMatchObject({ kind: "timeout", method: "Input.dispatchMouseEvent", message: "Input.dispatchMouseEvent: no answer in 3000ms" });
  });

  it("C5 타이머를 주지 않으면 벽시계 deadline 으로 시간 초과한다 (회귀)", async () => {
    const { socket } = fakeSocket();
    const cdp = createCdpConnection(socket, { timeoutMs: 20 });
    await expect(cdp.send("Page.navigate")).rejects.toMatchObject({ kind: "timeout" });
  });
});

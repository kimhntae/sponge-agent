/**
 * T-1242 RC — RpcChannel: 요청마다 정확히 한 번 끝나고, 끝난 뒤 대기 표·타이머가 남지 않는다.
 * 타이머는 수동으로 진행시키는 가짜를 주입한다(전역 가짜 타이머를 쓰지 않는다).
 */
import { describe, expect, it, vi } from "vitest";
import { RpcChannel, type RpcTimer, type Unanswered } from "../../../../src/adapters/channels/cli/rpc-channel.js";

function manualTimer() {
  let now = 0;
  const live = new Map<number, { at: number; fire: () => void }>();
  let next = 1;
  const timer: RpcTimer = (fire, ms) => {
    const id = next++;
    live.set(id, { at: now + ms, fire });
    return () => live.delete(id);
  };
  return {
    timer,
    get live() { return live.size; },
    advance(ms: number) {
      now += ms;
      for (const [id, t] of [...live]) {
        if (t.at <= now) { live.delete(id); t.fire(); }
      }
    },
  };
}

function setup(sendOk = true) {
  const clock = manualTimer();
  const sent: Array<Record<string, unknown>> = [];
  const report = vi.fn<(method: string, why: Unanswered, userWaiting: boolean) => void>();
  const rpc = new RpcChannel({
    send: (frame) => { sent.push(frame); return sendOk; },
    timeoutMs: 30_000,
    describe: (why) => `사유:${why}`,
    report,
    timer: clock.timer,
  });
  const idOf = (i: number) => String(sent[i]!["id"]);
  return { rpc, clock, sent, report, idOf };
}

describe("RpcChannel (T-1242)", () => {
  it("RC-1 시한 전 응답 — 응답 1회, 미응답·report 0회, 표·타이머 비움", () => {
    const t = setup();
    const onAnswer = vi.fn();
    const onUnanswered = vi.fn();
    t.rpc.request("m", {}, { onAnswer, onUnanswered });
    expect(t.rpc.answer(t.idOf(0), true, { x: 1 })).toBe(true);
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith({ x: 1 });
    expect(onUnanswered).not.toHaveBeenCalled();
    expect(t.report).not.toHaveBeenCalled();
    expect(t.clock.live).toBe(0);
    expect(t.rpc.has(t.idOf(0))).toBe(false);
    expect(t.rpc.size).toBe(0);
  });

  it("RC-1b ok:false 는 { error } 로 전달", () => {
    const t = setup();
    const onAnswer = vi.fn();
    t.rpc.request("m", {}, { onAnswer });
    t.rpc.answer(t.idOf(0), false, undefined, { code: "X" });
    expect(onAnswer).toHaveBeenCalledWith({ error: { code: "X" } });
  });

  it("RC-2 시한 경과 — 시간 초과 1회, 늦은 응답은 무시", () => {
    const t = setup();
    const onAnswer = vi.fn();
    const onUnanswered = vi.fn();
    t.rpc.request("m", {}, { onAnswer, onUnanswered });
    t.clock.advance(30_000);
    expect(onUnanswered).toHaveBeenCalledExactlyOnceWith("timed-out");
    expect(t.rpc.answer(t.idOf(0), true, {})).toBe(false);
    expect(onAnswer).not.toHaveBeenCalled();
  });

  it("RC-3 endAll — 대기 3건 각 1회, 이후 응답 무시, 표·타이머 0", () => {
    const t = setup();
    const ends = [vi.fn(), vi.fn(), vi.fn()];
    for (const onUnanswered of ends) t.rpc.request("m", {}, { onAnswer: vi.fn(), onUnanswered });
    t.rpc.endAll("connection-lost");
    for (const end of ends) expect(end).toHaveBeenCalledExactlyOnceWith("connection-lost");
    expect(t.rpc.answer(t.idOf(1), true, {})).toBe(false);
    expect(t.rpc.size).toBe(0);
    expect(t.clock.live).toBe(0);
  });

  it("RC-4 보내지 못함 — not-sent 1회, 표·타이머 0, false 반환", () => {
    const t = setup(false);
    const onUnanswered = vi.fn();
    expect(t.rpc.request("m", {}, { onAnswer: vi.fn(), onUnanswered })).toBe(false);
    expect(onUnanswered).toHaveBeenCalledExactlyOnceWith("not-sent");
    expect(t.rpc.size).toBe(0);
    expect(t.clock.live).toBe(0);
  });

  it("RC-5 dispose — 아무것도 알리지 않고 타이머 0", () => {
    const t = setup();
    const onUnanswered = vi.fn();
    t.rpc.request("m", {}, { onAnswer: vi.fn(), onUnanswered });
    t.rpc.request("n", {}, { onAnswer: vi.fn() });
    t.rpc.dispose();
    t.clock.advance(60_000);
    expect(onUnanswered).not.toHaveBeenCalled();
    expect(t.report).not.toHaveBeenCalled();
    expect(t.clock.live).toBe(0);
    expect(t.rpc.size).toBe(0);
  });

  it("RC-6 onUnanswered 없음·userWaiting 생략 — report(method, timed-out, true) 1회", () => {
    const t = setup();
    t.rpc.request("models.list", {}, { onAnswer: vi.fn() });
    t.clock.advance(30_000);
    expect(t.report).toHaveBeenCalledExactlyOnceWith("models.list", "timed-out", true);
  });

  it("RC-7 userWaiting:false — 시한·미전송 모두 report(…, false)", () => {
    const t = setup();
    t.rpc.request("models.list", {}, { onAnswer: vi.fn() }, { userWaiting: false });
    t.clock.advance(30_000);
    expect(t.report).toHaveBeenCalledExactlyOnceWith("models.list", "timed-out", false);
    const u = setup(false);
    u.rpc.request("models.list", {}, { onAnswer: vi.fn() }, { userWaiting: false });
    expect(u.report).toHaveBeenCalledExactlyOnceWith("models.list", "not-sent", false);
  });

  it("RC-8 onUnanswered 를 준 요청 — report 0회", () => {
    const t = setup();
    const onUnanswered = vi.fn();
    t.rpc.request("m", {}, { onAnswer: vi.fn(), onUnanswered });
    t.clock.advance(30_000);
    expect(onUnanswered).toHaveBeenCalledOnce();
    expect(t.report).not.toHaveBeenCalled();
  });

  it("RC-9 ask — 응답이면 resolve, 시한·endAll 이면 describe 문구로 reject", async () => {
    const t = setup();
    const ok = t.rpc.ask<unknown>("m", {}, (payload, resolve) => resolve(payload));
    t.rpc.answer(t.idOf(0), true, "답");
    await expect(ok).resolves.toBe("답");
    const late = t.rpc.ask<unknown>("m", {}, (payload, resolve) => resolve(payload));
    t.clock.advance(30_000);
    await expect(late).rejects.toThrow("사유:timed-out");
    const dropped = t.rpc.ask<unknown>("m", {}, (payload, resolve) => resolve(payload));
    t.rpc.endAll("connection-lost");
    await expect(dropped).rejects.toThrow("사유:connection-lost");
    expect(t.report).not.toHaveBeenCalled();
  });

  it("RC-10 timeoutMs·id 지정 — 지정 시한에서만 끝나고, 두 번째·모르는 id 응답은 무시", () => {
    const t = setup();
    const onAnswer = vi.fn();
    const onUnanswered = vi.fn();
    t.rpc.request("sessions.compact", {}, { onAnswer, onUnanswered }, { id: "c-1", timeoutMs: 120_000 });
    expect(t.sent[0]).toEqual({ type: "req", id: "c-1", method: "sessions.compact", params: {} });
    t.clock.advance(30_000);
    expect(onUnanswered).not.toHaveBeenCalled();
    t.clock.advance(90_000);
    expect(onUnanswered).toHaveBeenCalledExactlyOnceWith("timed-out");
    const again = setup();
    again.rpc.request("m", {}, { onAnswer }, { id: "x" });
    expect(again.rpc.answer("x", true, 1)).toBe(true);
    expect(again.rpc.answer("x", true, 2)).toBe(false);
    expect(again.rpc.answer("nope", true, 3)).toBe(false);
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("RC-11 ask 의 timeoutMs — 공통 시한이 지나도 기다리고 지정 시한에 describe 문구로 reject (T-2213)", async () => {
    const t = setup();
    const settled = vi.fn();
    const asked = t.rpc.ask<unknown>("m", {}, (payload, resolve) => resolve(payload), { timeoutMs: 90_000 });
    asked.then(settled, settled);
    t.clock.advance(89_999);
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
    expect(t.rpc.size).toBe(1);
    t.clock.advance(1);
    await expect(asked).rejects.toThrow("사유:timed-out");
    expect(t.rpc.size).toBe(0);
  });
});

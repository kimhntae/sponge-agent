/**
 * 예약 실행의 쪽 상한 (T-1472 design §3 D3 · §5 P1~P6) — 쪽 사이 5초 이상, 한 번 실행 30쪽, 대화는 제한 없음.
 */
import { describe, expect, it } from "vitest";
import { decidePageStep } from "../../../src/core/security/browser-pace.js";

const SCHEDULED = "deferred-owner" as const;

describe("decidePageStep", () => {
  it("P1 예약 실행의 첫 쪽은 기다리지 않는다", () => {
    expect(decidePageStep({ trust: SCHEDULED, state: { pages: 0 }, now: 1_000 })).toEqual({ kind: "go", waitMs: 0 });
  });

  it("P2 앞 쪽이 끝난 지 2초면 3초를 더 기다린다", () => {
    expect(decidePageStep({ trust: SCHEDULED, state: { pages: 1, lastPageEndedAt: 10_000 }, now: 12_000 })).toEqual({
      kind: "go",
      waitMs: 3_000,
    });
  });

  it.each([
    [5_000, 0],
    [4_999, 1],
    [9_000, 0],
  ])("P3 끝난 지 %ims → %ims 기다림", (elapsed, wait) => {
    expect(decidePageStep({ trust: SCHEDULED, state: { pages: 3, lastPageEndedAt: 50_000 }, now: 50_000 + elapsed })).toEqual({
      kind: "go",
      waitMs: wait,
    });
  });

  it("P4 30번째 쪽은 열리고 31번째는 상한", () => {
    expect(decidePageStep({ trust: SCHEDULED, state: { pages: 29, lastPageEndedAt: 0 }, now: 60_000 }).kind).toBe("go");
    expect(decidePageStep({ trust: SCHEDULED, state: { pages: 30, lastPageEndedAt: 0 }, now: 60_000 })).toEqual({ kind: "limit" });
  });

  it.each(["live-owner", "third-party"] as const)("P6 %s 는 상한을 받지 않는다 — 100쪽·방금 끝나도 go(0)", (trust) => {
    expect(decidePageStep({ trust, state: { pages: 100, lastPageEndedAt: 7_000 }, now: 7_000 })).toEqual({ kind: "go", waitMs: 0 });
  });
});

describe("T-1838 신뢰 능력 칸 — 속도 동등성", () => {
  const STATES = {
    first: { state: { pages: 0 }, now: 1_000 },
    recent: { state: { pages: 1, lastPageEndedAt: 10_000 }, now: 12_000 },
    over: { state: { pages: 30, lastPageEndedAt: 10_000 }, now: 100_000 },
  } as const;
  const EXPECTED = {
    "deferred-owner": { first: { kind: "go", waitMs: 0 }, recent: { kind: "go", waitMs: 3_000 }, over: { kind: "limit" } },
    "live-owner": { first: { kind: "go", waitMs: 0 }, recent: { kind: "go", waitMs: 0 }, over: { kind: "go", waitMs: 0 } },
    "third-party": { first: { kind: "go", waitMs: 0 }, recent: { kind: "go", waitMs: 0 }, over: { kind: "go", waitMs: 0 } },
  } as const;

  for (const trust of ["live-owner", "deferred-owner", "third-party"] as const) {
    for (const name of ["first", "recent", "over"] as const) {
      it(`T-1838 EQ-3 ${trust} · ${name}`, () => {
        expect(decidePageStep({ trust, ...STATES[name] })).toEqual(EXPECTED[trust][name]);
      });
    }
  }
});

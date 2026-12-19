/**
 * Telegram 버튼·대기 상태의 토큰 레지스트리 (T-1205) — 만료·상한·소비·찾기·지우기.
 */
import { describe, expect, it } from "vitest";
import {
  newPromptToken,
  PendingPrompts,
  PROMPT_CAP,
  PROMPT_TTL_MS,
} from "../../../../src/adapters/channels/telegram/pending-prompts.js";

function clock() {
  let now = 1_000;
  return { nowMs: () => now, advance: (ms: number) => (now += ms) };
}

describe("PendingPrompts (T-1205)", () => {
  it("P1 open 직후 peek 는 값을 주고 소비하지 않는다", () => {
    const c = clock();
    const reg = new PendingPrompts<{ n: number }>({ nowMs: c.nowMs });
    const token = reg.open({ n: 1 });
    expect(token).toMatch(/^[0-9a-f]{16}$/);
    expect(reg.peek(token)).toEqual({ n: 1 });
    expect(reg.peek(token)).toEqual({ n: 1 });
  });

  it("P2 TTL 직전에는 살아 있고 정각부터 만료된다 (peek·spend 모두)", () => {
    const c = clock();
    const reg = new PendingPrompts<string>({ nowMs: c.nowMs });
    const a = reg.open("a");
    const b = reg.open("b");
    c.advance(PROMPT_TTL_MS - 1);
    expect(reg.peek(a)).toBe("a");
    c.advance(1);
    expect(reg.peek(a)).toBeUndefined();
    expect(reg.spend(b)).toBeUndefined();
    expect(PROMPT_TTL_MS).toBe(120_000);
  });

  it("P3 spend 는 첫 번째만 값을 준다", () => {
    const reg = new PendingPrompts<string>({ nowMs: clock().nowMs });
    const token = reg.open("x");
    expect(reg.spend(token)).toBe("x");
    expect(reg.spend(token)).toBeUndefined();
    expect(reg.peek(token)).toBeUndefined();
  });

  it("P4 상한을 넘기면 가장 오래된 하나만 빠진다", () => {
    const reg = new PendingPrompts<number>({ nowMs: clock().nowMs });
    const tokens = Array.from({ length: PROMPT_CAP + 1 }, (_, i) => reg.open(i));
    expect(reg.peek(tokens[0]!)).toBeUndefined();
    for (const [i, token] of tokens.slice(1).entries()) expect(reg.peek(token)).toBe(i + 1);
    expect(PROMPT_CAP).toBe(50);
  });

  it("P5 만료된 항목은 읽지 않아도 상한을 차지하지 않는다", () => {
    const c = clock();
    const reg = new PendingPrompts<number>({ nowMs: c.nowMs, cap: 2 });
    reg.open(1);
    reg.open(2);
    c.advance(PROMPT_TTL_MS);
    const fresh = [reg.open(3), reg.open(4)];
    expect(fresh.map((t) => reg.peek(t))).toEqual([3, 4]);
  });

  it("P6 find 는 살아 있는 첫 항목을, dropWhere 는 맞는 항목만 지운다", () => {
    const c = clock();
    const reg = new PendingPrompts<{ conv: string; n: number }>({ nowMs: c.nowMs });
    const old = reg.open({ conv: "a", n: 0 });
    c.advance(PROMPT_TTL_MS);
    const a = reg.open({ conv: "a", n: 1 });
    const b = reg.open({ conv: "b", n: 2 });
    expect(reg.find((v) => v.conv === "a")).toEqual({ token: a, value: { conv: "a", n: 1 } });
    expect(reg.peek(old)).toBeUndefined();
    reg.dropWhere((v) => v.conv === "a");
    expect(reg.peek(a)).toBeUndefined();
    expect(reg.peek(b)).toEqual({ conv: "b", n: 2 });
    expect(reg.find((v) => v.conv === "a")).toBeUndefined();
  });

  it("P7 newPromptToken 은 16 hex 이고 겹치지 않는다", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 1000; i++) {
      const token = newPromptToken();
      expect(token).toMatch(/^[0-9a-f]{16}$/);
      seen.add(token);
    }
    expect(seen.size).toBe(1000);
  });
});

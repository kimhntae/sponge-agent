import { describe, it, expect } from "vitest";
import { InMemorySessionTokenRegistry } from "../../../../src/adapters/mcp/server/session-tokens.js";

/** T-1217 — 토큰은 run 하나 동안 산다. 그래서 토큰마다 센 도구 호출 수가 곧 claudecode run 의 호출 수다. */
describe("InMemorySessionTokenRegistry.recordToolCall (T-1217)", () => {
  it("S1 발급한 토큰의 호출을 1부터 센다", () => {
    const tokens = new InMemorySessionTokenRegistry();
    const t = tokens.issue("project:p:cli");
    expect([tokens.recordToolCall(t), tokens.recordToolCall(t), tokens.recordToolCall(t)]).toEqual([1, 2, 3]);
  });

  it("S2 토큰끼리 독립이다", () => {
    const tokens = new InMemorySessionTokenRegistry();
    const a = tokens.issue("project:p:cli");
    const b = tokens.issue("project:p:cli");
    tokens.recordToolCall(a);
    tokens.recordToolCall(a);
    expect(tokens.recordToolCall(b)).toBe(1);
  });

  it("S3 모르는 토큰은 세지 않고 0", () => {
    const tokens = new InMemorySessionTokenRegistry();
    expect(tokens.recordToolCall("unknown")).toBe(0);
    expect(tokens.recordToolCall("unknown")).toBe(0);
    expect(tokens.resolve("unknown")).toBeUndefined();
  });

  it("S4 revoke 한 토큰은 0 — 카운트가 남지 않는다", () => {
    const tokens = new InMemorySessionTokenRegistry();
    const a = tokens.issue("project:p:cli");
    tokens.recordToolCall(a);
    tokens.recordToolCall(a);
    tokens.revoke(a);
    expect(tokens.recordToolCall(a)).toBe(0);
    expect(tokens.resolve(a)).toBeUndefined();
  });

  it("S5 같은 세션에 새로 발급한 토큰은 이전 카운트를 이어받지 않는다", () => {
    const tokens = new InMemorySessionTokenRegistry();
    const a = tokens.issue("project:p:cli");
    tokens.recordToolCall(a);
    tokens.revoke(a);
    const next = tokens.issue("project:p:cli");
    expect(tokens.recordToolCall(next)).toBe(1);
    expect(tokens.resolve(next)).toBe("project:p:cli");
  });
});

/**
 * status RPC 의 logWriteErrors (T-513) — 옛 Gateway 응답(칸 없음)과 새 응답을 함께 읽는다.
 */
import { describe, expect, it } from "vitest";
import { parseGatewayStatus } from "../../../src/contracts/gateway/payloads.js";

const base = { ok: true, uptime: 12, activeSessions: 2, pid: 10, keepAlive: [] };

describe("parseGatewayStatus — logWriteErrors", () => {
  it("LW-11 logWriteErrors 없는 옛 status 응답도 읽고 결과에 그 칸이 없다", () => {
    const parsed = parseGatewayStatus(base);
    expect(parsed).toBeDefined();
    expect("logWriteErrors" in parsed!).toBe(false);
  });

  it("LW-12 logWriteErrors 가 음수·소수·문자열·null 이면 던지지 않고 undefined", () => {
    for (const bad of [-1, 1.5, "3", null]) {
      expect(() => parseGatewayStatus({ ...base, logWriteErrors: bad }), String(bad)).not.toThrow();
      expect(parseGatewayStatus({ ...base, logWriteErrors: bad }), String(bad)).toBeUndefined();
    }
  });

  it("LW-13 logWriteErrors 0·7 은 모르는 칸과 함께여도 그대로 보존한다", () => {
    for (const value of [0, 7]) {
      expect(parseGatewayStatus({ ...base, logWriteErrors: value, extra: true })?.logWriteErrors).toBe(value);
    }
  });
});

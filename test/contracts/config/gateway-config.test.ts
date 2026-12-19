/**
 * The `gateway` access settings reader — lenient: whatever the config holds, it returns only strings.
 */
import { describe, it, expect } from "vitest";
import { parseGatewayAccessConfig } from "../../../src/contracts/config/gateway-config.js";

describe("parseGatewayAccessConfig", () => {
  it("P1 host·authToken 이 문자열이면 그대로 돌려준다", () => {
    expect(parseGatewayAccessConfig({ gateway: { host: "0.0.0.0", authToken: "t" } })).toEqual({ host: "0.0.0.0", authToken: "t" });
  });

  it.each([undefined, null, "x", 42, []])("P2 설정 전체가 객체가 아니면(%j) 빈 객체 — 던지지 않는다", (value) => {
    expect(parseGatewayAccessConfig(value)).toEqual({});
  });

  it.each([undefined, null, "x", 42, []])("P2 gateway 절이 객체가 아니면(%j) 빈 객체", (section) => {
    expect(parseGatewayAccessConfig({ gateway: section })).toEqual({});
  });

  it("P3 host 가 문자열이 아니면 host 키가 없다", () => {
    const result = parseGatewayAccessConfig({ gateway: { host: 123, authToken: "t" } });
    expect(result).toEqual({ authToken: "t" });
    expect("host" in result).toBe(false);
  });

  it("P4 authToken 이 문자열이 아니면 authToken 키가 없다", () => {
    const result = parseGatewayAccessConfig({ gateway: { host: "h", authToken: { a: 1 } } });
    expect(result).toEqual({ host: "h" });
    expect("authToken" in result).toBe(false);
  });

  it("P5 그 밖의 키는 버린다", () => {
    expect(parseGatewayAccessConfig({ gateway: { host: "h", port: 1, extra: "x" } })).toEqual({ host: "h" });
  });

  it("P6 빈 gateway 절은 빈 객체", () => {
    expect(parseGatewayAccessConfig({ gateway: {} })).toEqual({});
  });
});

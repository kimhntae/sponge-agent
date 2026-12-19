import { describe, expect, it } from "vitest";
import { configWriteRefused, gatewayError, gatewayErrorOf, invalidRequest } from "../../../../src/adapters/gateway/handlers/gateway-error.js";
import { ErrorCodes } from "../../../../src/contracts/gateway/frames.js";

describe("T-554 D6 gateway-error — the one handler error shape", () => {
  it("invalidRequest 는 INVALID_REQUEST 프레임을 gatewayError 로 싣고 message 가 같다", () => {
    const error = invalidRequest("invalid chat.send params: x");
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe("invalid chat.send params: x");
    expect(error.gatewayError).toEqual({ code: ErrorCodes.INVALID_REQUEST, message: "invalid chat.send params: x" });
  });

  it("details 가 있으면 프레임에 실리고, 없으면 키 자체가 없다", () => {
    expect(invalidRequest("m", { reason: "r" }).gatewayError).toEqual({
      code: ErrorCodes.INVALID_REQUEST,
      message: "m",
      details: { reason: "r" },
    });
    expect("details" in invalidRequest("m").gatewayError).toBe(false);
  });

  it("T-1580 gatewayErrorOf — truthy gatewayError 를 실은 객체만 그 프레임, 나머지는 undefined", () => {
    const thrown = gatewayError(ErrorCodes.FORBIDDEN, "no");
    expect(gatewayErrorOf(thrown)).toBe(thrown.gatewayError);
    const plain = { gatewayError: { code: "X", message: "m" } };
    expect(gatewayErrorOf(plain)).toBe(plain.gatewayError);
    for (const other of [new Error("x"), { gatewayError: undefined }, { gatewayError: 0 }, {}, null, undefined, "s", 1]) {
      expect(gatewayErrorOf(other)).toBeUndefined();
    }
  });

  it("T-1729 G1 configWriteRefused 는 CONFIG_WRITE_REFUSED 프레임에 사유 문장을 싣고 cause 를 그대로 지킨다", () => {
    const cause = new Error("underlying");
    const error = configWriteRefused("m", cause);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe("m");
    expect(gatewayErrorOf(error)).toEqual({ code: ErrorCodes.CONFIG_WRITE_REFUSED, message: "m" });
    expect("details" in error.gatewayError).toBe(false);
    expect(error.cause).toBe(cause);
  });

  it("gatewayError 는 넘긴 코드를 그대로 쓴다", () => {
    expect(gatewayError(ErrorCodes.FORBIDDEN, "no").gatewayError.code).toBe(ErrorCodes.FORBIDDEN);
  });
});

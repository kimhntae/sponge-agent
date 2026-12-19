import { describe, expect, it } from "vitest";
import { ProviderConnectionError } from "../../../src/contracts/providers/connection-failure.js";

describe("ProviderConnectionError (T-1982)", () => {
  it("P1 준 글을 그대로 담은 Error 이고 name 이 클래스 이름과 같다", () => {
    const error = new ProviderConnectionError("문구");
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe("문구");
    expect(error.name).toBe("ProviderConnectionError");
  });
});

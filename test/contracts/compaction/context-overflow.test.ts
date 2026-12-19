import { describe, expect, it } from "vitest";
import { ContextOverflowError } from "../../../src/contracts/compaction/context-overflow.js";

describe("ContextOverflowError (T-1517 C1)", () => {
  it("이름·메시지를 그대로 가진 Error 다", () => {
    const err = new ContextOverflowError("m");
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(ContextOverflowError);
    expect(err.name).toBe("ContextOverflowError");
    expect(err.message).toBe("m");
  });
});

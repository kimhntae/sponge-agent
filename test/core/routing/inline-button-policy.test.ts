import { describe, it, expect } from "vitest";
import {
  allowsInlineButtons,
  DEFAULT_INLINE_BUTTON_POLICY,
  type InlineButtonPolicy,
} from "../../../src/core/routing/inline-button-policy.js";

describe("allowsInlineButtons", () => {
  it("U-01: on 은 버튼을 허용한다", () => {
    expect(allowsInlineButtons("on")).toBe(true);
  });

  it("U-04: off 는 허용하지 않는다", () => {
    // "버튼이 싫다"가 아니라 "인터랙티브 UI를 쓰지 않겠다"는 선언으로 해석한다.
    expect(allowsInlineButtons("off")).toBe(false);
  });

  it("U-05: on 이 아닌 값은 차단한다 (fail-closed)", () => {
    // 옛 값 dm·all 은 경계(parseInlineButtons)에서 on 으로 바뀌어 들어온다 — 여기 그대로 닿으면 닫힌다.
    for (const bogus of ["bogus", "", "ON", "dm", "all", null, undefined, 42]) {
      expect(allowsInlineButtons(bogus as unknown as InlineButtonPolicy)).toBe(false);
    }
  });

  it("U-06: 기본값은 on", () => {
    expect(DEFAULT_INLINE_BUTTON_POLICY).toBe("on");
  });

  it("U-08: 어떤 입력에도 던지지 않는다", () => {
    for (const p of ["on", "off", "x", null, undefined]) {
      expect(() => allowsInlineButtons(p as unknown as InlineButtonPolicy)).not.toThrow();
    }
  });
});

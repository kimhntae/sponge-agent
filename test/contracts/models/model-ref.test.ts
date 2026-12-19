/**
 * models 섹션 입력 스키마 (T-320) — fallbacks 는 문자열도 받는다. primary·aliases 는 T-557 에서 은퇴, T-559 에서 스키마에서 빠졌다.
 */
import { describe, expect, it } from "vitest";
import { parseModelSelection } from "../../../src/contracts/models/model-ref.js";

const paths = (input: unknown) => {
  const parsed = parseModelSelection(input);
  return parsed.ok ? [] : parsed.issues.map((i) => i.path);
};

describe("parseModelSelection", () => {
  it("C3 fallbacks 에 문자열과 객체를 섞어 받는다", () => {
    expect(
      parseModelSelection({ fallbacks: ["openai:gpt-5", { provider: "google", model: "gemini-3" }] }).ok,
    ).toBe(true);
  });

  it("C4 형식 위반은 칸 경로로 보고한다", () => {
    expect(paths({ fallbacks: 42 }).some((p) => p.startsWith("/fallbacks"))).toBe(true);
    expect(paths({ fallbacks: [null] }).some((p) => p.startsWith("/fallbacks/0"))).toBe(true);
  });

  it("T559-M 은퇴한 primary·aliases 가 남아 있어도 섹션은 위반이 아니고, 결과에 실리지 않는다", () => {
    const parsed = parseModelSelection({ primary: 42, aliases: "x", fallbacks: ["a:b"] });
    expect(parsed.ok).toBe(true);
    expect(parsed.ok && parsed.value.fallbacks).toEqual(["a:b"]);
  });

  it("C2 T-557 fallbacks 는 계속 검증한다", () => {
    expect(parseModelSelection({ fallbacks: 42 }).ok).toBe(false);
    expect(parseModelSelection({ fallbacks: [1] }).ok).toBe(false);
  });
});

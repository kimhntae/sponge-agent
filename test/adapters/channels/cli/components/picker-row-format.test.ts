/** T-2377 A4~A6 — the words of a built-in row and of the line under the list. */
import { describe, expect, it } from "vitest";
import {
  builtinDescription,
  missingDetail,
} from "../../../../../src/adapters/channels/cli/components/picker-row-format.js";
import { cliText } from "../../../../../src/adapters/channels/cli/cli-text.js";

describe("내장 스킬 행의 문구 (T-2377)", () => {
  it("T-2377 A4 카탈로그 문구, 없으면 설명 첫 줄, 둘 다 없으면 빈 문자열", () => {
    expect(builtinDescription("weather", { weather: "날씨" }, "english")).toBe("날씨");
    expect(builtinDescription("mine", { weather: "날씨" }, "첫 줄\n둘째 줄")).toBe("첫 줄");
    expect(builtinDescription("mine", {}, undefined)).toBe("");
  });

  it.each(["constructor", "toString", "__proto__", "hasOwnProperty"])("T-2377 A5 이름이 %s 여도 설명을 쓴다", (name) => {
    expect(builtinDescription(name, cliText("ko").skillPicker.builtinDescriptions, "설명")).toBe("설명");
  });

  it("T-2377 A6 사유 문장은 없는 실행 파일·환경 변수를 전부 적는다", () => {
    const detail = (locale: "ko" | "en", bins: string[], envs: string[]) =>
      missingDetail("notion", { bins, envs }, cliText(locale).skillPicker);
    expect(detail("ko", [], ["A", "B", "C"])).toBe("notion — 설정 필요: 환경 변수 A, B, C 가 없어 지금은 쓰이지 않습니다.");
    expect(detail("ko", ["gh"], [])).toBe("notion — 설정 필요: 실행 파일 gh 가 없어 지금은 쓰이지 않습니다.");
    expect(detail("ko", ["gh"], ["GH_TOKEN"])).toBe("notion — 설정 필요: 실행 파일 gh, 환경 변수 GH_TOKEN 가 없어 지금은 쓰이지 않습니다.");
    expect(detail("en", [], ["A", "B", "C"])).toBe("notion — missing env var A, B, C (not used for now)");
    expect(detail("en", ["gh"], [])).toBe("notion — missing program gh (not used for now)");
    expect(detail("en", ["gh"], ["GH_TOKEN"])).toBe("notion — missing program gh, env var GH_TOKEN (not used for now)");
  });
});

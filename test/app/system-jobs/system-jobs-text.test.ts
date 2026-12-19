import { describe, expect, it } from "vitest";
import { FAILURE_REASON_MAX_CHARS, systemJobText } from "../../../src/app/system-jobs/system-jobs-text.js";

describe("systemJobText.failureAlert (T-179 D5)", () => {
  it("C11 프로젝트형은 프로젝트 이름·작업 id·연속 횟수·사유와 '자동으로 다시 시도'를 담는다", () => {
    const ko = systemJobText("ko").failureAlert("distill", "work", 3, "timeout");
    expect(ko).toContain("work");
    expect(ko).toContain('"distill"');
    expect(ko).toContain("3번 연속 실패");
    expect(ko).toContain("timeout");
    expect(ko).toContain("자동으로 다시 시도");
    expect(ko).not.toContain("전역");

    const en = systemJobText("en").failureAlert("distill", "work", 3, "timeout");
    expect(en).toContain("project work");
    expect(en).toContain('"distill"');
    expect(en).toContain("3 times in a row");
    expect(en).toContain("timeout");
    expect(en).toContain("retries on its own");
    expect(en).not.toMatch(/[가-힣]/);
  });

  it("C11 전역형은 프로젝트 이름 대신 '전역'(global)을 쓴다", () => {
    const ko = systemJobText("ko").failureAlert("retention", undefined, 3, "EACCES");
    expect(ko).toContain("전역 시스템 작업");
    expect(ko).toContain('"retention"');
    expect(ko).toContain("자동으로 다시 시도");
    const en = systemJobText("en").failureAlert("retention", undefined, 3, "EACCES");
    expect(en).toContain("global system job");
    expect(en).toContain("retries on its own");
  });

  it("C11 사유가 없으면 '알 수 없음'(unknown)", () => {
    expect(systemJobText("ko").failureAlert("distill", "work", 3, undefined)).toContain("알 수 없음");
    expect(systemJobText("en").failureAlert("distill", "work", 3, undefined)).toContain("unknown");
  });

  it("C11 300자·개행이 섞인 사유는 한 줄로 펴고 200자 안으로 자른다 — ko·en", () => {
    const reason = `${"x".repeat(150)}\n  at stack line\n${"y".repeat(150)}`;
    for (const locale of ["ko", "en"] as const) {
      const line = systemJobText(locale).failureAlert("distill", "work", 3, reason);
      expect(line).not.toContain("\n");
      const shown = line.slice(line.indexOf("x"), line.indexOf(")", line.indexOf("x")));
      expect(shown.length).toBeLessThanOrEqual(FAILURE_REASON_MAX_CHARS);
      expect(shown.startsWith("x".repeat(150))).toBe(true);
    }
    expect(FAILURE_REASON_MAX_CHARS).toBe(200);
  });
});

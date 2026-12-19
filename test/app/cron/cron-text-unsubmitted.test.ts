// T-1549 — the owner notice for a schedule that could not start several times in a row, in both languages.
import { describe, expect, it } from "vitest";
import { cronText } from "../../../src/app/cron/cron-text.js";

describe("cronText — 연속 미제출 알림 (T-1549)", () => {
  it.each(["ko", "en"] as const)("T-1549 C1 %s 문구는 프로젝트·이름·횟수·사유를 모두 싣는다", (locale) => {
    const copy = cronText(locale);
    const text = copy.unsubmittedAlert("daily", "브리핑", 3, "boom");
    for (const part of ["daily", "브리핑", "3", "boom"]) expect(text).toContain(part);
    expect(copy.unsubmittedBusyReason.trim()).not.toBe("");
    if (locale === "en") {
      expect(text.replace("브리핑", "")).not.toMatch(/[가-힣]/);
      expect(copy.unsubmittedBusyReason).not.toMatch(/[가-힣]/);
    }
  });
});

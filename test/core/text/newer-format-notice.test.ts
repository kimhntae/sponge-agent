/** T-1760 — Gateway 기동 알림과 CLI 세 자리가 같은 문장을 쓴다. 문구 자체는 `gateway-text.test.ts` 가 지킨다. */
import { describe, expect, it } from "vitest";
import { gatewayText } from "../../../src/entrypoints/gateway/gateway-text.js";
import { spongeText } from "../../../src/entrypoints/sponge/sponge-text.js";
import { newerFormatFilesText, type NewerFormatTextFile } from "../../../src/core/text/newer-format-notice.js";

describe("newerFormatFilesText (T-1760)", () => {
  it("T-1760 TX-1 세 묶음과 승인 기록 — Gateway·gateway status·doctor 의 문장이 글자까지 같다", () => {
    const files: NewerFormatTextFile[] = [
      { path: "/s/older.json", newer: { kind: "older" } },
      { path: "/s/skill-approvals.json", newer: { kind: "version" }, consequence: "project_skills_off" },
      { path: "/s/fields.json", newer: { kind: "fields" } },
      "/s/plain.json",
    ];
    for (const locale of ["ko", "en"] as const) {
      const expected = gatewayText(locale).newerFormatFiles(files);
      expect(expected.split("\n\n")).toHaveLength(3);
      expect(newerFormatFilesText(locale, files)).toBe(expected);
      expect(spongeText(locale).gateway.status.newerFormatFiles(files)).toBe(expected);
      expect(spongeText(locale).doctor.newerFormatFiles(files)).toBe(expected);
    }
  });
});

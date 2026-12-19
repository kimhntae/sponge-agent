/**
 * X5 — Readability 가 던지면 DOM 변환으로 내려가고 그 이유를 결과에 남긴다.
 * `vi.mock` 이 모듈 레지스트리를 바꾸므로 이 파일만 따로 둔다.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@mozilla/readability", () => ({
  Readability: class {
    parse(): never {
      throw new Error("readability exploded");
    }
  },
}));

import { extractHtml } from "../../../../src/adapters/tools/web/fetch-utils.js";

describe("X5 Readability 오류", () => {
  it("X5 readability-error, 오류 메시지 보존, DOM 변환으로 본문이 비지 않는다", async () => {
    const html = "<html><head><title>T</title></head><body><h1>Heading</h1><p>Body text here.</p></body></html>";
    const result = await extractHtml({ html, url: "https://example.com/", extractMode: "markdown", readability: true });
    expect(result.extractor).toBe("dom");
    expect(result.skipped).toBe("readability-error");
    expect(result.readabilityError).toBe("readability exploded");
    expect(result.title).toBe("T");
    expect(result.text).toContain("# Heading");
    expect(result.text).toContain("Body text here.");
  });
});

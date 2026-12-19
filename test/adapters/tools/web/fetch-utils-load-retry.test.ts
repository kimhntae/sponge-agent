/**
 * L1 — DOM 라이브러리 불러오기가 한 번 실패해도 그 실패가 다음 호출에 남지 않는다.
 * 모듈 레지스트리를 바꾸므로(`vi.doMock`) 이 파일만 따로 돈다.
 *
 * 한계: vitest 의 모듈 mock 으로 실패를 흉내 낸다. Node 로더 자체의 의미론(해석에 실패한 import 는
 * 보관하지 않고 다음 import 가 다시 찾는다)은 재현하지 않는다.
 */
import { describe, expect, it, vi } from "vitest";

const html = "<html><head><title>T</title></head><body><article><h1>Heading</h1><p>Body text here, long enough.</p></article></body></html>";

describe("L1 DOM 라이브러리 불러오기 재시도", () => {
  it("L1 첫 호출의 불러오기 실패가 드러나고, 다음 호출은 정상 추출한다", async () => {
    let attempts = 0;
    vi.doMock("linkedom", async (importOriginal) => {
      attempts += 1;
      if (attempts === 1) throw new Error("linkedom unavailable");
      return importOriginal();
    });
    const { extractHtml } = await import("../../../../src/adapters/tools/web/fetch-utils.js");

    await expect(extractHtml({ html, url: "https://example.com/", extractMode: "markdown", readability: true })).rejects.toThrow();

    const result = await extractHtml({ html, url: "https://example.com/", extractMode: "markdown", readability: true });
    expect(result.extractor).toBe("readability");
    expect(result.text).toContain("Body text here");
    vi.doUnmock("linkedom");
  });
});

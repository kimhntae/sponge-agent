/**
 * `Page.getLayoutMetrics` 파서 — 화면 찍기가 모델에게 줄 그림의 자리(보이는 부분, CSS 픽셀)를 읽는다 (T-1481).
 */
import { describe, expect, it } from "vitest";
import { parseLayoutMetrics } from "../../../src/contracts/browser/cdp-results.js";

describe("parseLayoutMetrics", () => {
  it("L1 cssVisualViewport 의 네 칸을 읽는다", () => {
    const viewport = { pageX: 0, pageY: 40, clientWidth: 1280, clientHeight: 720 };
    const parsed = parseLayoutMetrics({ cssVisualViewport: { ...viewport, scale: 1 }, cssLayoutViewport: {} });
    expect(parsed.ok && parsed.value.cssVisualViewport).toMatchObject(viewport);
  });

  it.each([[{}], [{ cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: "1280", clientHeight: 720 } }], [{ cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 1280 } }], [null]])(
    "L2 모양이 다르면 거부 — %j",
    (raw) => {
      expect(parseLayoutMetrics(raw).ok).toBe(false);
    },
  );
});

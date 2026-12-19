import { describe, it, expect } from "vitest";
import { PictureToolResult } from "../../../src/contracts/tools/tool-picture.js";

// T-1481 D1 — 그림이 실린 결과는 클래스 인스턴스로만 만들어진다: 바깥 JSON 을 파싱한 값은 그림 결과가 될 수 없다.

describe("PictureToolResult", () => {
  it("글과 그림을 그대로 담는다", () => {
    const pictures = [{ mimeType: "image/jpeg" as const, data: "QQ==" }];
    const result = new PictureToolResult("Saved", pictures);
    expect(result.text).toBe("Saved");
    expect(result.pictures).toEqual(pictures);
  });

  it("JSON 으로 오간 값은 인스턴스가 아니다", () => {
    const roundTrip: unknown = JSON.parse(JSON.stringify(new PictureToolResult("Saved", [{ mimeType: "image/png", data: "QQ==" }])));
    expect(roundTrip instanceof PictureToolResult).toBe(false);
  });
});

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

  it("PN1·PN2 출처를 말하지 않은 그림은 외부 그림이다 (T-2231)", () => {
    const pictures = [{ mimeType: "image/jpeg" as const, data: "QQ==" }];
    expect(new PictureToolResult("Saved", pictures).shownBy).toBe("outside");
    expect(new PictureToolResult("Saved", pictures, undefined, "outside").shownBy).toBe("outside");
    expect(new PictureToolResult("Saved", pictures, undefined, "user").shownBy).toBe("user");
  });

  it("JSON 으로 오간 값은 인스턴스가 아니다", () => {
    const roundTrip: unknown = JSON.parse(JSON.stringify(new PictureToolResult("Saved", [{ mimeType: "image/png", data: "QQ==" }])));
    expect(roundTrip instanceof PictureToolResult).toBe(false);
  });
});

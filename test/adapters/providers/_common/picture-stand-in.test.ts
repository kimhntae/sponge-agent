import { describe, expect, it } from "vitest";
import { pictureStandIn } from "../../../../src/adapters/providers/_common/picture-stand-in.js";

describe("pictureStandIn (T-2232)", () => {
  it.each([
    ["image/jpeg", 300],
    ["image/png", 77],
  ])("S1 %s %i바이트는 종류와 원본 바이트 수로만 적는다", (mimeType, size) => {
    const base64 = Buffer.alloc(size, 7).toString("base64");
    expect(pictureStandIn(mimeType, base64)).toBe(`[${mimeType} picture, ${String(size)} bytes]`);
  });
});

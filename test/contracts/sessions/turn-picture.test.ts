/** T-2394 — 사용자가 붙인 사진의 한도와 종류 판정. Telegram 수신과 `chat.send` 가 이 한 벌을 읽는다. */
import { describe, expect, it } from "vitest";
import { MAX_TURN_PICTURE_BYTES, MAX_TURN_PICTURES, pictureTypeOf } from "../../../src/contracts/sessions/turn-picture.js";
import { jpeg, png } from "../../helpers/photo-bytes.js";

describe("사용자 사진의 한도와 종류 (T-2394)", () => {
  it("C1 한 번에 10장, 한 장 5MB", () => {
    expect(MAX_TURN_PICTURES).toBe(10);
    expect(MAX_TURN_PICTURE_BYTES).toBe(5_242_880);
  });

  it.each([
    ["jpeg", jpeg("a"), "image/jpeg"],
    ["png", png("a"), "image/png"],
    ["gif", Buffer.from("GIF89a.."), undefined],
    ["webp", Buffer.from("RIFF\0\0\0\0WEBPVP8 "), undefined],
    ["빈 바이트", Buffer.alloc(0), undefined],
    ["PNG 머리의 앞 7바이트", png("").subarray(0, 7), undefined],
  ])("C2 %s 는 첫 바이트로 판정한다", (_label, bytes, type) => {
    expect(pictureTypeOf(bytes)).toBe(type);
    expect(pictureTypeOf(new Uint8Array(bytes))).toBe(type);
  });
});

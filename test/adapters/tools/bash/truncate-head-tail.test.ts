/**
 * 상시 셸 출력 자르기 (T-585) — head/tail 을 바이트 기준으로, 문자 경계에서 자르고
 * 표식의 N 은 실제로 잘린 바이트 수다.
 */
import { describe, expect, it } from "vitest";
import { truncateHeadTail, truncationMarker } from "../../../../src/adapters/tools/bash/shared.js";

describe("truncateHeadTail", () => {
  it("상한 이하면 그대로 돌려준다", () => {
    expect(truncateHeadTail("abcdef", 6)).toBe("abcdef");
    expect(truncateHeadTail("가나", 6)).toBe("가나");
  });

  it("ASCII: 앞뒤 절반씩 남기고 N 은 잘린 바이트", () => {
    expect(truncateHeadTail("0123456789", 6)).toBe(`012${truncationMarker(4)}789`);
  });

  it("멀티바이트: 문자 수가 아니라 바이트로 자르고 N 이 실제 잘린 바이트와 같다", () => {
    const s = "가나다라마바사아"; // 24 bytes
    const out = truncateHeadTail(s, 12);
    expect(out).toBe(`가나${truncationMarker(12)}사아`);
    const [head, tail] = out.split(truncationMarker(12));
    expect(Buffer.byteLength(head ?? "") + Buffer.byteLength(tail ?? "") + 12).toBe(24);
  });

  it("문자 가운데서 자르지 않는다 — 걸친 문자는 버리고 그 바이트도 N 에 센다", () => {
    const s = "ab😀cd😀ef"; // 2+4+2+4+2 = 14 bytes
    const out = truncateHeadTail(s, 7); // half = 3
    expect(out).not.toContain("�");
    expect(out).toBe(`ab${truncationMarker(10)}ef`);
  });
});

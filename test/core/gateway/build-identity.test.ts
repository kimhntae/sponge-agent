/**
 * 빌드 식별의 모양과 "같은 빌드" 판정 (T-1734) — design §5 BI-1~7.
 */
import { describe, expect, it } from "vitest";
import { formatBuildIdentity, isSameBuild } from "../../../src/core/gateway/build-identity.js";

describe("formatBuildIdentity", () => {
  it("BI-1 커밋이 없으면(배포판) 패키지 버전 그대로", () => {
    expect(formatBuildIdentity({ version: "0.3.0" })).toBe("0.3.0");
  });

  it("BI-2 체크아웃의 깨끗한 트리는 버전+커밋", () => {
    expect(formatBuildIdentity({ version: "0.3.0", commit: "0123456789ab" })).toBe("0.3.0+0123456789ab");
  });

  it("BI-3 고친 채면 버전+커밋.지문", () => {
    expect(formatBuildIdentity({ version: "0.3.0", commit: "0123456789ab", fingerprint: "fedcba987654" })).toBe(
      "0.3.0+0123456789ab.fedcba987654",
    );
  });
});

describe("isSameBuild", () => {
  it("BI-4 내 식별을 모르면 비교하지 않는다 — 같다(교체 루프 금지, D3)", () => {
    expect(isSameBuild(undefined, "x")).toBe(true);
    expect(isSameBuild(undefined, undefined)).toBe(true);
  });

  it("BI-5 Gateway 가 식별을 싣지 않았으면 비교하지 않는다 — 같다(번호 판정만, T-1891)", () => {
    expect(isSameBuild("x", undefined)).toBe(true);
  });

  it("BI-8 진리표 — 모르는 쪽이 있을 때만 true, 둘 다 알면 문자열 같음과 정확히 일치", () => {
    const table: [string | undefined, string | undefined, boolean][] = [
      [undefined, undefined, true],
      [undefined, "x", true],
      ["x", undefined, true],
      ["x", "x", true],
      ["x", "y", false],
      ["0.2.0+abc", "0.2.0+abc.f1", false],
    ];
    for (const [local, remote, same] of table) expect(isSameBuild(local, remote)).toBe(same);
  });

  it("BI-6 그 밖은 문자열 비교 — 깨끗한 트리와 고친 채는 다르다", () => {
    expect(isSameBuild("a", "a")).toBe(true);
    expect(isSameBuild("a", "b")).toBe(false);
    expect(isSameBuild("0.3.0+c", "0.3.0+c.f")).toBe(false);
  });

  it("BI-7 순수 함수 — 얼린 입력에 두 번 불러도 결과가 같고 입력이 그대로다", () => {
    const parts = Object.freeze({ version: "1.0.0", commit: "aaaaaaaaaaaa", fingerprint: "bbbbbbbbbbbb" });
    expect(formatBuildIdentity(parts)).toBe(formatBuildIdentity(parts));
    expect(parts).toEqual({ version: "1.0.0", commit: "aaaaaaaaaaaa", fingerprint: "bbbbbbbbbbbb" });
    expect(isSameBuild("a", "b")).toBe(isSameBuild("a", "b"));
  });
});

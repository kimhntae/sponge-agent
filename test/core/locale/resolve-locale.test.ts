import { describe, expect, it } from "vitest";
import { localeFromOsTag, resolveLocale } from "../../../src/core/locale/resolve-locale.js";
import { RESPONSE_LANGUAGE } from "../../../src/core/projects/response-language.js";

describe("localeFromOsTag — OS 로캘 태그에서 표시 언어를 고른다", () => {
  it.each(["ko", "ko_KR", "ko-KR", "ko_KR.UTF-8", "ko_KR.eucKR", "KO_kr", "ko_KP"])("L-01 %s → ko", (tag) => {
    expect(localeFromOsTag(tag)).toBe("ko");
  });

  // 지역이 KR 이어도 언어가 ko 가 아니면 en 이다. kok(콘칸어)는 ko 가 아니다.
  it.each(["en_US.UTF-8", "en_KR", "en-KR", "ja_JP.UTF-8", "kok_IN", "C", "POSIX", "C.UTF-8"])(
    "L-02 %s → en",
    (tag) => {
      expect(localeFromOsTag(tag)).toBe("en");
    },
  );

  it.each([undefined, "", "   "])("L-03 태그가 없으면(%j) en", (tag) => {
    expect(localeFromOsTag(tag)).toBe("en");
  });
});

describe("resolveLocale", () => {
  it("L-04 설정값이 OS 를 이기고, 없으면 OS 태그로 정한다", () => {
    expect(resolveLocale("en", "ko_KR")).toBe("en");
    expect(resolveLocale("ko", "en_US")).toBe("ko");
    expect(resolveLocale(undefined, "ko_KR")).toBe("ko");
    expect(resolveLocale(undefined, undefined)).toBe("en");
  });
});

describe("OS 태그 판정이 레지스트리에서 나온 뒤에도 같다 (run 20261018_locale-resources)", () => {
  it("LR-04 응답 언어 줄의 언어 이름 — ko → Korean, en → English", () => {
    expect(RESPONSE_LANGUAGE.ko).toBe("Korean");
    expect(RESPONSE_LANGUAGE.en).toBe("English");
  });
});

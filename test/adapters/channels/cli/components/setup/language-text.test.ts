import { describe, expect, it } from "vitest";
import {
  LANGUAGE_OPTIONS,
  languageStepText,
} from "../../../../../../src/adapters/channels/cli/components/setup/language-text.js";
import { LOCALE_CODES } from "../../../../../../src/contracts/config/locale.js";
import { CATALOGS } from "../../../../../../src/contracts/copy/catalogs.js";

const HANGUL = /[가-힣]/;

describe("언어 단계 문구 — ko·en 두 벌", () => {
  it("T-01 두 언어의 키가 같고 빈 문구가 없다", () => {
    const ko = languageStepText("ko");
    const en = languageStepText("en");
    expect(Object.keys(en).sort()).toEqual(Object.keys(ko).sort());
    for (const value of [...Object.values(ko), ...Object.values(en)]) {
      expect(typeof value).toBe("string");
      expect(value.trim()).not.toBe("");
    }
  });

  it("T-02 안내 줄이 언어마다 다르다 — ko 는 한글, en 은 한글 없음", () => {
    const ko = languageStepText("ko");
    const en = languageStepText("en");
    expect(ko).not.toBe(en);
    expect(ko.hint).not.toBe(en.hint);
    expect(HANGUL.test(ko.hint)).toBe(true);
    for (const value of Object.values(en)) expect(HANGUL.test(value)).toBe(false);
  });

  it("T-03 선택지는 화면 언어와 무관하게 자기 언어로 적힌다", () => {
    expect(LANGUAGE_OPTIONS).toEqual([
      { locale: "en", label: "English" },
      { locale: "ko", label: "한국어" },
    ]);
  });

  it("LR-13 선택지는 레지스트리 순서이고 라벨은 각 언어 카탈로그의 selfName 이다", () => {
    expect(LANGUAGE_OPTIONS.map((o) => o.locale)).toEqual(["en", "ko"]);
    expect(LANGUAGE_OPTIONS.map((o) => o.locale)).toEqual([...LOCALE_CODES]);
    expect(LANGUAGE_OPTIONS.map((o) => o.label)).toEqual(["English", "한국어"]);
    expect(LANGUAGE_OPTIONS.map((o) => o.label)).toEqual(LOCALE_CODES.map((code) => CATALOGS[code].language.selfName));
  });
});

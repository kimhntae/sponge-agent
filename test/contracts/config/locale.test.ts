import { describe, expect, it } from "vitest";
import { Value } from "@sinclair/typebox/value";
import {
  FALLBACK_LOCALE,
  LOCALE_CODES,
  LOCALES,
  LocaleSchema,
  mapLocales,
  parseLanguageConfig,
} from "../../../src/contracts/config/locale.js";

describe("parseLanguageConfig — 설정의 language 를 경계에서 검증한다", () => {
  it("C-01 en·ko 는 그대로 돌려준다", () => {
    expect(parseLanguageConfig({ language: "ko" })).toBe("ko");
    expect(parseLanguageConfig({ language: "en" })).toBe("en");
  });

  it("C-02 없으면 undefined", () => {
    expect(parseLanguageConfig({})).toBeUndefined();
    expect(parseLanguageConfig({ language: undefined })).toBeUndefined();
  });

  it.each(["fr", "KO", "ko-KR", "ko_KR", "", " ko", 1, true, null, ["ko"], { value: "ko" }])(
    "C-03 틀린 값·모양(%j)은 undefined 이고 예외가 없다",
    (language) => {
      expect(parseLanguageConfig({ language })).toBeUndefined();
    },
  );

  it("C-04 다른 키의 모양에 영향받지 않는다", () => {
    expect(parseLanguageConfig({ gateway: { port: "not-a-number" }, language: "ko", unknownKey: 1 })).toBe("ko");
  });
});

describe("언어 레지스트리 — 언어 목록은 LOCALES 하나에서 나온다 (run 20261018_locale-resources)", () => {
  it("LR-01 LOCALE_CODES 는 LOCALES 의 키와 같고 LocaleSchema 는 그 값만 받는다", () => {
    expect([...LOCALE_CODES]).toEqual(Object.keys(LOCALES));
    for (const code of LOCALE_CODES) expect(Value.Check(LocaleSchema, code)).toBe(true);
    for (const bad of ["fr", "", "KO", null, undefined, 1]) expect(Value.Check(LocaleSchema, bad)).toBe(false);
  });

  it("LR-02 FALLBACK_LOCALE 는 en 이고 레지스트리에 있다", () => {
    expect(FALLBACK_LOCALE).toBe("en");
    expect(LOCALE_CODES).toContain(FALLBACK_LOCALE);
  });

  it("LR-01 mapLocales 는 모든 언어를 선언 순서로 채운다", () => {
    const table = mapLocales((code) => `<${code}>`);
    expect(Object.keys(table)).toEqual([...LOCALE_CODES]);
    for (const code of LOCALE_CODES) expect(table[code]).toBe(`<${code}>`);
  });
});

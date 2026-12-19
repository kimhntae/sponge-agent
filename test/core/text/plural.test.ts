/**
 * 복수형 고르기 — CLDR 범주(`Intl.PluralRules`)로 고르고, 언어는 자기 범주만 갖는다 (run 20261018_locale-resources, LR-29).
 */
import { describe, expect, it } from "vitest";
import { fillPlural, pluralTemplate } from "../../../src/core/text/plural.js";

describe("pluralTemplate / fillPlural", () => {
  const en = { one: "{{n}} day", other: "{{n}} days" };
  const ko = { other: "{{n}}일" };

  it("LR-29a en — 1 은 one, 0·2·21 은 other", () => {
    expect(pluralTemplate("en", en, 1)).toBe(en.one);
    for (const n of [0, 2, 21]) expect(pluralTemplate("en", en, n), String(n)).toBe(en.other);
    expect(fillPlural("en", en, 1, { n: 1 })).toBe("1 day");
    expect(fillPlural("en", en, 21, { n: 21 })).toBe("21 days");
  });

  it("LR-29b ko — 어떤 수든 other 하나", () => {
    for (const n of [0, 1, 2, 21]) expect(fillPlural("ko", ko, n, { n }), String(n)).toBe(`${n}일`);
  });

  it("그 언어가 쓰는 범주가 객체에 없으면 other 로 간다", () => {
    expect(pluralTemplate("en", { other: "x" }, 1)).toBe("x");
  });
});

import { describe, expect, it } from "vitest";
import { xmlEscape } from "../../../src/core/text/xml-escape.js";

describe("xmlEscape", () => {
  it("X1 태그·엔티티·따옴표를 엔티티로 바꾼다 — 스킬 목록이 내던 것과 같은 글자다", () => {
    expect(xmlEscape("a<b>&\"c'")).toBe("a&lt;b&gt;&amp;&quot;c&apos;");
    // `&`를 먼저 바꾼다 — 뒤에 만든 엔티티의 `&`가 다시 바뀌지 않는다.
    expect(xmlEscape("&lt;")).toBe("&amp;lt;");
    expect(xmlEscape("바뀔 것이 없는 글")).toBe("바뀔 것이 없는 글");
  });
});

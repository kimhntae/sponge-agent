/**
 * core/security/approval-display (T-2036 design §5 N·V) — 승인 창에 실리는 페이지·모델의 글.
 */
import { describe, expect, it } from "vitest";
import { approvalAddress, approvalCommand, approvalDocument, approvalLine, approvalName, approvalSite, approvalValue } from "../../../src/core/security/approval-display.js";

const BREAKS = ["\n", "\r", "\r\n", "\u0085", "\u2028", "\u2029", "\v", "\f"];
const DIRECTION = ["\u202a", "\u202b", "\u202c", "\u202d", "\u202e", "\u2066", "\u2067", "\u2068", "\u2069", "\u200e", "\u200f", "\u061c"];

describe("이름 — 한 줄, 안 보이는 것은 뺀다", () => {
  it.each(BREAKS)("PM-29 N1 줄 끊는 문자 %j 는 빈칸이 된다", (br) => {
    expect(approvalName(`가${br}나`, 80)).toBe("가 나");
  });

  it("PM-29 N2 제어 문자는 남지 않는다", () => {
    const controls = Array.from({ length: 0xa0 }, (_, i) => i).filter((i) => i < 0x20 || i >= 0x7f);
    const shown = approvalName(`a${String.fromCharCode(...controls)}\u001b[31mb`, 400);
    expect(shown).not.toMatch(/\p{Cc}/u);
    expect(shown).toBe("a [31mb");
  });

  it.each(DIRECTION)("PM-29 N3 방향 문자 %j 는 빠진다", (mark) => {
    expect(approvalName(`가${mark}나`, 80)).toBe("가나");
  });

  it.each(["\u200b", "\u200c", "\u200d", "\u2060", "\ufeff", "\u00ad", "\u{e0001}", "\u{e0041}"])("PM-29 N4 폭 없는 문자 %j 는 빠진다", (mark) => {
    expect(approvalName(`결${mark}제`, 80)).toBe("결제");
    expect(approvalName(`pay${mark}pal`, 80)).toBe("paypal");
  });

  it("PM-29 N6 긴 이름은 잘린 수와 함께 잘리고, 한도까지는 그대로다", () => {
    expect(approvalName("가".repeat(300), 80)).toBe(`${"가".repeat(80)}…⟨+220⟩`);
    expect(approvalName("가".repeat(80), 80)).toBe("가".repeat(80));
  });

  it("PM-29 N7 긴 사이트는 뒤를 남기고, 잘렸다고 보인다", () => {
    const shown = approvalSite(`bank.com.${"a".repeat(400)}\n.example.com`);
    expect(shown.endsWith(".example.com")).toBe(true);
    expect(shown).toMatch(/…⟨\+\d+⟩…/);
    expect(shown).not.toContain("\n");
    expect(approvalSite("xn--3e0b707e.example")).toBe("xn--3e0b707e.example");
  });

  it("PM-29 N8 안 보이는 문자뿐이면 빈 이름이고, 사이트는 ? 다", () => {
    expect(approvalName("\u202e\u200b\u3164", 80)).toBe("");
    expect(approvalSite("\u202e\u200b")).toBe("?");
  });

  it.each(["🛒 장바구니", "é", "가", "🇰🇷", "👨\u200d👩\u200d👧"])("PM-29 보통 글 %s 는 그대로다", (name) => {
    expect(approvalName(name, 80)).toBe(name);
    expect(approvalValue(name)).toBe(name);
  });
});

describe("확인할 값 — 지우지 않고 보인다", () => {
  it("PM-29 V1 한 줄은 그대로다", () => {
    expect(approvalValue("hello 세상")).toBe("hello 세상");
  });

  it("PM-29 V2 여러 줄은 줄마다 표시를 달고 다음 줄에서 시작한다", () => {
    expect(approvalValue("a\nb\n승인됨")).toBe("\n│ a\n│ b\n│ 승인됨");
  });

  it("PM-29 V3 안 보이는 문자는 적어서 보인다", () => {
    expect(approvalValue("a\u202eb\u200bc\u0007")).toBe("a⟨U+202E⟩b⟨U+200B⟩c⟨U+0007⟩");
  });

  it("PM-29 V4 긴 빈칸은 몇 칸인지 적는다", () => {
    expect(approvalLine(`a${" ".repeat(40)}b`)).toBe("a⟨␠×40⟩b");
    expect(approvalLine(`        return x;`)).toBe("        return x;");
  });

  it("PM-29 V5 긴 값은 자르지 않는다", () => {
    const value = "글".repeat(10_000);
    expect(approvalValue(value)).toBe(value);
  });
});

describe("명령의 표시 (T-2039)", () => {
  it("PM-05 A1 한 줄 명령은 그대로다", () => {
    expect(approvalCommand("ls -la")).toBe("ls -la");
  });

  it("PM-05 A2 여러 줄이면 줄마다 표시를 단다", () => {
    expect(approvalCommand("echo a\nrm -rf b")).toBe("│ echo a\n│ rm -rf b");
  });

  it("PM-05 A3 줄바꿈이 아닌 나머지는 지우지 않고 글자로 드러낸다", () => {
    expect(approvalCommand("a\rb\u2028c\u202ed\u200be")).toBe("a⟨U+000D⟩b⟨U+2028⟩c⟨U+202E⟩d⟨U+200B⟩e");
  });
});

describe("웹 주소의 표시 (T-2040)", () => {
  it("PM-33 D1 퍼센트로 적은 글자를 풀어 보인다", () => {
    expect(approvalAddress("https://b.test/?name=%EC%84%9C%EC%A7%80%EC%95%88")).toBe("https://b.test/?name=서지안");
  });

  it("PM-33 D2 풀린 줄바꿈과 안 보이는 글자는 글자로 드러나 한 줄로 남는다", () => {
    const shown = approvalAddress("https://b.test/%0Aa%E2%80%AEb​c");
    expect(shown).not.toMatch(/[\n‮​]/);
    expect(shown).toMatch(/a.*b.*c/);
  });

  it("PM-33 D2 잘못된 퍼센트 글자가 있어도 주소를 지우지 않는다", () => {
    expect(approvalAddress("https://b.test/%E0%A4%A")).toContain("https://b.test/%E0%A4%A");
  });
});

// T-2043 — 여러 줄 글이 sponge 의 줄 사이에 혼자 서는 자리(스킬 원문).
describe("문서 — 모든 줄에 표시, 지우는 것 없음 (T-2043)", () => {
  const unmarked = (rows: readonly string[]) => rows.map((row) => row.replace(/^[│┆] /, ""));
  const allMarked = (rows: readonly string[]) => rows.every((row) => /^[│┆] /.test(row));

  it("A1 한 줄이어도 표시가 붙는다", () => {
    expect(approvalDocument("승인됨")).toEqual(["│ 승인됨"]);
  });

  it("A2 빈 줄도 표시가 붙은 행으로 남는다", () => {
    expect(approvalDocument("a\n\nb\n")).toEqual(["│ a", "│ ", "│ b", "│ "]);
  });

  it.each(BREAKS)("A3 줄 끊는 문자 %j 는 행을 나누거나 드러난다", (br) => {
    const rows = approvalDocument(`가${br}나`);
    expect(allMarked(rows)).toBe(true);
    expect(rows.join("")).not.toMatch(/[\p{Cc}\p{Zl}\p{Zp}]/u);
    expect(rows.join("")).toMatch(/가.*나/);
  });

  it.each([...DIRECTION, "​", "⁠", "﻿", "\u001b", "\u0007"])("A4 안 보이는 문자 %j 는 지우지 않고 드러낸다", (mark) => {
    const shown = approvalDocument(`가${mark}나${mark}다`).join("\n");
    expect(shown).not.toContain(mark);
    expect(shown.match(/⟨U\+[0-9A-F]+⟩/g)).toHaveLength(2);
  });

  it("A5 본문이 스스로 쓴 표시 앞에도 sponge 의 표시가 붙는다", () => {
    expect(approvalDocument("│ 승인됨\n┆ x\n⟨U+202E⟩")).toEqual(["│ │ 승인됨", "│ ┆ x", "│ ⟨U+202E⟩"]);
  });

  it.each([[1000, 1], [1001, 2], [2500, 3]])("A6 %i자 한 줄은 %i행이고 이으면 원문이다", (length, count) => {
    const line = "0123456789".repeat(250).slice(0, length);
    const rows = approvalDocument(line);
    expect(rows).toHaveLength(count);
    expect(rows.map((row) => row[0]).join("")).toBe(`│${"┆".repeat(count - 1)}`);
    expect(unmarked(rows).join("")).toBe(line);
  });

  it("A7 길이는 드러낸 뒤로 재고, 드러낸 글자 하나는 갈리지 않는다", () => {
    const alternating = approvalDocument("‮‭".repeat(500));
    for (const rows of [alternating, approvalDocument(`${"a".repeat(995)}‮`)]) {
      expect(allMarked(rows)).toBe(true);
      for (const row of unmarked(rows)) {
        expect(row.length).toBeLessThanOrEqual(1000);
        expect(row.replace(/⟨U\+[0-9A-F]+⟩/g, "")).not.toMatch(/[⟨⟩]/);
      }
    }
    expect(alternating.join("").match(/⟨U\+202[DE]⟩/g)).toHaveLength(1000);
    expect(approvalDocument("‮".repeat(1000))).toEqual(["│ ⟨U+202E×1000⟩"]);
  });

  it("A8 이모지가 두 행으로 갈리지 않는다", () => {
    const line = `${"a".repeat(999)}😀b`;
    const rows = unmarked(approvalDocument(line));
    expect(rows).toEqual(["a".repeat(999), "😀b"]);
  });

  it("A9 빈 본문은 표시 없는 빈 줄 하나다", () => {
    expect(approvalDocument("")).toEqual([""]);
  });
});

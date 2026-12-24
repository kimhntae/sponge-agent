/**
 * 공유 마크다운 읽기(T-1963) — Telegram·CLI 가 같은 규칙으로 읽는다.
 * Telegram 출력 불변은 test/adapters/channels/telegram/markdown-html.test.ts 가 지킨다(기대값 무수정).
 */
import { describe, it, expect } from "vitest";
import {
  finalMarkdownPrefix,
  flattenMarkdownTables,
  inlineTree,
  parseInline,
  parseMarkdownBlocks,
  readNumberedLine,
  renderTableRows,
  type InlineToken,
} from "../../../src/core/text/markdown.js";
import { flattenMarkdownTables as reexported } from "../../../src/adapters/channels/telegram/markdown-html.js";

const open = (mark: "bold" | "italic" | "strike"): InlineToken => ({ kind: "open", mark });
const close = (mark: "bold" | "italic" | "strike"): InlineToken => ({ kind: "close", mark });
const text = (t: string): InlineToken => ({ kind: "text", text: t });

describe("parseInline — 강조 위치", () => {
  it("굵게·기울임·취소선·코드", () => {
    expect(parseInline("a **b** *c* ~~d~~ `e`")).toEqual([
      text("a "), open("bold"), text("b"), close("bold"), text(" "), open("italic"), text("c"), close("italic"),
      text(" "), open("strike"), text("d"), close("strike"), text(" "), { kind: "code", text: "e" },
    ]);
  });

  it("한국어 조사가 바로 붙은 *기울임*을 연다", () => {
    expect(parseInline("*기울임*을")).toEqual([open("italic"), text("기울임"), close("italic"), text("을")]);
  });

  it("단어 안의 _ 와 2*3*4 는 그대로", () => {
    expect(parseInline("snake_case_name 2*3*4")).toEqual([text("snake_case_name 2*3*4")]);
  });

  it("<·& 옆의 마크도 같은 경계로 읽는다", () => {
    expect(parseInline("<*x*> & _y_")).toEqual([
      text("<"), open("italic"), text("x"), close("italic"), text("> & "), open("italic"), text("y"), close("italic"),
    ]);
  });

  it("코드 안의 마크는 읽지 않는다", () => {
    expect(parseInline("`**x**`")).toEqual([{ kind: "code", text: "**x**" }]);
  });

  it("안전한 링크는 라벨의 강조·코드를 따로 읽고, 그 밖의 주소는 라벨만 남는다", () => {
    expect(parseInline("[**a** `b`](https://x.y) [c](javascript:alert(1))")).toEqual([
      { kind: "link", url: "https://x.y", label: [open("bold"), text("a"), close("bold"), text(" "), { kind: "code", text: "b" }] },
      text(" c"),
    ]);
  });

  it("닫히지 않은 마크(흘러나오는 중)는 글자 그대로", () => {
    expect(parseInline("**굵게 시작")).toEqual([text("**굵게 시작")]);
    expect(parseInline("`코드 시작")).toEqual([text("`코드 시작")]);
    expect(parseInline("~~취소")).toEqual([text("~~취소")]);
  });

  it("입력의 NUL 은 지운다", () => {
    expect(parseInline("a\u0000b")).toEqual([text("ab")]);
  });
});

describe("inlineTree", () => {
  it("중첩은 트리로", () => {
    expect(inlineTree(parseInline("**굵게 *기울임***"))).toEqual([
      { kind: "bold", children: [{ kind: "text", text: "굵게 " }, { kind: "italic", children: [{ kind: "text", text: "기울임" }] }] },
    ]);
  });

  it("교차하면 undefined", () => {
    expect(inlineTree(parseInline("**a *b** c*"))).toBeUndefined();
  });

  it("빈 줄은 빈 배열", () => {
    expect(inlineTree(parseInline(""))).toEqual([]);
  });
});

describe("parseMarkdownBlocks", () => {
  it("펜스·인용·제목·목록·줄", () => {
    const blocks = parseMarkdownBlocks("```ts\nconst **x** = 1\n```\n> q1\n> q2\n## 제목\n  - 항목\n본문");
    expect(blocks.map((b) => b.kind)).toEqual(["code", "quote", "heading", "list", "line"]);
    expect(blocks[0]).toEqual({ kind: "code", lang: "ts", text: "const **x** = 1", closed: true });
    expect(blocks[1]!.kind === "quote" && blocks[1]!.lines.map((l) => l.source)).toEqual(["q1", "q2"]);
    expect(blocks[2]!.kind === "heading" && blocks[2]!.level).toBe(2);
    expect(blocks[3]!.kind === "list" && blocks[3]!.indent).toBe("  ");
  });

  it("닫히지 않은 펜스는 끝까지 코드, 끝의 빈 줄은 버린다", () => {
    expect(parseMarkdownBlocks("```\na\n\n")).toEqual([{ kind: "code", lang: "", text: "a", closed: false }]);
  });

  it("표: 구분선 행이 있어야 표, 짧은 행은 빈 칸으로 채우고 \\| 는 글자", () => {
    expect(parseMarkdownBlocks("| a | b |\n|---|:-:|\n| 1 \\| 2 |\n| x | y | z |")).toEqual([
      { kind: "table", header: ["a", "b"], rows: [["1 | 2", ""], ["x", "y"]] },
    ]);
    expect(parseMarkdownBlocks("a | b\nc | d").map((b) => b.kind)).toEqual(["line", "line"]);
  });

  it("헤더만 온 표(흘러나오는 중)는 줄", () => {
    expect(parseMarkdownBlocks("| a | b |").map((b) => b.kind)).toEqual(["line"]);
  });

  it("tables:false 면 표 블록이 없다", () => {
    expect(parseMarkdownBlocks("| a | b |\n|---|---|\n| 1 | 2 |", { tables: false }).map((b) => b.kind)).toEqual(["line", "line", "line"]);
  });

  it("펜스 안의 표는 코드", () => {
    expect(parseMarkdownBlocks("```\n| a | b |\n|---|---|\n```").map((b) => b.kind)).toEqual(["code"]);
  });
});

describe("표 펼치기", () => {
  it("renderTableRows — 순위 열이면 둘째 열까지 이름", () => {
    expect(renderTableRows(["#", "이름", "점수"], [["1", "가", "9"], ["2", "나", ""]])).toEqual(["- 1 · 가 — 점수 9", "- 2 · 나"]);
  });

  it("flattenMarkdownTables 는 표만 바꾸고 두 번 돌려도 같다", () => {
    const md = "앞\n| a | b |\n|---|---|\n| x | 1 |\n뒤";
    const once = flattenMarkdownTables(md);
    expect(once).toBe("앞\n- x — b 1\n뒤");
    expect(flattenMarkdownTables(once)).toBe(once);
  });

  it("markdown-html 이 같은 함수를 다시 내보낸다", () => {
    expect(reexported).toBe(flattenMarkdownTables);
  });
});

describe("T-2013 새 방식 글이 쓰는 읽기", () => {
  it("C3 번호 줄 — 번호와 들여쓰기, 항목의 글", () => {
    expect(readNumberedLine("1. a")).toMatchObject({ indent: "", number: 1, inline: { source: "a" } });
    expect(readNumberedLine("  12) **b**")).toEqual({
      indent: "  ",
      number: 12,
      inline: { source: "**b**", tokens: [open("bold"), text("b"), close("bold")] },
    });
  });

  it("C4 번호 줄이 아닌 것", () => {
    for (const line of ["1.a", "1.", "1. ", "a. b", "- 1. a", "1234567890. a"]) expect(readNumberedLine(line), line).toBeUndefined();
  });

  it("C5·C6 들여 쓴 코드 블록에만 들여쓰기가 실리고, 번호 줄은 여전히 보통 줄이다", () => {
    const [line, code, plain] = parseMarkdownBlocks("1. a\n   ```sh\n   x\n   ```\n```\ny\n```");
    expect(line).toMatchObject({ kind: "line", inline: { source: "1. a" } });
    expect(code).toEqual({ kind: "code", lang: "sh", text: "   x", closed: true, indent: "   " });
    expect(plain).toEqual({ kind: "code", lang: "", text: "y", closed: true });
  });
});

describe("T-1969 가로줄", () => {
  const kinds = (md: string) => parseMarkdownBlocks(md).map((b) => b.kind);
  it("R-01~R-03 세 개 이상의 -·*·_ (사이 공백 허용, 들여쓰기 3칸까지)", () => {
    for (const line of ["---", "***", "___", "- - -", "* * *", "_ _ _", "-----", " ---", "   ---"]) expect(kinds(line), line).toEqual(["rule"]);
  });
  it("R-04~R-06 아닌 것", () => {
    for (const line of ["    ---", "--", "**", "- -", "---a", "--- x", "-*-"]) expect(kinds(line), line).not.toContain("rule");
  });
  it("R-07 목록은 그대로, R-08 코드 안은 그대로, R-09 표 구분줄은 표", () => {
    expect(kinds("- 항목\n* 항목")).toEqual(["list", "list"]);
    expect(kinds("```\n---\n```")).toEqual(["code"]);
    expect(kinds("| a | b |\n|---|---|\n| 1 | 2 |")).toEqual(["table"]);
  });
  it("R-10~R-12 인용·제목이 먼저, 앞뒤 줄과 갈라진다, setext 는 줄+가로줄", () => {
    expect(kinds("> ---")).toEqual(["quote"]);
    expect(kinds("# ---")).toEqual(["heading"]);
    expect(kinds("앞\n---\n뒤")).toEqual(["line", "rule", "line"]);
    expect(kinds("제목\n---")).toEqual(["line", "rule"]);
  });
  it("R-13 스트리밍 중 -- 는 글, --- 가 되면 가로줄", () => {
    expect(kinds("--")).toEqual(["line"]);
    expect(kinds("---")).toEqual(["rule"]);
  });
  it("N-00 번호 줄은 계속 line", () => {
    expect(kinds("1. 가")).toEqual(["line"]);
  });
});

describe("finalMarkdownPrefix — 뒤에 무슨 글이 와도 그대로인 앞부분 (T-2187)", () => {
  const cases: [string, string, string][] = [
    ["끝나지 않은 줄은 빠진다", "가\n나", "가"],
    ["줄바꿈이 없으면 비어 있다", "가", ""],
    ["빈 줄뿐이면 비어 있다", "\n\n", ""],
    ["끝의 빈 줄은 빠진다", "가\n\n\n", "가"],
    ["자라는 표는 통째로 빠진다", "가\n\n| a | b |\n|---|---|\n| 1 | 2 |\n", "가"],
    ["표 바로 앞의 세로줄 든 줄은 남는다", "가|나\n| a | b |\n|---|---|\n| 1 | 2 |\n", "가|나"],
    ["빈 줄이 끝낸 표는 들어 있다", "| a |\n|---|\n\n", "| a |\n|---|"],
    ["문단이 끝낸 표는 들어 있다", "| a |\n|---|\n가\n", "| a |\n|---|\n가"],
    ["표 머리일 수 있는 줄은 빠진다", "가\n| a |\n", "가"],
    ["빈 줄이 뒤따르면 표 머리가 아니다", "가 | 나\n\n", "가 | 나"],
    ["본문 없는 열린 코드 블록은 빠진다", "가\n```ts\n\n", "가"],
    ["열린 코드 블록의 본문 줄은 들어 있다", "```ts\na | b\n", "```ts\na | b"],
    ["열린 코드 블록 끝의 빈 줄은 빠진다", "```\na\n\n", "```\na"],
    ["닫힌 코드 블록은 들어 있다", "```\na\n\n```\n", "```\na\n\n```"],
  ];
  it.each(cases)("%s", (_name, markdown, expected) => {
    expect(finalMarkdownPrefix(markdown)).toBe(expected);
    expect(markdown.startsWith(expected)).toBe(true);
  });
});

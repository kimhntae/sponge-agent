/**
 * CLI 가 답의 마크다운을 스타일 줄로 그린다(T-1963).
 */
import { describe, it, expect } from "vitest";
import stringWidth from "string-width";
import { markdownLines, plainText, linesRows } from "../../../../src/adapters/channels/cli/markdown-lines.js";
import { COLOR } from "../../../../src/adapters/channels/cli/theme.js";

const plain = (md: string, width = 80): string[] => markdownLines(md, width).map(plainText);

describe("markdownLines — 인라인", () => {
  it("평문 한 줄은 스타일 없는 조각 하나", () => {
    expect(markdownLines("안녕하세요", 80)).toEqual([[{ text: "안녕하세요" }]]);
  });

  it("굵게·기울임·취소선·코드 — 마크 글자는 남지 않는다", () => {
    expect(markdownLines("a **b** *c* ~~d~~ `e`", 80)).toEqual([
      [
        { text: "a " }, { text: "b", bold: true }, { text: " " }, { text: "c", italic: true }, { text: " " },
        { text: "d", strikethrough: true }, { text: " " }, { text: "e", color: COLOR.info },
      ],
    ]);
  });

  it("중첩은 두 스타일이 겹친다", () => {
    expect(markdownLines("**굵게 *기울임***", 80)).toEqual([[{ text: "굵게 ", bold: true }, { text: "기울임", bold: true, italic: true }]]);
  });

  it("교차하면 그 줄만 원문 그대로", () => {
    expect(markdownLines("**a *b** c*\n**ok**", 80)).toEqual([[{ text: "**a *b** c*" }], [{ text: "ok", bold: true }]]);
  });

  it("링크: 라벨 밑줄, 주소가 다르면 뒤에 흐리게", () => {
    expect(markdownLines("[문서](https://x.y) [https://x.y](https://x.y)", 80)).toEqual([
      [
        { text: "문서", underline: true }, { text: " (https://x.y)", dimColor: true }, { text: " " },
        { text: "https://x.y", underline: true },
      ],
    ]);
  });
});

describe("markdownLines — 블록", () => {
  it("제목은 굵게+밑줄, 인용은 │ 와 흐리게, 목록은 • 와 들여쓰기", () => {
    expect(markdownLines("# 제목\n> 인용\n  - 항목", 80)).toEqual([
      [{ text: "제목", bold: true, underline: true }],
      [{ text: "│ ", dimColor: true }, { text: "인용", dimColor: true }],
      [{ text: "  • " }, { text: "항목" }],
    ]);
  });

  it("코드 블록: 언어 줄은 흐리게, 본문은 두 칸 들여 info 색, 안의 마크는 읽지 않는다", () => {
    expect(markdownLines("```ts\nconst **x** = 1\n```", 80)).toEqual([
      [{ text: "  ts", dimColor: true }],
      [{ text: "  const **x** = 1", color: COLOR.info }],
    ]);
  });

  it("닫히지 않은 펜스(흘러나오는 중)도 코드 줄로", () => {
    expect(markdownLines("```\nlet a", 80)).toEqual([[{ text: "  let a", color: COLOR.info }]]);
  });

  it("빈 줄은 빈 배열", () => {
    expect(markdownLines("a\n\nb", 80)).toEqual([[{ text: "a" }], [], [{ text: "b" }]]);
  });
});

describe("markdownLines — 표", () => {
  const table = "| 이름 | 값 |\n|---|---|\n| 가나다 | **1** |\n| b | 22 |";
  // Widths: 이름/가나다 → 6, 값/1/22 → 2; total 6 + 3 + 2 = 11.

  it("폭에 들어가면 칸 맞춘 선 표, 헤더 굵게, 칸 안 마크는 그려서 잰다", () => {
    const lines = markdownLines(table, 11);
    expect(lines.map(plainText)).toEqual(["이름   │ 값", "───────┼───", "가나다 │ 1", "b      │ 22"]);
    expect(lines[0]![0]).toEqual({ text: "이름", bold: true });
    expect(lines[2]!.find((s) => s.text === "1")).toEqual({ text: "1", bold: true });
    for (const line of lines) expect(stringWidth(plainText(line))).toBeLessThanOrEqual(11);
  });

  it("한 칸이라도 넘치면 Telegram 과 같은 목록", () => {
    expect(plain(table, 10)).toEqual(["• 가나다 — 값 1", "• b — 값 22"]);
  });

  it("본문 없는 표는 헤더와 구분선", () => {
    expect(plain("| a | b |\n|---|---|", 80)).toEqual(["a │ b", "──┼──"]);
  });
});

describe("markdownLines — 흘러나오는 중", () => {
  it("모든 접두사에서 예외 없이 줄을 돌려준다", () => {
    const answer = "# 결과\n\n**굵게** 와 `코드` 그리고 [링크](https://a.b)\n\n| 이름 | 값 |\n|---|---|\n| 가 | 1 |\n\n```ts\nconst x = 1;\n```\n> 끝 *기울임*";
    for (let i = 0; i <= answer.length; i++) {
      expect(() => markdownLines(answer.slice(0, i), 40)).not.toThrow();
    }
  });
});

describe("linesRows", () => {
  it("줄마다 접힌 행 수의 합", () => {
    expect(linesRows(markdownLines("가".repeat(10) + "\n\nb", 10), 10)).toBe(2 + 1 + 1);
  });
});

describe("T-1969 번호 줄·가로줄", () => {
  it("N-07~N-09 번호는 굵게, 1) 은 1. 로, 들여쓰기 유지, 인라인 서식 적용", () => {
    expect(markdownLines("1) 가", 80)).toEqual([[{ text: "" }, { text: "1.", bold: true }, { text: " " }, { text: "가" }]]);
    expect(plain("  2. 나")).toEqual(["  2. 나"]);
    expect(markdownLines("1. **굵게**", 80)[0]).toContainEqual({ text: "굵게", bold: true });
  });
  it("L-01·L-02 가로줄은 폭만큼의 ─, dim, 한 줄", () => {
    expect(markdownLines("---", 10)).toEqual([[{ text: "─".repeat(10), dimColor: true }]]);
    expect(linesRows(markdownLines("---", 8), 8)).toBe(1);
  });
  it("L-05 번호·가로줄이 섞여도 높이는 그린 줄 수", () => {
    const lines = markdownLines("1. 가\n---\n- 나\n2. 다", 20);
    expect(lines).toHaveLength(4);
    expect(linesRows(lines, 20)).toBe(4);
  });
});

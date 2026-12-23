/**
 * 답을 마크다운으로 그리는 배치(T-1963) — 확정 답과 흘러나오는 답이 같은 자리에서 접히고,
 * 움직이는 영역의 높이 계산이 그린 줄 수와 같다.
 */
import { describe, it, expect } from "vitest";
import React from "react";
import { Text, renderToString } from "ink";
import { AssistantRows, AssistantText, answerLayout, assistantTextRows, linesInRows } from "../../../../../src/adapters/channels/cli/components/MarkdownText.js";
import { finalMarkdownPrefix } from "../../../../../src/core/text/markdown.js";
import { markdownLines } from "../../../../../src/adapters/channels/cli/markdown-lines.js";
import { ChatEntryRow } from "../../../../../src/adapters/channels/cli/components/ChatLog.js";

const draw = (text: string, columns: number, mark = "🧽"): string =>
  renderToString(React.createElement(AssistantText, { text, columns, mark: React.createElement(Text, null, mark) }), { columns });

const ANSWERS: Record<string, string> = {
  plain: "짧은 답",
  longKorean: "가나다라마바사아자차카타파하 ".repeat(12),
  table: "| 이름 | 설명 |\n|---|---|\n| 가 | 한 줄 설명 |\n| 나 | **굵은** 설명 |",
  wideTable: `| 이름 | 설명 |\n|---|---|\n| 가 | ${"긴 설명 ".repeat(20)} |`,
  code: "앞\n```ts\nconst a = 1;\n" + "x".repeat(100) + "\n```\n뒤",
  mixed: "# 제목\n\n- 하나\n- 둘\n> 인용\n\n끝",
};

describe("AssistantText", () => {
  it("마크 글자가 화면에 남지 않는다", () => {
    const out = draw("**굵게** 와 `코드` 와 *기울임*", 80);
    expect(out).toContain("굵게");
    expect(out).toContain("코드");
    expect(out).not.toContain("**");
    expect(out).not.toContain("`");
  });

  for (const [name, text] of Object.entries(ANSWERS)) {
    for (const columns of [40, 80]) {
      it(`높이 계산 = 그린 줄 수 — ${name} · ${columns}칸`, () => {
        expect(draw(text, columns).split("\n")).toHaveLength(assistantTextRows(text, columns));
      });
    }
  }

  it("흘러나오던 답과 확정 답이 같은 자리에서 접힌다(본문 열이 같다)", () => {
    for (const text of Object.values(ANSWERS)) {
      const body = (row: string): string => row.replace(/^(?:🧽|⏺)? */u, "");
      const live = draw(text, 50, "⏺").split("\n").map(body);
      const settled = draw(text, 50, "🧽").split("\n").map(body);
      expect(live).toEqual(settled);
    }
  });

  it("둘째 줄도 본문 열에서 시작한다", () => {
    const rows = draw("첫 줄\n둘째 줄", 80).split("\n");
    expect(rows[0]).toBe("🧽 첫 줄");
    expect(rows[1]).toBe("   둘째 줄");
  });
});

describe("AssistantRows — 보일 행에 걸친 줄만 그린다 (T-2218)", () => {
  const LAID_OUT: Record<string, string> = {
    ...ANSWERS,
    blankEnds: "\n\n앞뒤가 빈 답\n\n",
    foldedMiddle: `첫 줄\n${"가운데 접히는 줄 ".repeat(12)}\n\n끝 줄`,
  };

  for (const [name, text] of Object.entries(LAID_OUT)) {
    for (const columns of [40, 80]) {
      it(`L1·L2 어느 행 범위든 전체를 그려 자른 것과 같다 — ${name} · ${columns}칸`, () => {
        const layout = answerLayout(text, columns);
        const whole = draw(text, columns).split("\n");
        expect(layout.lineRows.reduce((sum, rows) => sum + rows, 0)).toBe(layout.rows);
        expect(layout.rows).toBe(assistantTextRows(text, columns));
        expect(layout.rows).toBe(whole.length);
        const wrong: string[] = [];
        for (let from = 0; from < layout.rows; from++) {
          for (let to = from + 1; to <= layout.rows; to++) {
            const mark = React.createElement(Text, null, "🧽");
            const rows = renderToString(React.createElement(AssistantRows, { layout, from, to, mark }), { columns }).split("\n");
            if (rows.join("\n") !== whole.slice(from, to).join("\n")) wrong.push(`${from}-${to}`);
          }
        }
        expect(wrong).toEqual([]);
      });
    }
  }

  it("L3 걸친 줄만 고른다", () => {
    const lineRows = [1, 3, 1, 2, 1];
    expect(linesInRows(lineRows, 0, 8)).toEqual({ first: 0, end: 5, offset: 0 });
    expect(linesInRows(lineRows, 2, 5)).toEqual({ first: 1, end: 3, offset: 1 });
    expect(linesInRows(lineRows, 4, 6)).toEqual({ first: 2, end: 4, offset: 0 });
    const long = answerLayout(ANSWERS["longKorean"]! + "\n짧은 줄".repeat(200), 40);
    const middle = linesInRows(long.lineRows, 100, 120);
    expect(middle.end - middle.first).toBeLessThanOrEqual(20);
  });
});

describe("ChatEntryRow — 답", () => {
  it("평문 답은 지금처럼 🧽 뒤에 그대로", () => {
    const out = renderToString(
      React.createElement(ChatEntryRow, { entry: { id: "a", type: "assistant", text: "history-assistant-line" }, earlierAttemptLabel: "" }),
    );
    expect(out).toContain("🧽 history-assistant-line");
  });
});

describe("확정 앞부분의 그림 (T-2187)", () => {
  // Pieces that change shape with what follows, in many orders (a fixed generator, so a failure repeats).
  const PIECES = ["문단 **굵게** 와 `code`", "", "# 제목", "| a | b |", "|---|---|", "| 긴 칸 내용 | 2 |", "```js", "```", "x | y", "- 목록",
    "> 인용 | 줄", "1. 번호", "---", "   ", "긴 줄 ".repeat(30), "**안 닫힘", "a|b", "const a = b || c;"];
  let seed = 7;
  const pick = (n: number): number => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  const documents = [
    ["# 제목", "", "문단", "", "- 하나", "- 둘", "> 인용", "", "| 이름 | 설명 |", "|---|---|", "| 가 | 짧음 |", "| 나 | 훨씬 긴 설명 줄 |", "",
      "```ts", "const a = 1;", "", "const b = a || 2;", "", "```", "끝 줄"].join("\n"),
    ...Array.from({ length: 150 }, () => Array.from({ length: 3 + pick(12) }, () => PIECES[pick(PIECES.length)]!).join("\n")),
  ];

  it.each([40, 80])("어느 글자에서 잘라도 그 앞부분은 전체 그림의 앞부분이다 — %i칸", (width) => {
    let compared = 0;
    const wrong: string[] = [];
    for (const markdown of documents) {
      const whole = markdownLines(markdown, width).map((line) => JSON.stringify(line));
      let before = "";
      for (let i = 1; i <= markdown.length; i++) {
        const prefix = finalMarkdownPrefix(markdown.slice(0, i));
        if (prefix === "" || prefix === before) continue;
        before = prefix;
        compared++;
        const drawn = markdownLines(prefix, width).map((line) => JSON.stringify(line));
        if (drawn.some((line, row) => line !== whole[row])) wrong.push(markdown.slice(0, i));
      }
    }
    expect(wrong).toEqual([]);
    expect(compared).toBeGreaterThan(500);
  });
});

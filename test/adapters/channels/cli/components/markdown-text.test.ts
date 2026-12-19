/**
 * 답을 마크다운으로 그리는 배치(T-1963) — 확정 답과 흘러나오는 답이 같은 자리에서 접히고,
 * 움직이는 영역의 높이 계산이 그린 줄 수와 같다.
 */
import { describe, it, expect } from "vitest";
import React from "react";
import { Text, renderToString } from "ink";
import { AssistantText, assistantTextRows } from "../../../../../src/adapters/channels/cli/components/MarkdownText.js";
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

describe("ChatEntryRow — 답", () => {
  it("평문 답은 지금처럼 🧽 뒤에 그대로", () => {
    const out = renderToString(
      React.createElement(ChatEntryRow, { entry: { id: "a", type: "assistant", text: "history-assistant-line" }, earlierAttemptLabel: "" }),
    );
    expect(out).toContain("🧽 history-assistant-line");
  });
});

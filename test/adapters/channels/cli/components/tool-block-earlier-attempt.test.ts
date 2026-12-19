/**
 * T-1350 — 앞 시도(failover 로 버려진 시도)가 실행한 도구 블록은 머리 줄 뒤에 ` · <표지>` 를 단다. 표지가 없으면 지금과 같다.
 * run 20261115_t1350-failover-residue §5 FR7·FR21.
 */
import { describe, it, expect } from "vitest";
import React from "react";
import { renderToString } from "ink";
import { ToolBlock } from "../../../../../src/adapters/channels/cli/components/ToolBlock.js";
import { cliText } from "../../../../../src/adapters/channels/cli/cli-text.js";

const draw = (note?: string): string =>
  renderToString(
    React.createElement(ToolBlock, { toolName: "bash", input: { command: "sleep 20" }, status: "done", ...(note !== undefined ? { note } : {}) }),
    { columns: 100 },
  );

describe("ToolBlock — 앞 시도 표지 (T-1350)", () => {
  it("T-1350 FR7 표지가 없으면 머리 줄에 ' · ' 접미가 없고, 있으면 ' · <표지>' 가 붙는다 (ko·en)", () => {
    expect(draw()).toContain("bash(sleep 20)");
    expect(draw()).not.toContain(" · ");
    expect(draw(cliText("ko").repl.toolEarlierAttempt)).toContain("bash(sleep 20) · 앞 시도에서 실행됨");
    expect(draw(cliText("en").repl.toolEarlierAttempt)).toContain("bash(sleep 20) · ran in an earlier attempt");
  });

  it("T-1350 FR21 표지·시도 끝 문구는 ko·en 모두 비어 있지 않고 en 에 한글이 없다", () => {
    for (const locale of ["ko", "en"] as const) {
      const repl = cliText(locale).repl;
      expect(repl.toolEarlierAttempt.trim()).not.toBe("");
      expect(repl.toolResultAttemptEnded.trim()).not.toBe("");
    }
    const en = cliText("en").repl;
    expect(`${en.toolEarlierAttempt}${en.toolResultAttemptEnded}`).not.toMatch(/[가-힣]/);
  });
});

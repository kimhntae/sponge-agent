/**
 * CLI 도구 블록이 성공한 bash 의 출력을 보인다(T-2383).
 * 결과 글이 exit code·cwd 로 끝나 끝 3줄만 보이는 블록에서 명령의 출력이 늘 숨던 결함.
 */
import { describe, it, expect } from "vitest";
import React from "react";
import { renderToString } from "ink";
import { ToolBlock } from "../../../../../src/adapters/channels/cli/components/ToolBlock.js";
import { formatOutput } from "../../../../../src/adapters/tools/bash/shared.js";

const CWD = "/work";
const draw = (output: string, toolName = "bash"): string =>
  renderToString(React.createElement(ToolBlock, { toolName, status: "done", output, columns: 80 }), { columns: 80 });
const tailRows = (out: string): string[] =>
  out.split("\n").filter((r) => r.includes("⎿")).map((r) => r.replace("⎿", "").trim());

describe("ToolBlock — 성공한 bash 의 미리보기 (T-2383)", () => {
  it("B1 한 줄을 낸 성공은 그 줄만 보인다", () => {
    const out = draw(formatOutput("hello-one", "", 0, CWD));
    expect(tailRows(out)).toEqual(["hello-one"]);
    expect(out).not.toMatch(/\(none\)|exit code|cwd:|stdout:|\+\d+ lines/);
  });

  it("B2 stdout 의 끝 3줄을 보이고 숨은 stdout·stderr·안내 줄을 센다", () => {
    const out = draw(`[shell restarted — reason]\n${formatOutput("out-1\nout-2\nout-3\nout-4\nout-5", "warn-1\nwarn-2", 0, CWD)}`);
    expect(tailRows(out)).toEqual(["out-3", "out-4", "out-5"]);
    expect(out).not.toMatch(/out-2|warn-|restarted/);
    expect(out).toContain("… +5 lines");
  });

  it("B3 실패한 명령은 종료 코드로 끝나는 지금 모양 그대로다", () => {
    const text = formatOutput("out-1\nout-2\nout-3\nout-4\nout-5", "", 1, CWD);
    const out = draw(text);
    expect(tailRows(out)).toEqual(["(none)", "exit code: 1", "cwd: /work"]);
    expect(out).toContain(`… +${text.split("\n").filter((l) => l.trim()).length - 3} lines`);
  });

  it("B4 칸이 없는 bash 글은 끝 3줄을 보인다", () => {
    const out = draw("command denied\nl2\nl3\nl4\nl5");
    expect(tailRows(out)).toEqual(["l3", "l4", "l5"]);
    expect(out).toContain("… +2 lines");
  });

  it("B5 다른 도구의 결과는 같은 글이어도 끝 3줄을 보인다", () => {
    const out = draw(formatOutput("hello-one", "", 0, CWD), "web_fetch");
    expect(tailRows(out)).toEqual(["(none)", "exit code: 0", "cwd: /work"]);
    expect(out).not.toContain("hello-one");
  });
});

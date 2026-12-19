/**
 * CLI 도구 블록의 결과 꼬리 줄 — 보이는 줄마다 터미널 폭에서 자른다(T-1919).
 * 줄바꿈 없는 긴 결과(web_fetch JSON 9천 자)가 한 줄로 세어져 화면 수십 줄로 접히던 결함.
 */
import { describe, it, expect } from "vitest";
import React from "react";
import { renderToString } from "ink";
import stringWidth from "string-width";
import { ToolBlock } from "../../../../../src/adapters/channels/cli/components/ToolBlock.js";

const draw = (output: string, columns?: number): string =>
  renderToString(
    React.createElement(ToolBlock, { toolName: "web_fetch", input: { url: "https://example.com" }, status: "done", output, columns }),
    columns ? { columns } : undefined,
  );

const rows = (out: string): string[] => out.split("\n");
const tailRows = (out: string): string[] => rows(out).filter((r) => r.includes("⎿"));
// Indent (2) + mark "⎿  " (3) + one free column.
const allowed = (columns: number): number => columns - 1 - 2 - stringWidth("⎿  ");

describe("ToolBlock — 결과 꼬리 줄 폭 (T-1919)", () => {
  it("C1 폭 안의 짧은 3줄은 원문 그대로, … 없음", () => {
    const out = draw("alpha\nbeta\ngamma", 80);
    expect(out).toContain("alpha");
    expect(out).toContain("beta");
    expect(out).toContain("gamma");
    expect(tailRows(out)).toHaveLength(3);
    expect(out).not.toContain("…");
  });

  it("C2 한글 긴 줄은 표시 폭으로 잘려 … 로 끝나고 글자가 깨지지 않는다", () => {
    const out = draw("가".repeat(60), 80);
    const tail = tailRows(out);
    expect(tail).toHaveLength(1);
    const row = tail[0]!.trimEnd();
    expect(stringWidth(row)).toBeLessThanOrEqual(79);
    expect(row.endsWith("…")).toBe(true);
    expect(row).not.toMatch(/�/);
    const body = row.slice(row.indexOf("⎿") + 3, -1);
    expect(body).toMatch(/^가+$/);
  });

  it("C3 줄바꿈 없는 9000자 한 줄은 머리줄 1 + 꼬리 1 = 2줄, 모든 줄이 폭 안", () => {
    const out = draw(`{"data":"${"x".repeat(9000)}"}`, 80);
    const all = rows(out);
    expect(all).toHaveLength(2);
    for (const r of all) expect(stringWidth(r)).toBeLessThanOrEqual(79);
    expect(all[1]!.trimEnd().endsWith("…")).toBe(true);
  });

  it("C4 허용 폭과 같은 줄은 그대로, 1칸 넘는 줄만 … — 접힘 없음", () => {
    const exact = "e".repeat(allowed(80));
    const over = "o".repeat(allowed(80) + 1);
    const outExact = draw(exact, 80);
    expect(outExact).toContain(exact);
    expect(outExact).not.toContain("…");
    expect(rows(outExact)).toHaveLength(2);
    const outOver = draw(over, 80);
    expect(outOver).not.toContain(over);
    expect(outOver).toContain("…");
    expect(rows(outOver)).toHaveLength(2);
    for (const r of [...rows(outExact), ...rows(outOver)]) expect(stringWidth(r)).toBeLessThanOrEqual(79);
  });

  it("C5 5줄 결과는 끝 3줄과 … +2 lines", () => {
    const out = draw("l1\nl2\nl3\nl4\nl5", 80);
    expect(out).not.toContain("l1");
    expect(out).not.toContain("l2");
    expect(tailRows(out).map((r) => r.trim())).toEqual(["⎿  l3", "⎿  l4", "⎿  l5"]);
    expect(out).toContain("… +2 lines");
  });

  it("C6 끝 3줄이 모두 길어도 3줄이 각각 잘리고 N 은 줄 수로 센다", () => {
    const long = (c: string): string => c.repeat(500);
    const out = draw(["s1", "s2", long("a"), long("b"), long("c")].join("\n"), 80);
    const tail = tailRows(out);
    expect(tail).toHaveLength(3);
    for (const r of tail) {
      expect(stringWidth(r)).toBeLessThanOrEqual(79);
      expect(r.trimEnd().endsWith("…")).toBe(true);
    }
    expect(out).toContain("… +2 lines");
    expect(rows(out)).toHaveLength(5);
  });

  it("C7 좁은 터미널(10·20)에서도 예외 없이 그리고 꼬리 줄이 비지 않는다", () => {
    for (const columns of [10, 20]) {
      const out = draw("z".repeat(300), columns);
      expect(out).toContain("z");
      expect(out).toContain("…");
    }
    // At 20 columns the floor is not reached: the tail stays one row within the width. (The header has its own
    // floor and may wrap at this width — T-1171's rule, not this test's subject.)
    const tail20 = tailRows(draw("z".repeat(300), 20));
    expect(tail20).toHaveLength(1);
    expect(stringWidth(tail20[0]!)).toBeLessThanOrEqual(19);
  });

  it("C8 columns 를 주지 않아도 예외 없이 기본 폭(80)으로 자른다", () => {
    const out = renderToString(
      React.createElement(ToolBlock, { toolName: "web_fetch", status: "done", output: "q".repeat(9000) }),
    );
    const tail = tailRows(out);
    expect(tail).toHaveLength(1);
    expect(stringWidth(tail[0]!)).toBeLessThanOrEqual(79);
    expect(tail[0]!.trimEnd().endsWith("…")).toBe(true);
  });
});

/**
 * CLI 도구 블록의 입력 표시 — 대표 칸(command·query·url·path·prompt·skill)이 보여야 한다(T-1161).
 * `skill` 칸을 받던 `skill_run` 은 T-1179 에 없어졌고, 칸 규칙만 남았다.
 */
import { describe, it, expect } from "vitest";
import React from "react";
import { renderToString } from "ink";
import stringWidth from "string-width";
import { ToolBlock } from "../../../../../src/adapters/channels/cli/components/ToolBlock.js";

const draw = (toolName: string, input: unknown, columns?: number, status: "done" | "running" = "done"): string =>
  renderToString(React.createElement(ToolBlock, { toolName, input, status, columns }), columns ? { columns } : undefined);

describe("ToolBlock — 입력 표시", () => {
  it("SR1-T01 skill 칸만 있는 입력은 그 값이 보인다", () => {
    expect(draw("some_tool", { skill: "naver-news" })).toContain("naver-news");
  });

  it("SR1-T01 다른 도구의 대표 칸은 그대로 — bash 는 command", () => {
    const out = draw("bash", { command: "ls -la", skill: "ignored" });
    expect(out).toContain("ls -la");
    expect(out).not.toContain("ignored");
  });

  const long = "echo " + "abcdefghij".repeat(15) + " END-MARK";

  it("T-1171 폭 80 — 머리줄이 한 줄에 맞게 잘리고 … 로 끝난다", () => {
    const lines = draw("bash", { command: long }, 80).split("\n");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("…");
    expect(lines[0]).not.toContain("END-MARK");
    expect(stringWidth(lines[0]!)).toBeLessThanOrEqual(79);
  });

  it("T-1171 폭 200 — 60자를 넘는 명령이 잘리지 않고 다 보인다", () => {
    const out = draw("bash", { command: long }, 200);
    expect(out).toContain("END-MARK");
    expect(out).not.toContain("…");
  });

  it("T-1171 실행 중 줄도 같은 폭으로 줄바꿈 없이 한 줄이다", () => {
    expect(draw("bash", { command: long }, 80, "running").split("\n")).toHaveLength(1);
  });

  it("T-1580 배열·숫자 입력은 머리줄에 값을 싣지 않는다 — 대표 칸 없는 객체와 같다", () => {
    const bare = draw("some_tool", {});
    expect(draw("some_tool", ["ls -la"])).toBe(bare);
    expect(draw("some_tool", 42)).toBe(bare);
    expect(draw("some_tool", null)).toBe(bare);
  });

  it("T-1171 한글 명령은 표시 폭(2칸)으로 셈해 한 줄을 넘지 않는다", () => {
    const lines = draw("bash", { command: "가".repeat(100) }, 80).split("\n");
    expect(lines).toHaveLength(1);
    expect(stringWidth(lines[0]!)).toBeLessThanOrEqual(79);
  });
});

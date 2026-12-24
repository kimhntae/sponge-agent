/** 화면 모형이 T-2182 의 버그를 볼 수 있는지 — 스크롤백에 무엇이 남는지를 실제 터미널처럼 세는가. */
import { describe, expect, it } from "vitest";
import { TerminalScreen } from "./terminal-screen.js";

const ten = Array.from({ length: 10 }, (_, i) => `L${i}`).join("\n");

describe("TerminalScreen", () => {
  it("높이 5 에 10줄을 쓰면 앞 5줄이 스크롤백으로 간다", () => {
    const t = new TerminalScreen(5, 20);
    t.write(ten);
    expect(t.scrollback()).toEqual(["L0", "L1", "L2", "L3", "L4"]);
    expect(t.screen()).toEqual(["L5", "L6", "L7", "L8", "L9"]);
  });

  it("맨 위로 가서 아래를 지우는 것은 스크롤백을 남긴다 — 다시 쓰면 두 벌이 된다", () => {
    const t = new TerminalScreen(5, 20);
    t.write(ten);
    t.write(`\u001b[1;1H\u001b[J${ten}`);
    expect(t.all().filter((line) => line === "L0")).toHaveLength(2);
  });

  it("ESC[3J 는 스크롤백을 비운다", () => {
    const t = new TerminalScreen(5, 20);
    t.write(ten);
    t.write("\u001b[2J\u001b[3J\u001b[H");
    expect(t.scrollback()).toEqual([]);
    expect(t.screen().join("")).toBe("");
  });

  it("줄을 지우며 올라가 다시 쓰면 그 줄만 바뀐다 · 두 칸 글자는 두 칸을 쓴다", () => {
    const t = new TerminalScreen(5, 6);
    t.write("가나다라\nxx\n");
    expect(t.screen()).toEqual(["가나다", "라", "xx", ""]);
    t.write("\u001b[2K\u001b[1A\u001b[2K\u001b[Gyy");
    expect(t.screen().slice(0, 3)).toEqual(["가나다", "라", "yy"]);
  });

  it("높이가 줄면 위가 밀려나고 늘면 스크롤백이 돌아온다", () => {
    const t = new TerminalScreen(5, 20);
    t.write(ten);
    t.resizeRows(3);
    expect(t.screen()).toEqual(["L7", "L8", "L9"]);
    t.resizeRows(6);
    expect(t.screen()).toEqual(["L4", "L5", "L6", "L7", "L8", "L9"]);
  });

  it("모르는 시퀀스는 조용히 넘기지 않는다", () => {
    expect(() => new TerminalScreen(5, 20).write("\u001b[3L")).toThrow(/unknown sequence/);
  });
});

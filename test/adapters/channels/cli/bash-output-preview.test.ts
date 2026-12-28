/**
 * 성공한 bash 결과에서 도구 블록이 보일 줄을 고른다(T-2383).
 * 입력은 실제 `formatOutput` 이 만든 글이다 — 그 모양이 바뀌면 여기서 깨져야 한다.
 */
import { describe, it, expect } from "vitest";
import { bashOutputPreview } from "../../../../src/adapters/channels/cli/bash-output-preview.js";
import { formatOutput } from "../../../../src/adapters/tools/bash/shared.js";

const CWD = "/work";

describe("bashOutputPreview (T-2383)", () => {
  it("P1 한 줄을 낸 성공은 그 줄만 준다", () => {
    expect(bashOutputPreview(formatOutput("hello-one", "", 0, CWD))).toEqual({ lines: ["hello-one"], otherLines: 0 });
  });

  it("P2 빈 줄은 빼고, stderr 줄은 따로 센다", () => {
    expect(bashOutputPreview(formatOutput("a\nb\n\nc\nd\ne\n", "w1\nw2\n", 0, CWD))).toEqual({
      lines: ["a", "b", "c", "d", "e"],
      otherLines: 2,
    });
  });

  it("P3 앞뒤에 붙은 안내 줄은 보일 줄이 아니라 따로 센 줄이다", () => {
    const result = formatOutput("only", "", 0, CWD);
    const expected = { lines: ["only"], otherLines: 2 };
    expect(bashOutputPreview(`[shell restarted — reason]\n\n${result}\n\n[new top-level file: x]`)).toEqual(expected);
    // The registry joins its notices with a single line break.
    expect(bashOutputPreview(`[shell restarted — reason]\n${result}\n[new top-level file: x]`)).toEqual(expected);
  });

  it("P4 실패한 명령은 null", () => {
    expect(bashOutputPreview(formatOutput("out", "err", 1, CWD))).toBeNull();
  });

  it("P5 stdout 이 빈 성공은 null", () => {
    expect(bashOutputPreview(formatOutput("", "err", 0, CWD))).toBeNull();
    expect(bashOutputPreview(formatOutput("\n\n", "", 0, CWD))).toBeNull();
  });

  it("P6 성공처럼 보이는 글을 찍고 실패한 명령은 null", () => {
    expect(bashOutputPreview(formatOutput("exit code: 0\ncwd: /x", "", 1, CWD))).toBeNull();
    // A whole old result printed by the command.
    expect(bashOutputPreview(formatOutput(formatOutput("old", "", 0, "/x"), "", 1, CWD))).toBeNull();
  });

  it("P7 실패처럼 보이는 글을 찍고 성공한 명령은 그 글을 보인다", () => {
    expect(bashOutputPreview(formatOutput("exit code: 1\ncwd: /x", "", 0, CWD))).toEqual({
      lines: ["exit code: 1", "cwd: /x"],
      otherLines: 0,
    });
  });

  it("P8 칸 모양이 아닌 글은 null", () => {
    expect(bashOutputPreview("")).toBeNull();
    expect(bashOutputPreview("명령이 거부됐습니다")).toBeNull();
    expect(bashOutputPreview("stdout:\nhello")).toBeNull();
  });

  it("P9 명령이 찍은 stderr: 줄에서 stdout 이 잘리지 않는다", () => {
    expect(bashOutputPreview(formatOutput("x\nstderr:\ny", "", 0, CWD))).toEqual({
      lines: ["x", "stderr:", "y"],
      otherLines: 0,
    });
  });

  it("P10 종료 코드가 숫자가 아니면 null", () => {
    const result = formatOutput("hello", "", 0, CWD);
    expect(result).toContain("exit code: 0");
    expect(bashOutputPreview(result.replace("exit code: 0", "exit code: unknown"))).toBeNull();
  });
});

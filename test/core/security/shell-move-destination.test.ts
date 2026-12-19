/**
 * T-1593 — `mv` 의 목적지 낱말(`readMoveDestination`)과 인자 읽기의 redirect 피연산자 표시(`redirectOperand`).
 *
 * 목적지는 옮겨지는 대상이 아니다: `/tmp` 안으로 옮겨 넣는 것은 구역 안의 쓰기다(PM-23). 확정할 수 없으면 `undefined` —
 * 부르는 쪽이 모든 피연산자를 지금처럼 원본으로 본다. 설계: run `20261126_t1593-shell-move-destination` §5 MD·WT-R.
 */
import { describe, expect, it } from "vitest";
import { readCommandPosition, readMoveDestination } from "../../../src/core/security/shell-command-reading.js";
import { readShellArguments } from "../../../src/core/security/shell-write-targets.js";

/** `mv <operands>` 를 렉서로 읽어 목적지 낱말의 글자를 낸다(없으면 undefined). */
function destination(operands: string): string | undefined {
  const words = readShellArguments(`mv ${operands}`).at(-1) ?? [];
  return readMoveDestination(readCommandPosition(words).operands)?.text;
}

describe("readMoveDestination (T-1593)", () => {
  it("PM-23 MD-1 마지막 위치 인자가 목적지다", () => {
    expect(destination("a b")).toBe("b");
    expect(destination("a b c")).toBe("c");
    expect(destination("-f a /tmp")).toBe("/tmp");
    expect(destination("-v a /tmp/")).toBe("/tmp/");
    expect(destination("-fv -- a /tmp")).toBe("/tmp");
    expect(destination("-- -a /tmp")).toBe("/tmp");
  });

  it("PM-23 MD-2 `-t`·`--target-directory` 가 있으면 그 값이 목적지다", () => {
    expect(destination("-t /tmp a")).toBe("/tmp");
    expect(destination("-t/tmp a b")).toBe("-t/tmp");
    expect(destination("--target-directory=/tmp a")).toBe("--target-directory=/tmp");
    expect(destination("--target-directory /tmp a")).toBe("/tmp");
    expect(destination("-ft /tmp a b")).toBe("/tmp");
    expect(destination("-S .bak a /tmp")).toBe("/tmp");
  });

  it("PM-23 MD-3 확정할 수 없으면 undefined", () => {
    for (const operands of [
      "-T a /tmp",
      "--no-target-directory a /tmp",
      "--exchange a /tmp",
      "-h a /tmp",
      "-q a /tmp",
      "--frobnicate a /tmp",
      "a /tmp -f",
      "a $(pwd)",
      'a "$X"',
      "$(pwd) /tmp",
      "a /tmp/*",
      "a {b,c}",
      "-t /x -t /y a",
      "a",
      "",
    ]) {
      expect(destination(operands), operands).toBeUndefined();
    }
  });

  it("PM-23 MD-4 경로 읽기가 스스로 푸는 변수는 확정이다", () => {
    expect(destination('a "$HOME/x"')).toBe("$HOME/x");
    expect(destination('a "$TMPDIR"')).toBe("$TMPDIR");
    expect(destination("a ${TMPDIR}")).toBe("${TMPDIR}");
  });

  it("PM-23 MD-5 redirect 피연산자는 인자가 아니다", () => {
    expect(destination("a /tmp 2>&1")).toBe("/tmp");
    expect(destination("a /tmp > log")).toBe("/tmp");
    expect(destination("a /tmp 2> err < in")).toBe("/tmp");
  });
});

describe("인자 읽기의 redirect 피연산자 표시 (T-1593)", () => {
  const marked = (command: string): string[] =>
    (readShellArguments(command).at(-1) ?? []).filter((word) => word.redirectOperand === true).map((word) => word.text);

  it("WT-R1 redirect 바로 뒤 낱말에만 붙는다", () => {
    expect(marked("mv a /tmp 2>&1")).toEqual(["1"]);
    expect(marked("mv a b > out")).toEqual(["out"]);
    expect(marked("mv a b 2> err")).toEqual(["err"]);
    expect(marked("cat < in b")).toEqual(["in"]);
  });

  it("WT-R2 redirect 가 없으면 어느 낱말에도 필드가 없다", () => {
    for (const command of ["mv a b", "ls -la /tmp"]) {
      for (const word of readShellArguments(command).at(-1) ?? []) expect("redirectOperand" in word, command).toBe(false);
    }
  });
});

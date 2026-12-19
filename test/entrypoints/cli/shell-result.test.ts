import { describe, expect, it } from "vitest";
import { formatShellResult } from "../../../src/entrypoints/cli/shell-result.js";

// The wording is the one the inline `onShellCommand` showed before T-1047, character for character.
describe("T-1047 formatShellResult", () => {
  it("F1 출력 없이 0 이면 (no output)", () => {
    expect(formatShellResult({ kind: "exited", stdout: "", stderr: "", code: 0 })).toBe("(no output)");
  });

  it("F2 0 이 아니면 [exit N] 이 붙는다 — 출력이 없을 때도", () => {
    expect(formatShellResult({ kind: "exited", stdout: "", stderr: "", code: 3 })).toBe("(no output) [exit 3]");
    expect(formatShellResult({ kind: "exited", stdout: "x\n", stderr: "", code: 1 })).toBe("x [exit 1]");
  });

  it("F5 신호 종료(code null)는 지금처럼 [exit null]", () => {
    expect(formatShellResult({ kind: "exited", stdout: "", stderr: "", code: null })).toBe("(no output) [exit null]");
  });

  it("F3 stdout 다음 stderr, 끝 공백은 잘린다", () => {
    expect(formatShellResult({ kind: "exited", stdout: "out\n\n", stderr: "err\n", code: 0 })).toBe("out\nerr");
    expect(formatShellResult({ kind: "exited", stdout: "", stderr: "err\n", code: 0 })).toBe("err");
  });

  it("F4 시작 실패는 그 사유를 보인다", () => {
    expect(formatShellResult({ kind: "failed", message: "spawn /bin/sh ENOENT" })).toBe("(failed to start: spawn /bin/sh ENOENT)");
  });

  it("T-1067 F6 중단되면 그때까지의 출력 뒤에 [interrupted]", () => {
    expect(formatShellResult({ kind: "aborted", stdout: "1\n2\n", stderr: "" })).toBe("1\n2\n[interrupted]");
    expect(formatShellResult({ kind: "aborted", stdout: "", stderr: "" })).toBe("[interrupted]");
  });
});

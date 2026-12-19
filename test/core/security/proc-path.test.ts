/**
 * `isProcPath` — 셸이 보는 `/proc` 판정 (run 20261103_t316-proc-self §5 C1~C7, T-316).
 * 경로 해석기·bash 게이트·bwrap 계획이 같은 판정을 쓴다 — 접두사 매칭이 아니어야 한다.
 */
import { describe, expect, it } from "vitest";
import path from "node:path";
import { hasParentEntry, isProcPath, isProcessRelativePath, isProcessStreamPath } from "../../../src/core/security/proc-path.js";

describe("core/security/proc-path — isProcPath", () => {
  it("C1 /proc 자신은 true", () => {
    expect(isProcPath("/proc")).toBe(true);
  });

  it("C2 /proc/ · /proc/self/status · /proc/./self 는 true", () => {
    for (const p of ["/proc/", "/proc/self/status", "/proc/./self"]) {
      expect(isProcPath(p), p).toBe(true);
    }
  });

  it("C3 //proc/self 는 path.posix.normalize 결과를 따른다", () => {
    const normalized = path.posix.normalize("//proc/self");
    const expected = normalized === "/proc" || normalized.startsWith("/proc/");
    expect(isProcPath("//proc/self")).toBe(expected);
  });

  it("C4 /procx · /proc2/a 는 false — 접두사 매칭이 아니다", () => {
    for (const p of ["/procx", "/proc2/a"]) {
      expect(isProcPath(p), p).toBe(false);
    }
  });

  it("C5 /proc/../etc/passwd 는 정리하면 /proc 밖이라 false", () => {
    expect(isProcPath("/proc/../etc/passwd")).toBe(false);
  });

  it("C6 상대경로 proc/self 와 빈 문자열은 false", () => {
    expect(isProcPath("proc/self")).toBe(false);
    expect(isProcPath("")).toBe(false);
  });

  it("C7 대소문자를 구분한다 — /PROC/self 는 false", () => {
    expect(isProcPath("/PROC/self")).toBe(false);
  });
});

/** `isProcessRelativePath` — 보는 프로세스 자신을 가리키는 경로 (run 20261103_t319-proc-seal §5 P1~P8, T-319). */
describe("core/security/proc-path — isProcessRelativePath", () => {
  it("P1 /proc 와 그 아래는 true", () => {
    for (const p of ["/proc", "/proc/self/environ", "/proc/1/environ"]) expect(isProcessRelativePath(p), p).toBe(true);
  });

  it("P2 /dev/fd 와 그 아래는 true", () => {
    for (const p of ["/dev/fd", "/dev/fd/", "/dev/fd/0", "/dev/fd/123"]) expect(isProcessRelativePath(p), p).toBe(true);
  });

  it("P3 표준 스트림 노드 셋은 true", () => {
    for (const p of ["/dev/stdin", "/dev/stdout", "/dev/stderr"]) expect(isProcessRelativePath(p), p).toBe(true);
  });

  it("P4 접두사만 같은 이름은 false", () => {
    for (const p of ["/dev/fdx", "/dev/fd2", "/dev/stdinx", "/dev/stdin2", "/dev/stderr.log", "/procx"]) {
      expect(isProcessRelativePath(p), p).toBe(false);
    }
  });

  it("P5 범위 밖 /dev 노드와 /dev 자신은 false", () => {
    for (const p of ["/dev/null", "/dev/tty", "/dev/random", "/dev"]) expect(isProcessRelativePath(p), p).toBe(false);
  });

  it("P6 정규화 결과로 판정한다 — //dev/fd/3 · /dev/./fd/3 · /dev//stderr", () => {
    for (const p of ["/dev/./fd/3", "/dev//stderr"]) expect(isProcessRelativePath(p), p).toBe(true);
    const normalized = path.posix.normalize("//dev/fd/3");
    expect(isProcessRelativePath("//dev/fd/3")).toBe(normalized.startsWith("/dev/fd/"));
  });

  it("P7 /dev/fd/../null 은 /dev/null 이라 false", () => {
    expect(isProcessRelativePath("/dev/fd/../null")).toBe(false);
  });

  it("P8 상대경로·빈 문자열·대문자는 false", () => {
    for (const p of ["dev/fd/3", "", "/DEV/FD/3"]) expect(isProcessRelativePath(p), p).toBe(false);
  });
});

/** `isProcessStreamPath` — 보는 프로세스 자신의 fd (run 20261104_t318-shell-streams §5 S1~S7, T-318). */
describe("core/security/proc-path — isProcessStreamPath", () => {
  it("S1 /dev/fd 와 그 아래는 true", () => {
    for (const p of ["/dev/fd", "/dev/fd/0", "/dev/fd/2", "/dev/fd/987"]) expect(isProcessStreamPath(p), p).toBe(true);
  });

  it("S2 표준 스트림 셋은 true", () => {
    for (const p of ["/dev/stdin", "/dev/stdout", "/dev/stderr"]) expect(isProcessStreamPath(p), p).toBe(true);
  });

  it("S3 접두사만 같거나 그 아래인 이름은 false", () => {
    for (const p of ["/dev/fdx", "/dev/fd2", "/dev/stderr.log", "/dev/stdoutx", "/dev/stderr/x"]) {
      expect(isProcessStreamPath(p), p).toBe(false);
    }
  });

  it("S4 /proc 와 다른 /dev 노드는 false", () => {
    for (const p of ["/proc", "/proc/self/fd/2", "/dev/null", "/dev/tty", "/dev"]) expect(isProcessStreamPath(p), p).toBe(false);
  });

  it("S5 정규화 결과로 판정한다", () => {
    const normalized = path.posix.normalize("//dev/fd/3");
    expect(isProcessStreamPath("//dev/fd/3")).toBe(normalized.startsWith("/dev/fd/"));
    expect(isProcessStreamPath("/dev/./stderr")).toBe(true);
    expect(isProcessStreamPath("/dev/fd/../null")).toBe(false);
  });

  it("S6 상대경로·빈 문자열·대문자는 false", () => {
    for (const p of ["dev/stderr", "", "/DEV/STDERR"]) expect(isProcessStreamPath(p), p).toBe(false);
  });

  it("S7 isProcessRelativePath = isProcPath ∪ isProcessStreamPath", () => {
    const inputs = [
      "/dev/fd", "/dev/fd/0", "/dev/fd/987", "/dev/stdin", "/dev/stdout", "/dev/stderr", "/dev/fdx", "/dev/fd2",
      "/dev/stderr.log", "/dev/stdoutx", "/dev/stderr/x", "/proc", "/proc/self/fd/2", "/proc/1/environ", "/dev/null",
      "/dev/tty", "/dev", "//dev/fd/3", "/dev/./stderr", "/dev/fd/../null", "dev/stderr", "", "/DEV/STDERR", "/procx",
    ];
    for (const p of inputs) expect(isProcessRelativePath(p), p).toBe(isProcPath(p) || isProcessStreamPath(p));
  });
});

// T-727 (사용자 결정 11-05): `..` 가 든 셸 경로는 이 술어들 전에 걷는다 — 그 판별(run 20261105_t727-dotdot-stream §5 P1~P3).
describe("core/security/proc-path — hasParentEntry (T-727)", () => {
  it.each(["/a/../b", "..", "a/..", "/x/.."])("P1 `..` 항목이 있으면 참 — %s", (p) => {
    expect(hasParentEntry(p)).toBe(true);
  });

  it.each(["/a/b", "/a/..b", "/a/b..", "/a/.../b", "/a/./b", ""])("P2 이름 안의 `..` 는 항목이 아니다 — %j", (p) => {
    expect(hasParentEntry(p)).toBe(false);
  });

  it.each(["/dev/stderr", "/proc/self/environ"])("P3 `..` 없는 프로세스 경로는 거짓 — %s", (p) => {
    expect(hasParentEntry(p)).toBe(false);
  });
});

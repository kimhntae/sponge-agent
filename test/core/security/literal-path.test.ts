/**
 * `resolveLiteralPath` — 리터럴의 `..` 를 접지 않는다 (run 20261105_t707-literal-dotdot §5 L-T1~L-T4, T-707).
 * `..` 의 의미는 게이트가 부르는 `resolveShellPath` 의 걷기가 커널처럼 정한다.
 */
import { describe, it, expect } from "vitest";
import { followsLastLink, isHarmlessAbsolutePath, resolveLiteralPath } from "../../../src/core/security/literal-path.js";

const HOME = "/h";
const resolve = (token: string): string | undefined => resolveLiteralPath(token, HOME);

describe("resolveLiteralPath (T-707)", () => {
  it.each([
    ["/a/../b", "/a/../b"],
    ["/a/l/../../x", "/a/l/../../x"],
    ["/a/..", "/a/.."],
    ["~/c/../d", "/h/c/../d"],
    ["$HOME/../x", "/h/../x"],
    ["${HOME}/a/..", "/h/a/.."],
  ])("L-T1 T-707 `..` 를 남긴다 — %s → %s", (token, expected) => {
    expect(resolve(token)).toBe(expected);
  });

  it.each([
    ["//a//b/", "/a/b"],
    ["/a/./b/.", "/a/b"],
    ["/a/b/", "/a/b"],
    ["/dev//null", "/dev/null"],
    ["/dev/./null", "/dev/null"],
    ["~/x/", "/h/x"],
    ["~", "/h"],
    ["$HOME", "/h"],
    ["/", "/"],
  ])("L-T2 T-707 커널 의미가 같은 모양만 정리한다 — %s → %s", (token, expected) => {
    expect(resolve(token)).toBe(expected);
  });

  it.each(["foo/../bar", "../x", "./x", "sub/../c"])("L-T3 T-707 상대 토큰은 리터럴이 아니다 — %s", (token) => {
    expect(resolve(token)).toBeUndefined();
  });

  it.each([
    ["/o/a", "/o/a"],
    ["~/x", "/h/x"],
    ["$HOME/y", "/h/y"],
    ["${HOME}/z", "/h/z"],
  ])("L-T4 T-707 `..` 없는 절대·홈 토큰은 전과 같다 — %s → %s", (token, expected) => {
    expect(resolve(token)).toBe(expected);
  });
});

// T-697 (사용자 결정 11-05): 끝 `/` 가 붙은 삭제·이동 피연산자는 커널이 마지막 링크를 따른다 — macOS 실측
// `rm -r l/` 는 링크를 두고 대상 폴더를 지웠다. `l/.` 은 rm·mv 가 거부해 범위 밖이다.
describe("followsLastLink (T-697)", () => {
  it.each(["l/", "/x/l/", "~/l/", "l//", "/x/l///"])("LP-1 LP-2 끝 `/` 는 링크를 따른다 — %s", (token) => {
    expect(followsLastLink(token)).toBe(true);
  });

  it.each(["l", "/x/l", "l/.", ""])("LP-3 끝 `/` 가 없으면 따르지 않는다 — %j", (token) => {
    expect(followsLastLink(token)).toBe(false);
  });
});

// T-727 (사용자 결정 11-05): `..` 가 든 스트림 모양은 무해가 아니다 — 목록에 남아 게이트가 걷는다
// (run 20261105_t727-dotdot-stream §5 L1~L4).
describe("isHarmlessAbsolutePath — `..` (T-727)", () => {
  it.each(["/dev/null", "/dev/stderr", "/dev/stdout", "/dev/fd/2"])("L1 `..` 없는 무해 경로는 참 — %s", (p) => {
    expect(isHarmlessAbsolutePath(p)).toBe(true);
  });

  it.each(["/tmp/../dev/stderr", "/x/../dev/fd/2", "/dev/fd/3/../2"])("L2 `..` 든 스트림 모양은 거짓 — %s", (p) => {
    expect(isHarmlessAbsolutePath(p)).toBe(false);
  });

  it("L3 `/x/../dev/null` 은 거짓 (T-707 G-T8 과 같다)", () => {
    expect(isHarmlessAbsolutePath("/x/../dev/null")).toBe(false);
  });

  it.each(["/tmp/x", "/proc/self/environ"])("L4 일반·procfs 경로는 거짓 — %s", (p) => {
    expect(isHarmlessAbsolutePath(p)).toBe(false);
  });
});

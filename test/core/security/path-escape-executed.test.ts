/** 명령이 부르기만 하는 경로의 목록 (T-2037 §5 U5~U7). 무언가를 풀어 주는 목록이라 의심스러우면 빠진다. */
import { describe, expect, it } from "vitest";
import { listExecutedPaths } from "../../../src/core/security/path-escape.js";

const paths = (command: string): string[] => listExecutedPaths(command, { homeDir: "/h", tmpDir: "/z" });

describe("listExecutedPaths", () => {
  it.each([
    "$TMPDIR/sh -c true",
    "X=1 $TMPDIR/sh",
    "cd /z && $TMPDIR/sh",
    "$TMPDIR/sh; $TMPDIR/sh",
    "/z/sh",
    "env $TMPDIR/sh",
    "$TMPDIR/sh -c x > /z/out | cat",
  ])("부르기만 한다: %s", (command) => {
    expect(paths(command)).toEqual(["/z/sh"]);
  });

  it.each([
    "> $TMPDIR/sh -c true",
    "$TMPDIR/sh > $TMPDIR/sh",
    "$TMPDIR/sh < /z/sh",
    "$TMPDIR/sh $TMPDIR/sh",
    "X=$TMPDIR/sh $TMPDIR/sh",
    "rm $TMPDIR/sh; $TMPDIR/sh",
    "mv a $TMPDIR/sh; $TMPDIR/sh",
    "ln -sf a $TMPDIR/sh && $TMPDIR/sh",
    "echo x | tee $TMPDIR/sh; $TMPDIR/sh",
    "cp a $TMPDIR/sh && $TMPDIR/sh",
    "for x in $TMPDIR/sh; do $TMPDIR/sh; done",
    "$TMPDIR/sh; bash -c 'echo x > /z/sh'",
    "time -o $TMPDIR/sh ls",
    "echo a | xargs $TMPDIR/sh",
    ". $TMPDIR/sh",
    "{$TMPDIR/sh,}",
    "$NOPE/sh",
    "TMPDIR=/x; $TMPDIR/sh",
    "read TMPDIR; $TMPDIR/sh",
    "unset HOME; $TMPDIR/sh",
  ])("빠진다: %s", (command) => {
    expect(paths(command)).not.toContain("/z/sh");
  });

  it("$ 로 읽기만 하는 HOME·TMPDIR 과 이름이 비슷한 변수는 걸리지 않는다", () => {
    for (const command of ["ls $HOME ${TMPDIR}; /z/sh", "HOMEBREW_X=1 /z/sh", "MY_TMPDIR=1 /z/sh"]) {
      expect(paths(command), command).toContain("/z/sh");
    }
  });

  it("EX-1 앞에 온 리다이렉트는 부르는 파일을 가리지 않는다 (T-2327)", () => {
    expect(paths("> /z/out $TMPDIR/sh -c true")).toEqual(["/z/sh"]);
    expect(paths("> /z/out $TMPDIR/sh -c true")).toEqual(paths("$TMPDIR/sh -c true > /z/out"));
  });

  it("EX-3 시스템 프로그램도 같다", () => {
    expect(paths("> /x/b /usr/bin/ls /x/a")).toEqual(["/usr/bin/ls"]);
    expect(paths("> /x/b /usr/bin/ls /x/a")).toEqual(paths("/usr/bin/ls /x/a > /x/b"));
  });

  it.each(["> $TMPDIR/sh $TMPDIR/sh", "> $TMPDIR/sh env ls", "env > $TMPDIR/sh ls"])(
    "EX-2 앞에 온 리다이렉트가 쓰는 파일은 빠진다: %s",
    (command) => {
      expect(paths(command)).not.toContain("/z/sh");
    },
  );
});

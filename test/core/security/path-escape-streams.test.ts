/**
 * 셸 자신의 스트림은 `/dev/null` 처럼 무해 경로다 — run 20261104_t318-shell-streams §5 H1~H5·E1~E4·W13~W15·A1~A2 (T-318).
 *
 * bash 명령의 `/dev/fd/N`·`/dev/std*` 는 셸 프로세스 자신의 fd 다. 리터럴 목록·쓰기 대상이 이 경로를 밖 경로로 세면
 * 게이트가 Gateway 에서 realpath 로 풀어 Gateway 의 fd 대상(로그 파일)에 승인을 물었다.
 */
import { describe, expect, it } from "vitest";
import { isHarmlessAbsolutePath, listLiteralPaths } from "../../../src/core/security/path-escape.js";
import { listWriteTargets } from "../../../src/core/security/shell-write-targets.js";

const HOME = "/h/u";

describe("isHarmlessAbsolutePath (T-318)", () => {
  it("H1 /dev/null 은 무해", () => {
    expect(isHarmlessAbsolutePath("/dev/null")).toBe(true);
  });

  it("H2 셸 자신의 스트림은 무해", () => {
    for (const p of ["/dev/stdin", "/dev/stdout", "/dev/stderr", "/dev/fd/1", "/dev/fd"]) expect(isHarmlessAbsolutePath(p), p).toBe(true);
  });

  it("H3 접두사만 같은 이름과 다른 /dev 노드는 무해가 아니다", () => {
    for (const p of ["/dev/fdx", "/dev/stderr.log", "/dev/tty", "/dev/zero", "/dev/random"]) {
      expect(isHarmlessAbsolutePath(p), p).toBe(false);
    }
  });

  it("H4 /proc 는 무해가 아니다 — T-316 판정 유지", () => {
    for (const p of ["/proc/self/status", "/proc"]) expect(isHarmlessAbsolutePath(p), p).toBe(false);
  });

  it("H5 평범한 경로는 무해가 아니다", () => {
    for (const p of ["/tmp/x", "/etc/passwd"]) expect(isHarmlessAbsolutePath(p), p).toBe(false);
  });
});

describe("listLiteralPaths — 스트림 (T-318)", () => {
  it("E3 리터럴 목록에서 스트림은 빠지고 다른 경로는 남는다", () => {
    expect(listLiteralPaths("diff /dev/fd/63 /etc/hosts", { homeDir: HOME })).toEqual(["/etc/hosts"]);
  });
});

describe("listWriteTargets — 스트림 (T-318)", () => {
  it("W13 스트림 쓰기는 쓰기 대상이 아니다", () => {
    for (const command of ["echo x > /dev/stderr", "echo x >> /dev/stdout", "echo x | tee /dev/stderr", "echo x > /dev/fd/2"]) {
      expect(listWriteTargets(command, { homeDir: HOME }), command).toEqual([]);
    }
  });

  it("W14 접두사만 같은 경로는 쓰기 대상으로 남는다", () => {
    expect(listWriteTargets("echo x > /dev/stderr.log", { homeDir: HOME })).toEqual(["/dev/stderr.log"]);
    expect(listWriteTargets("echo x | tee /dev/fdx", { homeDir: HOME })).toEqual(["/dev/fdx"]);
  });

  it("W15 섞이면 밖 경로만 남는다", () => {
    expect(listWriteTargets("echo x > /dev/stderr > /srv/out.txt", { homeDir: HOME })).toEqual(["/srv/out.txt"]);
  });
});

/**
 * `resolveShellPath` — 링크 사슬이 셸 스트림·`/proc` 에 닿으면 그 hop 에서 멈춘다 (run 20261104_t338-shell-stream-links §5 S1~S9, T-338).
 *
 * 예전에는 Gateway 에서 realpath 로 끝까지 풀어 `/tmp/x -> /dev/stderr` 가 Gateway 의 fd 2 대상(로그 파일)이 됐다.
 * 일반 링크·일반 경로는 변경 전 함수(`realpathOrSelf`·`realpathParentOrSelf`)와 같은 값이어야 한다 — 승인 기록과 판정 모양이 같아야 한다(PM-07).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { realpathOrSelf, realpathParentOrSelf, resolveShellPath } from "../../../src/platform/sandbox/normalize.js";
import { isProcPath, isProcessStreamPath } from "../../../src/core/security/proc-path.js";
import { makeTempDir, cleanupDir } from "../../helpers/temp-dir.js";

describe("resolveShellPath — 링크 hop (T-338)", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.realpathSync(makeTempDir("sponge-shell-hop-"));
  });
  afterEach(() => cleanupDir(dir));

  const link = (name: string, target: string): string => {
    const at = path.join(dir, name);
    fs.symlinkSync(target, at);
    return at;
  };

  it("S1 tmp/x -> /dev/stderr 의 full 모양은 스트림이다 (Gateway fd 2 대상이 아니다)", () => {
    const resolved = resolveShellPath(link("x", "/dev/stderr"), "full");
    expect(isProcessStreamPath(resolved)).toBe(true);
    const gatewayTarget = realpathOrSelf("/dev/stderr");
    if (!isProcessStreamPath(gatewayTarget)) expect(resolved).not.toBe(gatewayTarget);
  });

  it("S2 tmp/x -> /proc/self/environ 의 full 모양은 /proc 이고 Gateway pid 로 풀리지 않는다", () => {
    const resolved = resolveShellPath(link("x", "/proc/self/environ"), "full");
    expect(isProcPath(resolved)).toBe(true);
    expect(resolved).not.toContain(`/${process.pid}`);
  });

  it("S3 사슬 a -> b -> /dev/stdout", () => {
    link("b", "/dev/stdout");
    expect(isProcessStreamPath(resolveShellPath(link("a", path.join(dir, "b")), "full"))).toBe(true);
  });

  it("S3b 없는 fd 로 가는 링크도 던지지 않고 스트림", () => {
    expect(resolveShellPath(link("x", "/dev/fd/987"), "full")).toBe("/dev/fd/987");
  });

  it("S4 리터럴 /proc·스트림은 두 모양 모두 정규화만", () => {
    for (const shape of ["full", "parent"] as const) {
      expect(resolveShellPath("/proc/self/status", shape)).toBe("/proc/self/status");
      expect(resolveShellPath("/dev/stderr", shape)).toBe("/dev/stderr");
      expect(resolveShellPath("/proc/./self//status", shape)).toBe("/proc/self/status");
    }
    expect(isProcPath(resolveShellPath("/proc/../etc/hostname", "full"))).toBe(false);
  });

  it("S5 일반 파일 링크의 full 모양은 realpathOrSelf 와 같다", () => {
    const real = path.join(dir, "real.txt");
    fs.writeFileSync(real, "x");
    const at = link("x", real);
    expect(resolveShellPath(at, "full")).toBe(realpathOrSelf(at));
    expect(resolveShellPath(at, "parent")).toBe(realpathParentOrSelf(at));
  });

  it("S6 링크 없는 새 파일의 parent·full 모양은 변경 전과 같다", () => {
    const fresh = path.join(dir, "new.txt");
    expect(resolveShellPath(fresh, "parent")).toBe(realpathParentOrSelf(fresh));
    expect(resolveShellPath(fresh, "full")).toBe(realpathOrSelf(fresh));
  });

  it("S7 일반 폴더 링크 아래 파일의 parent 모양은 realpathParentOrSelf 와 같다", () => {
    const realDir = path.join(dir, "realdir");
    fs.mkdirSync(realDir);
    const inside = path.join(link("d", realDir), "f.txt");
    expect(resolveShellPath(inside, "parent")).toBe(realpathParentOrSelf(inside));
    expect(resolveShellPath(inside, "parent")).toBe(path.join(realDir, "f.txt"));
    expect(resolveShellPath(inside, "full")).toBe(realpathOrSelf(inside));
  });

  it("S8 부모 폴더 링크 d -> /dev/fd 아래 d/2 는 두 모양 모두 스트림이다", () => {
    const inside = path.join(link("d", "/dev/fd"), "2");
    expect(resolveShellPath(inside, "parent")).toBe("/dev/fd/2");
    expect(resolveShellPath(inside, "full")).toBe("/dev/fd/2");
  });

  it("S8b 부모 폴더 링크 p -> /proc/self 아래 p/environ 은 Gateway pid 없는 /proc", () => {
    const inside = path.join(link("p", "/proc/self"), "environ");
    for (const shape of ["full", "parent"] as const) {
      expect(resolveShellPath(inside, shape)).toBe("/proc/self/environ");
    }
  });

  it("C7 d -> /dev/fd 아래 두 단계·사슬 e -> d 아래도 두 모양 모두 스트림 (T-343)", () => {
    const d = link("d", "/dev/fd");
    const e = link("e", d);
    for (const shape of ["full", "parent"] as const) {
      expect(resolveShellPath(path.join(d, "2"), shape)).toBe("/dev/fd/2");
      expect(resolveShellPath(path.join(e, "2"), shape)).toBe("/dev/fd/2");
      expect(resolveShellPath(path.join(d, "sub", "2"), shape)).toBe("/dev/fd/sub/2");
    }
  });

  it("C8 PM-07 일반 폴더 링크 아래 두 단계는 변경 전 모양과 같다 (T-343)", () => {
    fs.mkdirSync(path.join(dir, "real", "sub"), { recursive: true });
    const inside = path.join(link("l", path.join(dir, "real")), "sub", "new.txt");
    expect(resolveShellPath(inside, "full")).toBe(realpathOrSelf(inside));
    expect(resolveShellPath(inside, "parent")).toBe(realpathParentOrSelf(inside));
    expect(resolveShellPath(inside, "parent")).toBe(path.join(dir, "real", "sub", "new.txt"));
  });

  it("S9 순환 링크는 던지지 않고 스트림·/proc 모양이 아니다", () => {
    link("b", path.join(dir, "a"));
    const at = link("a", path.join(dir, "b"));
    for (const shape of ["full", "parent"] as const) {
      const resolved = resolveShellPath(at, shape);
      expect(isProcessStreamPath(resolved) || isProcPath(resolved)).toBe(false);
    }
  });
});

// T-727 (사용자 결정 11-05): `..` 가 든 경로는 프로세스 경로로 접지 않고 걷는다
// (run 20261105_t727-dotdot-stream §5 N1~N5).
describe("resolveShellPath — `..` 는 걷은 뒤 판정 (T-727)", () => {
  let dir: string;
  let deep: string; // dir/deep -> dir/k1/…/k(n+1): n+1 번 오르면 dir
  let n: number;
  beforeEach(() => {
    dir = fs.realpathSync(makeTempDir("sponge-shell-dotdot-"));
    n = dir.split("/").filter(Boolean).length;
    const target = path.join(dir, ...Array.from({ length: n + 1 }, (_, i) => `k${i + 1}`));
    fs.mkdirSync(target, { recursive: true });
    deep = path.join(dir, "deep");
    fs.symlinkSync(target, deep);
  });
  afterEach(() => cleanupDir(dir));
  const up = (k: number): string => Array<string>(k).fill("..").join("/");

  it("N1 `..` 없는 /dev/stderr·/dev/fd/2·/proc/self/environ 은 두 모양 모두 정규화만", () => {
    for (const shape of ["full", "parent"] as const) {
      for (const p of ["/dev/stderr", "/dev/fd/2", "/proc/self/environ"]) expect(resolveShellPath(p, shape)).toBe(p);
    }
  });

  it("N2 /proc 안의 `..` 는 걷기 hop 으로 같은 답", () => {
    expect(resolveShellPath("/proc/self/../1/environ", "full")).toBe("/proc/1/environ");
  });

  it("N3 링크 뒤 `..` 를 접으면 /proc 이지만 커널 경로는 dir 아래 일반 파일", () => {
    const literal = `${deep}/${up(n + 1)}/proc/self/environ`;
    expect(path.posix.normalize(literal)).toBe("/proc/self/environ");
    expect(resolveShellPath(literal, "full")).toBe(path.join(dir, "proc", "self", "environ"));
  });

  it("N4 링크 뒤 `..` 를 접으면 /dev/stderr 지만 커널 경로는 dir 아래 일반 파일", () => {
    const literal = `${deep}/${up(n + 1)}/dev/stderr`;
    for (const shape of ["full", "parent"] as const) {
      expect(resolveShellPath(literal, shape)).toBe(path.join(dir, "dev", "stderr"));
    }
  });

  it("N5 /proc/../etc/hostname 은 procfs 가 아니다", () => {
    expect(isProcPath(resolveShellPath("/proc/../etc/hostname", "full"))).toBe(false);
  });
});

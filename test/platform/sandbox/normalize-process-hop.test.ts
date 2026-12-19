/**
 * `processRelativeHop` — 링크 사슬이 Gateway 프로세스 경로를 지나는지 (run 20261103_t319-proc-seal §5 H1~H8, T-319).
 *
 * realpath 는 끝이 파이프 fd 처럼 풀리지 않으면 링크 이름을 남겨, `/tmp/x -> /dev/stderr` 를 임시 구역 파일로
 * 판정했다. 이 함수는 readlink 로 사슬을 따라가며 `/proc`·`/dev/fd`·표준 스트림을 지나는 첫 hop 을 돌려준다.
 * 실제 임시 디렉토리에 symlink 를 만든다 — 대상이 없는(dangling) 링크도 readlink 는 읽힌다.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { processRelativeHop } from "../../../src/platform/sandbox/normalize.js";
import { isProcessRelativePath } from "../../../src/core/security/proc-path.js";
import { makeTempDir, cleanupDir } from "../../helpers/temp-dir.js";

describe("processRelativeHop (T-319)", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.realpathSync(makeTempDir("sponge-hop-"));
  });
  afterEach(() => cleanupDir(dir));

  const link = (name: string, target: string): string => {
    const at = path.join(dir, name);
    fs.symlinkSync(target, at);
    return at;
  };

  it("H1 tmp/a -> /proc/self/environ 은 그 hop 을 돌려준다", () => {
    expect(processRelativeHop(link("a", "/proc/self/environ"))).toBe("/proc/self/environ");
  });

  it("H2 tmp/a -> /dev/stderr 는 술어에 걸리는 hop 을 돌려준다", () => {
    const hop = processRelativeHop(link("a", "/dev/stderr"));
    expect(hop).not.toBeNull();
    expect(isProcessRelativePath(hop!)).toBe(true);
  });

  it("H3 tmp/a -> /dev/fd/987 (없는 fd — realpath 실패) 도 hop 을 돌려준다", () => {
    expect(processRelativeHop(link("a", "/dev/fd/987"))).toBe("/dev/fd/987");
  });

  it("H4 사슬 a -> b -> /dev/stdout", () => {
    link("b", "/dev/stdout");
    const hop = processRelativeHop(link("a", path.join(dir, "b")));
    expect(hop).not.toBeNull();
    expect(isProcessRelativePath(hop!)).toBe(true);
  });

  it("H5 상대 링크로 /proc 에 닿아도 hop 을 돌려준다", () => {
    const depth = dir.split("/").filter(Boolean).length;
    const relative = `${"../".repeat(depth)}proc/self/environ`;
    expect(processRelativeHop(link("a", relative))).toBe("/proc/self/environ");
  });

  it("H6 순환 a -> b -> a 는 예외 없이 null", () => {
    link("b", path.join(dir, "a"));
    expect(processRelativeHop(link("a", path.join(dir, "b")))).toBeNull();
  });

  it("H7 41단을 넘는 사슬도 무한 루프 없이 끝난다", () => {
    let next = "/proc/self/environ";
    for (let i = 0; i < 45; i++) next = link(`l${i}`, next);
    const hop = processRelativeHop(next);
    expect(hop === null || isProcessRelativePath(hop)).toBe(true);
  });

  it("H8 일반 링크·링크 아닌 파일·없는 경로는 null", () => {
    const real = path.join(dir, "real.txt");
    fs.writeFileSync(real, "x");
    expect(processRelativeHop(link("a", real))).toBeNull();
    expect(processRelativeHop(real)).toBeNull();
    expect(processRelativeHop(path.join(dir, "missing", "x"))).toBeNull();
  });

  it("H9 부모 디렉토리가 /dev/fd 로 가는 링크여도 hop 이 걸린다", () => {
    const parent = link("d", "/dev/fd");
    const hop = processRelativeHop(path.join(parent, "2"));
    expect(hop).not.toBeNull();
    expect(isProcessRelativePath(hop!)).toBe(true);
  });
});

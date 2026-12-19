/** 링크가 폴더에 처음 들어가는 이름과 실행 가능한 일반 파일 확인 (T-2037 §5 이름 일치 — 파일 확인). */
import { chmodSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { firstLinkHop, isExecutableFile } from "../../../src/platform/sandbox/normalize.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

let base: string;
const at = (...parts: string[]): string => path.join(base, ...parts);

beforeEach(() => {
  base = realpathSync.native(makeTempDir("sponge-link-hop-"));
  mkdirSync(at("sys", "deep"), { recursive: true });
  mkdirSync(at("z"));
  writeFileSync(at("sys", "deep", "real"), "");
  chmodSync(at("sys", "deep", "real"), 0o755);
  writeFileSync(at("plain"), "");
  symlinkSync("deep/real", at("sys", "name")); // 상대 링크
  symlinkSync(at("sys", "name"), at("z", "a"));
  symlinkSync("a", at("z", "b"));
  symlinkSync(at("sys"), at("z", "dir"));
  symlinkSync(at("z", "loop2"), at("z", "loop1"));
  symlinkSync(at("z", "loop1"), at("z", "loop2"));
  symlinkSync(at("none"), at("z", "broken"));
});
afterEach(() => cleanupDir(base));

describe("firstLinkHop", () => {
  const inSys = (hop: string): boolean => hop.startsWith(`${at("sys")}/`);
  it("처음 들어가는 이름을 낸다 — 링크의 링크·폴더 링크·바로 적은 경로", () => {
    expect(firstLinkHop(at("z", "a"), inSys)).toBe(at("sys", "name"));
    expect(firstLinkHop(at("z", "b"), inSys)).toBe(at("sys", "name"));
    expect(firstLinkHop(at("z", "dir", "name"), inSys)).toBe(at("sys", "name"));
    expect(firstLinkHop(at("sys", "name"), inSys)).toBe(at("sys", "name"));
  });
  it("닿지 않거나 끊기거나 돌면 undefined 이고 던지지 않는다", () => {
    for (const name of ["loop1", "broken", "none"]) expect(firstLinkHop(at("z", name), inSys), name).toBeUndefined();
    expect(firstLinkHop(at("plain"), inSys)).toBeUndefined();
  });
});

describe("isExecutableFile", () => {
  it("실행 권한이 있는 일반 파일만 참이다", () => {
    expect(isExecutableFile(at("z", "b"))).toBe(true);
    for (const target of [at("plain"), at("sys"), at("z", "broken"), at("z", "loop1"), at("none")]) {
      expect(isExecutableFile(target), target).toBe(false);
    }
  });
});

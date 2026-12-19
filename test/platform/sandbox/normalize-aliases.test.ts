/**
 * macOS 에서 한 파일을 여는 다른 이름을 보통 이름으로 맞추기 (PM-06, T-2064) — `platform/sandbox/normalize.ts`.
 * 실제 조립으로 보는 것은 `test/app/bootstrap/path-alias-seal.test.ts` 다.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  normalizeSandboxSpec,
  ordinaryName,
  processRelativeHop,
  realpathOrSelf,
  realpathParentOrSelf,
  resolveShellPath,
  unnamedRoots,
} from "../../../src/platform/sandbox/normalize.js";
import { makeSandboxSpec } from "../../helpers/sandbox-spec.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

const DATA = "/System/Volumes/Data";
let root: string;
beforeEach(() => {
  root = fs.realpathSync.native(makeTempDir("sponge-alias-name-"));
  fs.mkdirSync(path.join(root, "Dir"));
  fs.writeFileSync(path.join(root, "Dir", "file.txt"), "x");
});
afterEach(() => cleanupDir(root));

describe.runIf(process.platform === "darwin")("macOS 데이터 볼륨 이름 (T-2064)", () => {
  it("PM-06 MA-20 있는 파일과 폴더는 보통 이름이 된다 — 다시 넣어도 같다", () => {
    for (const target of [root, path.join(root, "Dir"), path.join(root, "Dir/file.txt"), "/Users", "/Applications"]) {
      expect(realpathOrSelf(DATA + target)).toBe(target);
      expect(realpathOrSelf(target)).toBe(target);
      expect(resolveShellPath(DATA + target, "full")).toBe(target);
    }
    expect(realpathParentOrSelf(`${DATA}${root}/Dir`)).toBe(path.join(root, "Dir"));
  });

  it("MA-21 심볼릭 링크로만 이어진 /home 은 진짜 이름이 데이터 볼륨 쪽이다", () => {
    const real = fs.realpathSync.native("/home");
    expect(realpathOrSelf("/home")).toBe(real);
    expect(realpathOrSelf(`${DATA}/home`)).toBe(real);
  });

  it("MA-22 보통 이름에 짝이 없거나 다른 폴더면 그대로 둔다", () => {
    for (const target of [DATA, `${DATA}/System`, `${DATA}/no-such-folder/x`, `${DATA}base/x`]) {
      expect(realpathOrSelf(target)).toBe(target);
    }
  });

  it("PM-06 MA-23 아직 없는 파일·대소문자가 다른 이름·목록도 보통 이름이 된다", () => {
    expect(realpathOrSelf(`${DATA}${root}/Dir/new/deep.txt`)).toBe(path.join(root, "Dir/new/deep.txt"));
    expect(realpathOrSelf(`${DATA.toUpperCase()}${root}/DIR/FILE.TXT`)).toBe(path.join(root, "Dir/file.txt"));
    const alias = [`${DATA}${root}/Dir`];
    const got = normalizeSandboxSpec(makeSandboxSpec({ writePaths: alias, denyWritePaths: alias, denyReadPaths: alias, allowReadPaths: alias }));
    for (const list of [got.writePaths, got.denyWritePaths, got.denyReadPaths, got.allowReadPaths]) {
      expect(list).toEqual([path.join(root, "Dir")]);
    }
  });

  it("PM-06 MA-24 이름을 알 수 없는 뿌리로 가는 링크는 그 이름에서 멈춘다", () => {
    for (const target of ["/.vol/1/2", `/.nofollow${root}`, `/.resolve/1${root}`]) {
      const link = path.join(root, `link-${target.split("/")[1]}`);
      fs.symlinkSync(target, link);
      expect(processRelativeHop(link)).toBe(target);
      expect(processRelativeHop(`${link}/a`)).toBe(`${target}/a`);
      expect(resolveShellPath(link, "full")).toBe(target);
      expect(resolveShellPath(`${link}/a`, "parent")).toBe(`${target}/a`);
    }
    for (const near of ["/.volume/x", "/.resolver/x", path.join(root, ".vol/1")]) expect(processRelativeHop(near)).toBeNull();
  });
});

it("MA-25 macOS 밖에서는 이름을 바꾸지 않고 뿌리 목록도 비어 있다", () => {
  expect(unnamedRoots("linux")).toEqual([]);
  for (const target of [`${DATA}${root}`, `${DATA}/Users`, "/.vol/1/2"]) expect(ordinaryName(target, "linux")).toBe(target);
  expect(processRelativeHop("/.vol/1/2", () => null, unnamedRoots("linux"))).toBeNull();
});

/**
 * 끊긴 링크(대상이 아직 없는 링크)의 정규화 (PM-04·PM-06, T-2066) — `platform/sandbox/normalize.ts`.
 *
 * 기준은 커널이다: 링크로 써서 파일이 생긴 곳이 판정한 경로와 같아야 한다. 실제 임시 폴더에 실제 링크를 만든다.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  normalizeSandboxSpec,
  realpathOrSelf,
  realpathParentOrSelf,
  resolveShellPath,
} from "../../../src/platform/sandbox/normalize.js";
import { isReadDenied } from "../../../src/core/security/path-boundary.js";
import { errorCode } from "../../../src/contracts/errors.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

let root: string;
const at = (...rel: string[]): string => path.join(root, ...rel);
const link = (rel: string, target: string): string => {
  fs.symlinkSync(target, at(rel));
  return at(rel);
};

beforeEach(() => {
  root = fs.realpathSync.native(makeTempDir("sponge-dangling-n-"));
  for (const dir of ["in", "out/deep", "out/other"]) fs.mkdirSync(at(dir), { recursive: true });
});
afterEach(() => cleanupDir(root));

/** 링크에 써 보고 커널이 파일을 만든 곳을 돌려준다. 열지 못하면 오류 코드. */
function writeThrough(target: string): { made: string } | { failed: string | undefined } {
  try {
    fs.writeFileSync(target, "x");
  } catch (error) {
    return { failed: errorCode(error) };
  }
  return { made: fs.realpathSync.native(target) };
}

describe("끊긴 링크는 가리키는 곳으로 판정한다 (T-2066)", () => {
  it.each<[string, () => string, () => string]>([
    ["N1 없는 파일", () => link("in/l", at("out/new")), () => at("out/new")],
    ["N1 이어진 링크", () => { link("in/a", at("in/b")); link("in/b", "c"); link("in/c", at("out/new")); return at("in/a"); }, () => at("out/new")],
    ["N2 대상의 부모가 링크", () => { link("via", at("out/deep")); return link("in/l", at("via/new")); }, () => at("out/deep/new")],
    ["N4 상대 링크", () => link("in/l", "../out/new"), () => at("out/new")],
    ["N4 같은 폴더의 상대 링크", () => link("in/l", "./new"), () => at("in/new")],
    ["N4 가운데 `..` 이 있는 상대 링크", () => link("in/l", "../out/deep/../new"), () => at("out/new")],
    ["N5 폴더 링크 아래의 상대 링크", () => { link("in/d", at("out/deep")); link("out/deep/l", "../new"); return at("in/d/l"); }, () => at("out/new")],
    ["N5 폴더 링크를 거쳐 되올라가는 링크", () => { link("in/d", at("out/deep")); return link("in/l", "d/../new"); }, () => at("out/new")],
  ])("PM-04 PM-06 %s — 판정한 곳이 커널이 만든 곳이다", (_name, make, expected) => {
    const target = make();
    const judged = realpathOrSelf(target);
    expect(judged).toBe(expected());
    expect(resolveShellPath(target, "full")).toBe(judged); // N10
    expect(writeThrough(target)).toEqual({ made: judged });
    expect(realpathOrSelf(target)).toBe(judged);
  });

  it("N3 없는 폴더를 가리키는 링크는 그 아래까지 대상으로 풀린다", () => {
    const folder = link("in/l", at("out/gone"));
    expect(realpathOrSelf(folder)).toBe(at("out/gone"));
    expect(realpathOrSelf(path.join(folder, "a/b.txt"))).toBe(at("out/gone/a/b.txt"));
    expect(realpathParentOrSelf(path.join(folder, "b.txt"))).toBe(at("out/gone/b.txt"));
  });

  it.runIf(process.platform === "darwin")("PM-06 데이터 볼륨 이름을 가리키는 끊긴 링크는 보통 이름이 된다", () => {
    expect(realpathOrSelf(link("in/l", `/System/Volumes/Data${at("out/new")}`))).toBe(at("out/new"));
  });

  it.runIf(process.platform === "darwin")("PM-06 부모가 `/.vol` 을 가리키는 링크면 지울 대상도 그 이름으로 드러난다", () => {
    const { dev, ino } = fs.statSync(at("out"), { bigint: true });
    link("in/l", `/.vol/${dev}/${ino}/gone`);
    expect(realpathParentOrSelf(at("in/l/x"))).toBe(`/.vol/${dev}/${ino}/gone/x`);
  });
});

describe("끝을 알 수 없는 링크는 열리지 않는다 (T-2066)", () => {
  it.each<[string, () => string]>([
    ["자기 자신", () => link("in/l", at("in/l"))],
    ["둘이 서로", () => { link("in/m", "l"); return link("in/l", "m"); }],
    ["자기 아래", () => link("in/l", "l/x")],
    ["없는 칸과 `..` 을 거친 자기 자신", () => link("in/l", "gone/../l")],
  ])("N6 도는 링크(%s)는 끝나고, 돌려준 이름도 열리지 않는다", (_name, make) => {
    const target = make();
    const judged = realpathOrSelf(target);
    expect(judged).toBe(target);
    expect(writeThrough(judged)).toHaveProperty("failed");
    expect(fs.readdirSync(at("out"))).toEqual(["deep", "other"]);
  });

  it.each([1, 31, 32, 39, 40, 41, 100])("N7 링크 %i 개가 이어져도 판정하지 않은 곳에 파일이 생기지 않는다", (length) => {
    for (let i = 1; i < length; i++) link(`in/l${String(i)}`, `l${String(i + 1)}`);
    link(`in/l${String(length)}`, at("out/new"));
    const judged = realpathOrSelf(at("in/l1"));
    // 도구는 돌려준 이름을 연다 — 열리면 그 이름이 곧 만들어진 곳이어야 한다.
    const result = writeThrough(judged);
    if ("made" in result) expect(result.made).toBe(judged);
    else {
      expect(result.failed).toBe("ELOOP");
      expect(fs.existsSync(at("out/new"))).toBe(false);
    }
    // 판정한 이름을 연 뒤에도 링크를 직접 연 결과가 판정과 갈라지지 않는다.
    fs.rmSync(at("out/new"), { force: true });
    const direct = writeThrough(at("in/l1"));
    if ("made" in direct) expect(direct.made).toBe(judged);
  });
});

describe("바뀌지 않는 것 (T-2066)", () => {
  it("N8 링크가 없는 경로의 값은 그대로이고 두 번 풀어도 같다", () => {
    fs.writeFileSync(at("in/file"), "x");
    link("folder", at("out"));
    for (const [given, expected] of [
      [at("in/none"), at("in/none")],
      [at("gone/a/b"), at("gone/a/b")],
      [at("in/file"), at("in/file")],
      [at("in/file/below"), at("in/file/below")],
      [at("folder/none"), at("out/none")],
      [at("folder/a/b"), at("out/a/b")],
      [`${root}/gone/../folder/none`, at("out/none")],
    ] as const) {
      expect(realpathOrSelf(given), given).toBe(expected);
      expect(realpathOrSelf(realpathOrSelf(given)), given).toBe(expected);
    }
  });

  it("N9 지우거나 옮길 항목은 링크 이름 그대로다 — 부모만 풀린다", () => {
    link("in/l", at("out/new"));
    link("folder", at("in"));
    expect(realpathParentOrSelf(at("in/l"))).toBe(at("in/l"));
    expect(realpathParentOrSelf(at("folder/l"))).toBe(at("in/l"));
    expect(resolveShellPath(at("folder/l"), "parent")).toBe(at("in/l"));
  });

  it("PM-06 N11 봉인 목록의 항목이 끊긴 링크여도 그 이름으로 적은 경로는 봉인이다", () => {
    const sealed = link("in/aws", at("out/unmounted"));
    const spec = normalizeSandboxSpec({
      writePaths: [at("in")],
      denyWritePaths: [sealed],
      denyReadPaths: [sealed],
      allowReadPaths: [],
      denyOutboundPorts: [],
      denyOutboundNetwork: false,
      denyUnlinkPaths: [],
      denyUnlinkRoots: [],
      broadWrite: null,
      narrowRead: null,
    });
    expect(spec.denyReadPaths).toEqual([at("out/unmounted")]);
    for (const named of [sealed, path.join(sealed, "credentials"), at("out/unmounted/credentials")]) {
      expect(isReadDenied(realpathOrSelf(named), spec), named).toBe(true);
    }
    expect(normalizeSandboxSpec(spec)).toEqual(spec);
  });
});

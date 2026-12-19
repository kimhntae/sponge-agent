/**
 * `listSubdirectories` — 폴더가 없으면 빈 목록, 그 밖의 오류는 숨기지 않고 던진다.
 *
 * "없음" 판정이 `error instanceof Error`에 기대면 e2e(`vmForks`)에서 깨진다 — 그 풀에서는 Node 내장 `fs`의
 * 오류가 바깥 realm의 `Error`라 `instanceof Error`가 거짓이다. 실제 프로세스·unit에서는 같은 realm이라 보이지
 * 않으므로, 여기서는 다른 realm에서 만든 오류를 `fs.readdirSync` 대역으로 던져 그 상황을 만든다.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listSubdirectories } from "../../../src/platform/fs/list-dirs.js";
import { foreignError } from "../../helpers/foreign-error.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

/** `fn`이 던진 값을 그대로 돌려준다. 던지지 않으면 `NOTHING`. */
const NOTHING = Symbol("nothing thrown");
function thrownBy(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return NOTHING;
}

describe("listSubdirectories", () => {
  let root: string;

  beforeEach(() => {
    root = makeTempDir("sponge-list-dirs-");
  });
  afterEach(() => {
    vi.restoreAllMocks();
    cleanupDir(root);
  });

  /** 하위 폴더 `x`가 있는 폴더 — 대역이 안 먹으면 결과가 `["x"]`가 되어 `[]` 단언이 실패한다. */
  function dirWithChild(): string {
    const dir = path.join(root, "with-child");
    fs.mkdirSync(path.join(dir, "x"), { recursive: true });
    return dir;
  }

  it("없는 폴더는 빈 목록이다", () => {
    expect(listSubdirectories(path.join(root, "missing"))).toEqual([]);
  });

  it("다른 realm에서 온 ENOENT도 빈 목록이다", () => {
    const dir = dirWithChild();
    const foreign = foreignError("ENOENT", -2);
    // 이 케이스가 재현하려는 상황: 같은 realm 검사(`instanceof Error`)로는 오류로 보이지 않는다.
    expect(foreign instanceof Error).toBe(false);
    expect(Object.prototype.toString.call(foreign)).toBe("[object Error]");
    expect((foreign as { code?: string }).code).toBe("ENOENT");

    const spy = vi.spyOn(fs, "readdirSync").mockImplementation(() => {
      throw foreign;
    });
    expect(listSubdirectories(dir)).toEqual([]);
    expect(spy).toHaveBeenCalled();
  });

  it("다른 realm에서 온 EACCES는 그대로 던진다", () => {
    const dir = dirWithChild();
    const foreign = foreignError("EACCES", -13);
    const spy = vi.spyOn(fs, "readdirSync").mockImplementation(() => {
      throw foreign;
    });
    expect(thrownBy(() => listSubdirectories(dir))).toBe(foreign);
    expect(spy).toHaveBeenCalled();
  });

  it("같은 realm의 EACCES는 그대로 던진다", () => {
    const dir = dirWithChild();
    const error = Object.assign(new Error("EACCES"), { code: "EACCES" });
    vi.spyOn(fs, "readdirSync").mockImplementation(() => {
      throw error;
    });
    expect(thrownBy(() => listSubdirectories(dir))).toBe(error);
  });

  it.each([["ENOENT"], [null], [undefined], [0]])("오류가 아닌 값(%s)은 그대로 던진다", (value) => {
    const dir = dirWithChild();
    vi.spyOn(fs, "readdirSync").mockImplementation(() => {
      throw value;
    });
    // 빈 목록도, 판정 중의 TypeError도 아니다 — 던진 값이 그 참조 그대로 올라온다.
    expect(thrownBy(() => listSubdirectories(dir))).toBe(value);
  });

  it("code가 ENOENT가 아닌 객체는 그대로 던진다", () => {
    const dir = dirWithChild();
    const plain = { code: "EACCES" };
    vi.spyOn(fs, "readdirSync").mockImplementation(() => {
      throw plain;
    });
    expect(thrownBy(() => listSubdirectories(dir))).toBe(plain);
  });

  it("정상 폴더는 하위 폴더만 이름순으로 돌려준다", () => {
    const dir = path.join(root, "normal");
    for (const name of ["b", "a", "c"]) fs.mkdirSync(path.join(dir, name), { recursive: true });
    fs.writeFileSync(path.join(dir, "f.txt"), "");
    expect(listSubdirectories(dir)).toEqual(["a", "b", "c"]);
  });
});

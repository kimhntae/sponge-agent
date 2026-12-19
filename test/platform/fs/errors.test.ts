/**
 * `isNotFound` — "없음"(`ENOENT`)은 `error.code`로만 판정한다.
 *
 * 다른 realm에서 만들어진 오류(e2e `vmForks`의 Node 내장 `fs` 오류)는 `instanceof Error`가 거짓이다.
 * 판정이 거기에 기대면 그 환경에서만 "없음"이 다른 오류로 분류된다.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { isNotFound, isReadRefused } from "../../../src/platform/fs/errors.js";
import { foreignError } from "../../helpers/foreign-error.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

function caught(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error("던지지 않았다");
}

describe("isNotFound", () => {
  it("실제 fs가 던진 ENOENT는 참이다", () => {
    const root = makeTempDir("sponge-is-not-found-");
    try {
      const error = caught(() => fs.readFileSync(path.join(root, "missing.txt"), "utf-8"));
      expect(isNotFound(error)).toBe(true);
    } finally {
      cleanupDir(root);
    }
  });

  it("다른 realm에서 온 ENOENT도 참이다", () => {
    const foreign = foreignError("ENOENT", -2);
    expect(foreign instanceof Error).toBe(false);
    expect(isNotFound(foreign)).toBe(true);
  });

  it("Error가 아닌 객체도 code가 ENOENT면 참이다", () => {
    expect(isNotFound({ code: "ENOENT" })).toBe(true);
  });

  it.each([
    ["EACCES", -13],
    ["EISDIR", -21],
    ["ENOTDIR", -20],
  ] as const)("다른 코드(%s)는 같은 realm이든 다른 realm이든 거짓이다", (code, errno) => {
    expect(isNotFound(Object.assign(new Error(code), { code }))).toBe(false);
    expect(isNotFound(foreignError(code, errno))).toBe(false);
  });

  it.each([[new Error("ENOENT")], [{ code: "enoent" }], [{ code: 2 }]])(
    "code가 없거나 정확히 ENOENT가 아니면(%o) 거짓이다",
    (value) => {
      expect(isNotFound(value)).toBe(false);
    },
  );

  it.each([[null], [undefined], ["ENOENT"], [0], [true]])("객체가 아닌 값(%s)은 던지지 않고 거짓이다", (value) => {
    expect(isNotFound(value)).toBe(false);
  });
});

describe("isNotFound — hasErrorCode 와 같은 code 칸 규칙 (T-586 D3)", () => {
  it.each([[{ code: "EEXIST" }], [null], ["ENOENT"]])("G20 isNotFound(%j) 는 false", (value) => {
    expect(isNotFound(value)).toBe(false);
  });
});

describe("isReadRefused (T-1955)", () => {
  it.each([
    ["EPERM", -1],
    ["EACCES", -13],
  ] as const)("F1 %s 는 같은 realm이든 다른 realm이든 참이다", (code, errno) => {
    expect(isReadRefused(Object.assign(new Error(code), { code }))).toBe(true);
    expect(isReadRefused(foreignError(code, errno))).toBe(true);
  });

  it.each([[{ code: "ENOENT" }], [{ code: "EIO" }], [{ code: "EISDIR" }], [{ code: "ELOOP" }], [null], ["EPERM"]])(
    "F1 %j 는 거부가 아니다",
    (value) => {
      expect(isReadRefused(value)).toBe(false);
    },
  );
});

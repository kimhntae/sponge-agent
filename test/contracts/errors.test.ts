/**
 * `contracts/errors.ts` — 던져진 값(`unknown`)에서 오류 code·표시 문구를 캐스트 없이 읽는다.
 *
 * code 는 `code` 칸으로만 판정한다 — 다른 realm 오류(e2e `vmForks`)는 `instanceof Error` 가 거짓이다.
 * T-732 에서 `platform/fs/errors.ts` 로부터 옮겼다(기대값 그대로).
 */
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { errorCode, errorMessage, hasErrorCode } from "../../src/contracts/errors.js";
import { foreignError } from "../helpers/foreign-error.js";
import { cleanupDir, makeTempDir } from "../helpers/temp-dir.js";

function caught(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error("던지지 않았다");
}

describe("hasErrorCode — 오류 code 칸으로만 판정한다 (T-586 D3)", () => {
  it("G15 실제 fs 의 EEXIST", () => {
    const dir = makeTempDir("has-error-code-");
    try {
      const target = path.join(dir, "f");
      fs.writeFileSync(target, "x");
      const err = caught(() => fs.writeFileSync(target, "y", { flag: "wx" }));
      expect(hasErrorCode(err, "EEXIST")).toBe(true);
    } finally {
      cleanupDir(dir);
    }
  });

  it("G16 다른 realm 의 오류도 code 가 맞으면 true", () => {
    const err = foreignError("EEXIST", -17);
    expect(err instanceof Error).toBe(false);
    expect(hasErrorCode(err, "EEXIST")).toBe(true);
  });

  it("G17 Error 가 아닌 객체도 code 칸이 맞으면 true", () => {
    expect(hasErrorCode({ code: "EEXIST" }, "EEXIST")).toBe(true);
  });

  it.each([[{ code: "ENOENT" }], [{}], [null], [undefined], ["EEXIST"], [42]])("G18 %j 는 EEXIST 가 아니고 던지지 않는다", (value) => {
    expect(() => hasErrorCode(value, "EEXIST")).not.toThrow();
    expect(hasErrorCode(value, "EEXIST")).toBe(false);
  });

});

describe("errorCode — 문자열 code 칸만 돌려준다 (T-677)", () => {
  it("C1 string code 는 그 값", () => {
    expect(errorCode(Object.assign(new Error("x"), { code: "ENOENT" }))).toBe("ENOENT");
  });

  it("C2 빈 문자열 code 도 그대로 돌려준다 (undefined 로 바꾸지 않는다)", () => {
    expect(errorCode({ code: "" })).toBe("");
  });

  it.each([[{ code: 42 }], [{ code: null }]])("C3 문자열이 아닌 code(%j)는 undefined", (value) => {
    expect(errorCode(value)).toBeUndefined();
  });

  it.each([[new Error("x")], [{}]])("C4 code 칸이 없으면(%o) undefined", (value) => {
    expect(errorCode(value)).toBeUndefined();
  });

  it.each([[undefined], [null], ["ENOENT"], [7]])("C5 객체가 아닌 값(%s)은 던지지 않고 undefined", (value) => {
    expect(() => errorCode(value)).not.toThrow();
    expect(errorCode(value)).toBeUndefined();
  });

  it("C6 다른 realm 의 오류에서도 code 를 읽는다", () => {
    const err: unknown = vm.runInNewContext('Object.assign(new Error("x"), { code: "EEXIST" })');
    expect(err instanceof Error).toBe(false);
    expect(errorCode(err)).toBe("EEXIST");
    expect(hasErrorCode(err, "EEXIST")).toBe(true);
  });
});

describe("errorMessage — Error 면 message, 아니면 String (T-677)", () => {
  it("C8 Error 의 message", () => {
    expect(errorMessage(new Error("boom"))).toBe("boom");
  });

  it("C9 빈 message 도 그대로 (String 으로 대체하지 않는다)", () => {
    expect(errorMessage(new Error(""))).toBe("");
  });

  it.each([
    ["plain", "plain"],
    [42, "42"],
    [undefined, "undefined"],
    [null, "null"],
    [{ a: 1 }, "[object Object]"],
  ] as Array<[unknown, string]>)("C10 Error 가 아닌 값 %j 는 String(x) 와 같다", (value, expected) => {
    expect(errorMessage(value)).toBe(expected);
    expect(errorMessage(value)).toBe(String(value));
  });

  it("C11 다른 realm 의 Error 는 String(e) 로 — 옛 사본 식과 같은 값", () => {
    const err: unknown = vm.runInNewContext('new Error("m")');
    expect(err instanceof Error).toBe(false);
    expect(errorMessage(err)).toBe("Error: m");
    expect(errorMessage(err)).toBe(String(err));
  });

  it("C12 Error 서브클래스와 getter message", () => {
    expect(errorMessage(new TypeError("t"))).toBe("t");
    class Lazy extends Error {
      override get message(): string {
        return "from getter";
      }
    }
    expect(errorMessage(new Lazy())).toBe("from getter");
  });
});

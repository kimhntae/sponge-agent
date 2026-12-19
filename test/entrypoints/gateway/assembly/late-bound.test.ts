import { describe, it, expect } from "vitest";
import { createLateBound } from "../../../../src/entrypoints/gateway/assembly/late-bound.js";

describe("LateBound", () => {
  it("비어 있는 셀의 get()은 undefined이고 던지지 않는다", () => {
    expect(createLateBound<string>().get()).toBeUndefined();
  });

  it("set 뒤 get()·require()는 같은 참조를 돌려준다", () => {
    const cell = createLateBound<{ a: number }>();
    const value = { a: 1 };
    cell.set(value);
    expect(cell.get()).toBe(value);
    expect(cell.require("x")).toBe(value);
  });

  it("비어 있는 셀의 require()는 넘긴 이름을 넣어 던진다", () => {
    expect(() => createLateBound<number>().require("sessionExecutor")).toThrow(/sessionExecutor/);
    expect(() => createLateBound<number>().require("wsServer")).toThrow(/wsServer/);
  });

  it("두 번째 set은 같은 값이어도 던지고, 첫 값은 그대로다", () => {
    const cell = createLateBound<string>();
    cell.set("a");
    expect(() => cell.set("b")).toThrow();
    expect(() => cell.set("a")).toThrow();
    expect(cell.get()).toBe("a");
  });

  it.each([0, "", false, null])("falsy 값 %j도 채운 것으로 본다", (falsy) => {
    const cell = createLateBound<unknown>();
    cell.set(falsy);
    expect(cell.get()).toBe(falsy);
    expect(cell.require("x")).toBe(falsy);
  });

  it("셀은 서로 독립이다", () => {
    const first = createLateBound<number>();
    const second = createLateBound<number>();
    first.set(1);
    expect(second.get()).toBeUndefined();
    expect(() => second.require("second")).toThrow();
  });

  it("require가 던진 뒤에도 셀은 비어 있다", () => {
    const cell = createLateBound<number>();
    expect(() => cell.require("x")).toThrow();
    expect(cell.get()).toBeUndefined();
  });

  it("set(undefined)도 채운 것이다 — 두 번째 set은 던지고 require는 undefined를 돌려준다", () => {
    const cell = createLateBound<string | undefined>();
    cell.set(undefined);
    expect(cell.require("defaultProfile")).toBeUndefined();
    expect(() => cell.set("x")).toThrow();
  });
});

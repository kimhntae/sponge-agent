import { describe, expect, it } from "vitest";
import { applyMergePatch } from "../../../src/core/config/merge-patch.js";

type Obj = Record<string, unknown>;

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

describe("applyMergePatch — RFC 7396", () => {
  it("M1 중첩 한 칸만 패치해도 형제(agents.list)가 남는다", () => {
    const target = { agents: { list: [{ id: "a" }], defaults: { model: "x" } } };
    expect(applyMergePatch(target, { agents: { defaults: { model: "y" } } })).toEqual({
      agents: { list: [{ id: "a" }], defaults: { model: "y" } },
    });
  });

  it("M2 배열은 통째로 교체한다", () => {
    expect(applyMergePatch({ a: [1, 2] }, { a: [3] })).toEqual({ a: [3] });
  });

  it("M3 배열 속 객체도 병합하지 않고 교체한다", () => {
    expect(applyMergePatch({ a: [{ x: 1 }] }, { a: [{ y: 2 }] })).toEqual({ a: [{ y: 2 }] });
  });

  it("M4 원시값은 교체하고 새 키는 더한다", () => {
    expect(applyMergePatch({ a: 1, b: "s" }, { a: 2, c: true })).toEqual({ a: 2, b: "s", c: true });
  });

  it("M5 null 은 그 키를 지운다 — 최상위·중첩·없는 키·새 하위 객체 안", () => {
    const top = applyMergePatch({ a: 1, b: 2 }, { a: null });
    expect(top).toEqual({ b: 2 });
    expect("a" in top).toBe(false);

    const nested = applyMergePatch({ a: { b: 1, c: 2 } }, { a: { b: null } });
    expect(nested).toEqual({ a: { c: 2 } });
    expect("b" in (nested["a"] as Obj)).toBe(false);

    const missing = applyMergePatch({}, { z: null });
    expect(missing).toEqual({});
    expect("z" in missing).toBe(false);

    const fresh = applyMergePatch({}, { a: { b: null, c: 1 } });
    expect(fresh).toEqual({ a: { c: 1 } });
    expect("b" in (fresh["a"] as Obj)).toBe(false);
  });

  it("M6 대상 값이 객체가 아니면 {} 로 보고 병합한다", () => {
    expect(applyMergePatch({ a: "x" }, { a: { b: 1 } })).toEqual({ a: { b: 1 } });
    expect(applyMergePatch({ a: [1] }, { a: { b: 1 } })).toEqual({ a: { b: 1 } });
    expect(applyMergePatch({ a: null }, { a: { b: 1 } })).toEqual({ a: { b: 1 } });
  });

  it("M7 객체를 원시값·배열로 바꾼다", () => {
    expect(applyMergePatch({ a: { b: 1 } }, { a: 5 })).toEqual({ a: 5 });
    expect(applyMergePatch({ a: { b: 1 } }, { a: [1] })).toEqual({ a: [1] });
  });

  it("M8 빈 패치는 대상과 같은 값을 돌려주고 대상을 바꾸지 않는다", () => {
    const target = { a: { b: 1 } };
    const before = structuredClone(target);
    expect(applyMergePatch(target, {})).toEqual(target);
    expect(target).toEqual(before);
  });

  it("M9 입력을 바꾸지 않는다 — 깊이 얼린 입력으로도 동작", () => {
    const cases: Array<[Obj, Obj, Obj]> = [
      [
        { agents: { list: [{ id: "a" }], defaults: { model: "x" } } },
        { agents: { defaults: { model: "y" } } },
        { agents: { list: [{ id: "a" }], defaults: { model: "y" } } },
      ],
      [{ a: { b: 1, c: 2 } }, { a: { b: null } }, { a: { c: 2 } }],
    ];
    for (const [target, patch, expected] of cases) {
      const targetBefore = structuredClone(target);
      const patchBefore = structuredClone(patch);
      deepFreeze(target);
      deepFreeze(patch);
      expect(applyMergePatch(target, patch)).toEqual(expected);
      expect(target).toEqual(targetBefore);
      expect(patch).toEqual(patchBefore);
    }
  });

  it("M10 결과는 입력과 참조를 나누지 않는다(패치된 경로·패치에서 온 객체)", () => {
    const target = { agents: { list: [{ id: "a" }], defaults: { model: "x" } } };
    const result = applyMergePatch(target, { agents: { defaults: { model: "y" } } });
    expect(result).not.toBe(target);
    expect(result["agents"]).not.toBe(target.agents);

    const patch = { a: { b: { c: 1 } } };
    const fromPatch = applyMergePatch({}, patch);
    const a = fromPatch["a"] as Obj;
    expect(a).not.toBe(patch.a);
    expect(a["b"]).not.toBe(patch.a.b);
    (a["b"] as Obj)["c"] = 2;
    expect(patch.a.b.c).toBe(1);
  });

  it("M11 최상위 __proto__ 키는 프로토타입을 바꾸지 않고 own 키로 남는다", () => {
    const patch = JSON.parse('{"__proto__":{"polluted":true}}') as Obj;
    const result = applyMergePatch({}, patch);
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    expect((({}) as Obj)["polluted"]).toBeUndefined();
    expect(Object.hasOwn(result, "__proto__")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(result, "__proto__")).toMatchObject({
      enumerable: true,
      writable: true,
      configurable: true,
    });
    const roundTrip = JSON.parse(JSON.stringify(result)) as Obj;
    expect(Object.hasOwn(roundTrip, "__proto__")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(roundTrip, "__proto__")?.value).toEqual({ polluted: true });
  });

  it("M12 중첩 __proto__·constructor 키도 오염 없이 own 키로 남는다", () => {
    const nested = applyMergePatch({}, JSON.parse('{"a":{"__proto__":{"x":1}}}') as Obj);
    const a = nested["a"] as Obj;
    expect(Object.getPrototypeOf(a)).toBe(Object.prototype);
    expect(Object.hasOwn(a, "__proto__")).toBe(true);

    const ctor = applyMergePatch({}, { constructor: { prototype: { p: 1 } } });
    expect((Object.prototype as Obj)["p"]).toBeUndefined();
    expect(Object.hasOwn(ctor, "constructor")).toBe(true);
  });

  // RFC 7396 Appendix A — rows whose target and patch are both objects.
  it.each<[Obj, Obj, Obj]>([
    [{ a: "b" }, { a: "c" }, { a: "c" }],
    [{ a: "b" }, { b: "c" }, { a: "b", b: "c" }],
    [{ a: "b" }, { a: null }, {}],
    [{ a: "b", b: "c" }, { a: null }, { b: "c" }],
    [{ a: ["b"] }, { a: "c" }, { a: "c" }],
    [{ a: "c" }, { a: ["b"] }, { a: ["b"] }],
    [{ a: { b: "c" } }, { a: { b: "d", c: null } }, { a: { b: "d" } }],
    [{ a: [{ b: "c" }] }, { a: [1] }, { a: [1] }],
    [{ e: null }, { a: 1 }, { e: null, a: 1 }],
    [{}, { a: { bb: { ccc: null } } }, { a: { bb: {} } }],
  ])("M13 RFC 7396 부록 A: %j + %j → %j", (target, patch, expected) => {
    expect(applyMergePatch(target, patch)).toEqual(expected);
  });
});

import { describe, expect, it } from "vitest";
import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { asRecord, isRecord, parseJsonRecord, parserFor } from "../../src/contracts/parse.js";

const Schema = Type.Object(
  { name: Type.String({ minLength: 1 }), count: Type.Optional(Type.Number({ minimum: 1 })) },
  { additionalProperties: false },
);
const parse = parserFor(Schema);

describe("parserFor", () => {
  it("통과하면 받은 값을 그대로 돌려준다 — 복사하거나 기본값을 채우지 않는다", () => {
    const input = { name: "a" };
    const parsed = parse(input);
    expect(parsed).toEqual({ ok: true, value: { name: "a" } });
    expect(parsed.ok && parsed.value).toBe(input);
  });

  it("거부하면 스키마 라이브러리가 보고한 path·message를 순서대로 싣는다 — 호출부의 오류 문구가 여기서 나온다", () => {
    const input = { name: "", count: 0, extra: true };
    const parsed = parse(input);
    const expected = [...Value.Errors(Schema, input)].map((e) => ({ path: e.path, message: e.message }));
    expect(expected.length).toBeGreaterThan(1);
    expect(parsed).toEqual({ ok: false, issues: expected });
  });
});

describe("isRecord — contracts 안 객체 가드 하나 (T-554 I6)", () => {
  it("T12 평범한 객체·프로토타입 없는 객체만 true, 배열·null·원시값은 false", () => {
    expect(isRecord({})).toBe(true);
    expect(isRecord([])).toBe(false);
    expect(isRecord(null)).toBe(false);
    expect(isRecord("x")).toBe(false);
    expect(isRecord(1)).toBe(false);
    expect(isRecord(Object.create(null))).toBe(true);
  });
});

describe("asRecord — isRecord 위의 한 줄 (T-586 D1)", () => {
  it("G1 record 면 받은 값 그대로(같은 참조) 돌려준다 — 복사하지 않는다", () => {
    const plain = { a: 1 };
    const bare: Record<string, unknown> = Object.create(null);
    expect(asRecord(plain)).toBe(plain);
    expect(asRecord(bare)).toBe(bare);
  });

  it.each([[[]], [null], [undefined], ["x"], [0], [true]])("G2 record 가 아닌 %j 는 undefined", (value) => {
    expect(asRecord(value)).toBeUndefined();
  });
});

describe("parseJsonRecord — 받은 프레임·줄 하나를 레코드로 (T-712 D1)", () => {
  it("T712-P1 레코드 JSON 이면 그 값을 돌려준다", () => {
    expect(parseJsonRecord('{"a":1}')).toEqual({ ok: true, value: { a: 1 } });
  });

  it.each([["not json"], [""], ['{"a":']])("T712-P2 JSON 이 아닌 %j 는 not-json — 던지지 않는다", (text) => {
    expect(parseJsonRecord(text)).toEqual({ ok: false, reason: "not-json" });
  });

  it.each([["null"], ["[1]"], ["[]"], ['"s"'], ["3"], ["true"]])("T712-P3 레코드가 아닌 JSON %j 는 not-record", (text) => {
    expect(parseJsonRecord(text)).toEqual({ ok: false, reason: "not-record" });
  });

  it("T712-P4 SyntaxError 가 아닌 오류는 삼키지 않고 그대로 던진다", () => {
    const hostile = { toString(): string { throw new Error("boom"); } } as unknown as string;
    expect(() => parseJsonRecord(hostile)).toThrow("boom");
  });

  it.each([['{"a":1}'], ["{}"], ["null"], ["[1]"], ['"s"'], ["3"]])("T712-P5 %j 의 ok 는 isRecord(JSON.parse) 와 같다", (text) => {
    expect(parseJsonRecord(text).ok).toBe(isRecord(JSON.parse(text)));
  });
});

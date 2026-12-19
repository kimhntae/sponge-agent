/**
 * JSONL 줄 단위 읽기 도우미 (T-1546 §5 J1~J8) — 파일 없이 텍스트만.
 */
import { describe, expect, it } from "vitest";
import type { ParseResult } from "../../../src/contracts/parse.js";
import * as jsonLines from "../../../src/platform/fs/json-lines.js";
import {
  IGNORE_LINE,
  jsonLineFormat,
  parseJsonLine,
  parseJsonLines,
  type JsonLineFormat,
  type JsonLineParser,
} from "../../../src/platform/fs/json-lines.js";

type Rec = { n: number };

const parseRec: JsonLineParser<Rec> = (value): ParseResult<Rec> | typeof IGNORE_LINE => {
  if (typeof value === "object" && value !== null && "skip" in value) return IGNORE_LINE;
  if (typeof value === "object" && value !== null && "n" in value && typeof value.n === "number") {
    return { ok: true, value: { n: value.n } };
  }
  return { ok: false, issues: [{ path: "/n", message: "expected number" }] };
};

const REC: JsonLineFormat<Rec> = jsonLineFormat({ version: 1, steps: {}, parse: parseRec });

const ok = (n: number) => JSON.stringify({ n });
const text = (...lines: string[]) => `${lines.join("\n")}\n`;

describe("parseJsonLines", () => {
  it("J1 정상 줄은 원래 순서로, 건너뛴 줄 0", () => {
    expect(parseJsonLines(text(ok(1), ok(2), ok(3)), REC)).toEqual({ values: [{ n: 1 }, { n: 2 }, { n: 3 }], skipped: 0, newer: 0, older: 0 });
  });

  it("J2 빈 줄·공백만 있는 줄·끝의 개행은 세지 않는다", () => {
    expect(parseJsonLines(`${ok(1)}\n\n   \n${ok(2)}\n`, REC)).toEqual({ values: [{ n: 1 }, { n: 2 }], skipped: 0, newer: 0, older: 0 });
  });

  it("J3 찢긴 줄은 세고 나머지는 읽는다", () => {
    expect(parseJsonLines(text(ok(1), '{"a":', ok(2)), REC)).toEqual({ values: [{ n: 1 }, { n: 2 }], skipped: 1, newer: 0, older: 0 });
  });

  it("J3b JSON 이지만 파서가 거부한 줄도 센다", () => {
    expect(parseJsonLines(text(ok(1), JSON.stringify({ n: "x" })), REC)).toEqual({ values: [{ n: 1 }], skipped: 1, newer: 0, older: 0 });
  });

  it("J4 IGNORE_LINE 줄은 값에도 셈에도 없다", () => {
    expect(parseJsonLines(text(JSON.stringify({ skip: 1 }), ok(1)), REC)).toEqual({ values: [{ n: 1 }], skipped: 0, newer: 0, older: 0 });
  });

  it("J5 파서가 던진 다른 예외는 삼키지 않는다", () => {
    const throwing: JsonLineParser<Rec> = () => {
      throw new TypeError("parser bug");
    };
    expect(() => parseJsonLines(text(ok(1)), jsonLineFormat({ version: 1, steps: {}, parse: throwing }))).toThrow(TypeError);
  });

  it("J6 newestFirst 면 끝 줄부터", () => {
    expect(parseJsonLines(text(ok(1), ok(2), ok(3)), REC, { newestFirst: true }).values).toEqual([{ n: 3 }, { n: 2 }, { n: 1 }]);
  });

  it("J7 limit 을 채운 뒤의 줄은 읽지 않아 세지 않는다", () => {
    expect(parseJsonLines(text("bad", ok(1), ok(2), ok(3)), REC, { newestFirst: true, limit: 2 })).toEqual({
      values: [{ n: 3 }, { n: 2 }],
      skipped: 0,
      newer: 0,
      older: 0,
    });
  });

  it("J7b limit 을 채우기 전의 깨진 줄은 센다", () => {
    expect(parseJsonLines(text(ok(1), ok(2), "bad", ok(3)), REC, { newestFirst: true, limit: 2 })).toEqual({
      values: [{ n: 3 }, { n: 2 }],
      skipped: 1,
      newer: 0,
      older: 0,
    });
  });
});

describe("parseJsonLine", () => {
  it("J8 한 줄 — 값 / 깨짐 / 무시를 구분한다", () => {
    expect(parseJsonLine(ok(7), REC)).toEqual({ kind: "ok", value: { n: 7 } });
    expect(parseJsonLine("{torn", REC)).toEqual({ kind: "bad" });
    expect(parseJsonLine(JSON.stringify({ n: "x" }), REC)).toEqual({ kind: "bad" });
    expect(parseJsonLine(JSON.stringify({ skip: 1 }), REC)).toEqual({ kind: "ignored" });
    expect(parseJsonLine("  ", REC)).toEqual({ kind: "ignored" });
  });
});

describe("줄 판 (T-1737)", () => {
  const seen: unknown[] = [];
  const spying: JsonLineFormat<Rec> = jsonLineFormat({
    version: 1,
    steps: {},
    parse: (value) => {
      seen.push(value);
      return parseRec(value);
    },
  });

  it("T-1737 J9 v 없는 줄은 1판 — 셋 다 읽고 깨짐·더 새 0", () => {
    expect(parseJsonLines(text(ok(1), ok(2), ok(3)), REC)).toEqual({ values: [{ n: 1 }, { n: 2 }, { n: 3 }], skipped: 0, newer: 0, older: 0 });
  });

  it("T-1737 J10 v:1 한 줄 + v:2 두 줄 + 깨진 줄 — 셈이 섞이지 않는다", () => {
    const lines = text(JSON.stringify({ v: 1, n: 1 }), JSON.stringify({ v: 2, n: 2 }), JSON.stringify({ v: 2, x: true }), "{torn");
    expect(parseJsonLines(lines, REC)).toEqual({ values: [{ n: 1 }], skipped: 1, newer: 2, older: 0 });
  });

  it("T-1737 J11 더 새 줄은 파서에 넘기지 않는다", () => {
    seen.length = 0;
    const read = parseJsonLines(text(JSON.stringify({ v: 2, n: "not a number" })), spying);
    expect(seen).toHaveLength(0);
    expect(read).toEqual({ values: [], skipped: 0, newer: 1, older: 0 });
  });

  it("T-1737 J12 빈 줄·마지막 개행은 지금처럼 무시", () => {
    expect(parseJsonLines(`${JSON.stringify({ v: 2 })}\n\n  \n`, REC)).toEqual({ values: [], skipped: 0, newer: 1, older: 0 });
  });

  it("T-1737 J13 v:1 줄을 파서가 IGNORE_LINE 으로 — ignored, 더 새 0", () => {
    expect(parseJsonLines(text(JSON.stringify({ v: 1, skip: 1 }), ok(1)), REC)).toEqual({ values: [{ n: 1 }], skipped: 0, newer: 0, older: 0 });
  });

  it("T-1737 J14 한 줄 — v:2 는 newer 종류", () => {
    expect(parseJsonLine(JSON.stringify({ v: 2, n: 1 }), REC)).toEqual({ kind: "newer" });
    expect(parseJsonLine(JSON.stringify({ v: 2, n: 1 }), jsonLineFormat({ version: 2, steps: { 1: (raw) => raw }, parse: parseRec }))).toEqual({ kind: "ok", value: { n: 1 } });
  });

  it("T-1737 J15 판 없이 부를 수 없다(타입)", () => {
    // @ts-expect-error — the line file's version is required (a bare parser is not a format)
    expect(() => parseJsonLines(text(ok(1)), parseRec)).toThrow();
  });
});

describe("낮은 판 줄을 읽을 때 올린다 (T-1755)", () => {
  const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);

  /** 1판 `{ old }` → 2판 `{ v: 2, n }`. 파서는 2판 모양만 받고, `old: "boom"` 이면 단계가 던진다. */
  function v2Format(parse?: JsonLineParser<Rec>) {
    const stepped: unknown[] = [];
    const parsed: unknown[] = [];
    const format = jsonLineFormat<Rec>({
      version: 2,
      steps: {
        1: (raw) => {
          stepped.push(raw);
          if (!isObject(raw)) return raw;
          if (raw.old === "boom") throw new Error("boom");
          return raw.skip === undefined ? { v: 2, n: raw.old } : { ...raw, v: 2 };
        },
      },
      parse: (value) => {
        parsed.push(value);
        if (parse !== undefined) return parse(value);
        return isObject(value) && value.v === 2 ? parseRec(value) : { ok: false, issues: [{ path: "/v", message: "expected 2" }] };
      },
    });
    return { format, stepped, parsed };
  }
  const old = (value: unknown) => JSON.stringify({ old: value });
  const oldV1 = (value: unknown) => JSON.stringify({ v: 1, old: value });
  const v2 = (n: unknown) => JSON.stringify({ v: 2, n });
  const v3 = JSON.stringify({ v: 3, future: true });

  it("T-1755 J16 v 없는 줄·v:1 줄은 올려 읽고 v:2 줄은 그대로 읽는다", () => {
    const { format, stepped } = v2Format();
    expect(parseJsonLines(text(old(1), oldV1(2), v2(3)), format)).toEqual({
      values: [{ n: 1 }, { n: 2 }, { n: 3 }],
      skipped: 0,
      newer: 0,
      older: 0,
    });
    expect(stepped).toHaveLength(2);
  });

  it("T-1755 J17 v:3 줄은 더 새 줄 — 단계에도 파서에도 가지 않는다", () => {
    const { format, stepped, parsed } = v2Format();
    expect(parseJsonLines(text(old(1), oldV1(2), v2(3), v3), format)).toMatchObject({ newer: 1, older: 0, skipped: 0 });
    expect([...stepped, ...parsed]).not.toContainEqual(JSON.parse(v3));
  });

  it("T-1755 J18 단계가 던지면 그 줄만 따로 세고 앞뒤 줄은 읽는다", () => {
    expect(parseJsonLines(text(old(1), old("boom"), old(2)), v2Format().format)).toEqual({
      values: [{ n: 1 }, { n: 2 }],
      skipped: 0,
      newer: 0,
      older: 1,
    });
  });

  it("T-1755 J19 올린 값을 파서가 거절하면 깨진 줄이 아니라 older 다", () => {
    expect(parseJsonLines(text(old("not a number")), v2Format().format)).toEqual({ values: [], skipped: 0, newer: 0, older: 1 });
  });

  it("T-1755 J20 올린 값이 IGNORE_LINE 이면 어디에도 세지 않는다", () => {
    const raw = JSON.stringify({ skip: 1 });
    expect(parseJsonLine(raw, v2Format().format)).toEqual({ kind: "ignored" });
    expect(parseJsonLines(text(raw), v2Format().format)).toEqual({ values: [], skipped: 0, newer: 0, older: 0 });
  });

  it("T-1755 J21 깨짐·더 새·못 올림을 섞지 않고 센다", () => {
    expect(parseJsonLines(text(v2(1), "{torn", v2("bad"), v3, old("boom")), v2Format().format)).toEqual({
      values: [{ n: 1 }],
      skipped: 2,
      newer: 1,
      older: 1,
    });
  });

  it("T-1755 J22 한 줄 — 올리지 못한 줄은 이유 없이 older", () => {
    expect(parseJsonLine(old("boom"), v2Format().format)).toEqual({ kind: "older" });
    expect(parseJsonLine(old("not a number"), v2Format().format)).toEqual({ kind: "older" });
  });

  it("T-1755 J23 판을 알 수 없는 줄은 단계 없이 파서가 원래 값으로 판정한다", () => {
    const { format, stepped, parsed } = v2Format(() => ({ ok: false, issues: [] }));
    const lines = [{ v: 0, n: 1 }, { v: "1", n: 1 }, [1]];
    expect(parseJsonLines(text(...lines.map((value) => JSON.stringify(value))), format)).toEqual({
      values: [],
      skipped: 3,
      newer: 0,
      older: 0,
    });
    expect(parsed).toEqual(lines);
    expect(stepped).toEqual([]);
  });

  it("T-1755 J24 올린 값을 받은 파서가 던진 예외는 삼키지 않는다", () => {
    const { format } = v2Format(() => {
      throw new TypeError("parser bug");
    });
    expect(() => parseJsonLines(text(old(1)), format)).toThrow(TypeError);
  });

  it("T-1755 J25 못 올린 줄은 limit 을 차지하지 않고, limit 을 채운 뒤에는 세지 않는다", () => {
    const options = { newestFirst: true, limit: 1 };
    const { format } = v2Format();
    expect(parseJsonLines(text(old(1), old("boom")), format, options)).toMatchObject({ values: [{ n: 1 }], older: 1 });
    expect(parseJsonLines(text(old("boom"), old(1)), format, options)).toMatchObject({ values: [{ n: 1 }], older: 0 });
  });
});

describe("jsonLineFormat — 단계 없이 판을 올릴 수 없다 (T-1755)", () => {
  const same = (raw: unknown) => raw;

  it("T-1755 JF1 빠진 단계가 있으면 만들 때 던진다", () => {
    expect(() => jsonLineFormat({ version: 2, steps: {}, parse: parseRec })).toThrow();
    expect(() => jsonLineFormat({ version: 3, steps: { 2: same }, parse: parseRec })).toThrow();
    expect(jsonLineFormat({ version: 1, steps: {}, parse: parseRec }).version).toBe(1);
    expect(jsonLineFormat({ version: 3, steps: { 1: same, 2: same }, parse: parseRec }).version).toBe(3);
  });

  it("T-1755 JF2 객체 리터럴은 형식이 아니다(타입)", () => {
    // @ts-expect-error — a format is made only by jsonLineFormat
    const literal: JsonLineFormat<Rec> = { version: 1, steps: {}, parse: parseRec };
    expect(literal).toBeDefined();
  });

  it("T-1755 JF3 형식을 펼친 값은 형식이 아니다(타입)", () => {
    // @ts-expect-error — a spread skips the step check
    const raised: JsonLineFormat<Rec> = { ...REC, version: 2 };
    // @ts-expect-error — a spread skips the step check
    const copied: JsonLineFormat<Rec> = { ...REC };
    expect([raised, copied]).toHaveLength(2);
  });

  it("T-1755 JF4 형식의 클래스는 값으로 내보내지 않는다", () => {
    expect(REC.constructor).not.toBe(Object);
    expect(Object.values(jsonLines)).not.toContain(REC.constructor);
  });
});

/**
 * `findJsonSyntaxError` — 판정(받는다/거절한다)은 `JSON.parse` 와 같고, 위치는 처음 틀린 글자(중간에 끝났으면 길이)다.
 *
 * V8 의 오류 문장은 여기 대조 기준에서만 읽는다 — 제품 코드는 읽지 않는다.
 */
import { describe, expect, it } from "vitest";
import { findJsonSyntaxError, findJsonSyntaxPosition } from "../../../src/core/text/json-syntax-error.js";
import { startCpuTimer } from "../../helpers/cpu-time.js";

const END_OF_INPUT = "Unexpected end of JSON input";

type Parsed = { readonly ok: true } | { readonly ok: false; readonly message: string; readonly position?: number };

function parse(text: string): Parsed {
  try {
    JSON.parse(text);
    return { ok: true };
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    const position = /JSON at position (\d+)/.exec(error.message)?.[1];
    return { ok: false, message: error.message, ...(position === undefined ? {} : { position: Number(position) }) };
  }
}

/** `prefix` 가 JSON 문서이거나, 더 이어 쓰면 문서가 될 수 있다고 V8 이 말한다. */
function viable(prefix: string): boolean {
  const result = parse(prefix);
  return result.ok || result.message === END_OF_INPUT || result.position === prefix.length;
}

/** `JSON.parse` 와 어긋난 점. 같으면 `undefined`. */
function disagreement(text: string): string | undefined {
  const found = findJsonSyntaxError(text);
  const result = parse(text);
  const fail = (why: string): string => `${why}: ${JSON.stringify(text)} → ${String(found)}`;
  if (result.ok) return found === undefined ? undefined : fail("파서는 받는다");
  if (found === undefined) return fail("파서는 거절한다");
  if (found < 0 || found > text.length) return fail("범위 밖");
  if (!viable(text.slice(0, found))) return fail("앞부분부터 틀렸다");
  if (found < text.length && viable(text.slice(0, found + 1))) return fail("처음 틀린 글자가 아니다");
  if (result.position !== undefined && result.position !== found) return fail(`V8 위치 ${result.position}`);
  if (result.message === END_OF_INPUT && found !== text.length) return fail("입력 끝이 아니다");
  return undefined;
}

describe("T-1721 오류 종류별 위치", () => {
  it.each<[string, number]>([
    ["", 0],
    ["   ", 3],
    ["\uFEFF{}", 0],
    ["\u00a0{}", 0],
    ["\u000b1", 0],
    ["// c\n{}", 0],
    ["NaN", 0],
    ["'a'", 0],
    [".5", 0],
    ["+1", 0],
    ["-Infinity", 1],
    ["-a", 1],
    ["-", 1],
    ["01", 1],
    ["1.", 2],
    ["1.e1", 2],
    ["1e", 2],
    ["1e+", 3],
    ["tru", 3],
    ["trux", 3],
    ["{} x", 3],
    ["{a:1}", 1],
    ['{"a" 1}', 5],
    ['{"a":1,}', 7],
    ["[1,]", 3],
    ['{"a":1', 6],
    ["[", 1],
    ['"abc', 4],
    ['"a\\', 3],
    ['"\\q"', 2],
    ['"\\u12G4"', 5],
    ['"\\u1', 4],
    ['"a\u0001"', 2],
  ])("%j → %i", (text, offset) => {
    expect(findJsonSyntaxError(text)).toBe(offset);
  });
});

describe("T-1721 받는 입력", () => {
  it.each([
    "{}",
    "[]",
    '""',
    "0",
    "-0",
    "-12.50e+3",
    "1E-2",
    "true",
    "false",
    "null",
    ' \t\r\n{"a": 1} \t\r\n',
    '"\\" \\\\ \\/ \\b \\f \\n \\r \\t \\uAbCd"',
    '"\u007f\u2028\u2029\ud800😀"',
    '{"a":1,"a":2}',
    '{"a":[{"b":{}},[[]],null],"c":{"d":[1,2]}}',
  ])("%j", (text) => {
    expect(findJsonSyntaxError(text)).toBeUndefined();
    expect(parse(text).ok).toBe(true);
  });
});

describe("T-1721 문서의 모든 자리", () => {
  const DOCUMENT =
    '{"a":[1,-2.5e+3,0,true,false,null],\r\n\t"b\\n\\u00e9":{"c":"😀 \\"x\\"","d":[]},"e":{}}';

  it("앞부분만 있으면 그 길이가, 끼어든 제어 문자는 그 자리가 위치다", () => {
    expect(findJsonSyntaxError(DOCUMENT)).toBeUndefined();
    for (let k = 0; k < DOCUMENT.length; k += 1) {
      expect(findJsonSyntaxError(DOCUMENT.slice(0, k)), `앞 ${k} 글자`).toBe(k);
    }
    for (let k = 0; k <= DOCUMENT.length; k += 1) {
      const broken = `${DOCUMENT.slice(0, k)}\u0001${DOCUMENT.slice(k)}`;
      expect(findJsonSyntaxError(broken), `${k} 자리`).toBe(k);
    }
  });
});

describe("T-1721 JSON.parse 대조", () => {
  it("짧은 입력 전부(길이 0~3)", () => {
    const alphabet = [...'{}[]",:\\01-+.eutr \nx'];
    let texts = [""];
    const all = [""];
    for (let length = 1; length <= 3; length += 1) {
      texts = texts.flatMap((text) => alphabet.map((char) => text + char));
      all.push(...texts);
    }
    expect(all.map(disagreement).filter((found) => found !== undefined)).toEqual([]);
  });

  it("코드 단위 하나를 끼운 입력", () => {
    const units = [
      ...Array.from({ length: 256 }, (_, code) => code),
      0x2028, 0x2029, 0x3000, 0xd800, 0xdfff, 0xfeff, 0xffff,
    ].map((code) => String.fromCharCode(code));
    const texts = units.flatMap((c) => [`"${c}"`, `${c}1`, `"\\${c}"`, `"\\u000${c}"`]);
    expect(texts.map(disagreement).filter((found) => found !== undefined)).toEqual([]);
  });

  it("무작위 변형 20,000건(고정 시드)", () => {
    // mulberry32 — 같은 시드는 같은 입력 열을 낸다.
    let state = 0x1721;
    const random = (below: number): number => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return (((t ^ (t >>> 14)) >>> 0) % below);
    };
    const seeds = [
      '{"providers":{"anthropic":{"apiKey":"k","enabled":true}},"n":[1,-2.5e+3,null]}',
      '[\n  "a\\n\\u00e9",\r\n  {"b": false, "c": {}},\n  0.5\n]',
      '{"한글":"값","e":[[],[{}]],"f":1E-2}',
    ];
    const chars = [...'{}[]",:\\0123456789-+.eEtrufalsn \t\r\n\u0001\uFEFF\u00a0한x/'];
    const seen = { accepted: 0, positioned: 0, unpositioned: 0, atEnd: 0 };
    const failures: string[] = [];
    for (let run = 0; run < 20_000; run += 1) {
      let text = seeds[random(seeds.length)] ?? "";
      for (let edit = random(3); edit >= 0; edit -= 1) {
        const at = random(text.length + 1);
        const char = chars[random(chars.length)] ?? "";
        const kind = random(4);
        if (kind === 0) text = text.slice(0, at) + char + text.slice(at);
        else if (kind === 1) text = text.slice(0, at) + text.slice(at + 1);
        else if (kind === 2) text = text.slice(0, at) + char + text.slice(at + 1);
        else text = text.slice(0, at);
      }
      const result = parse(text);
      if (result.ok) seen.accepted += 1;
      else if (result.position !== undefined) seen.positioned += 1;
      else seen.unpositioned += 1;
      if (!result.ok && findJsonSyntaxError(text) === text.length) seen.atEnd += 1;
      const found = disagreement(text);
      if (found !== undefined) failures.push(found);
    }
    expect(failures.slice(0, 20)).toEqual([]);
    for (const [kind, count] of Object.entries(seen)) expect(count, kind).toBeGreaterThan(0);
  });
});

describe("T-1721 크기", () => {
  it.each<[string, () => string, number | undefined]>([
    ["배열만 100만 겹", () => "[".repeat(1_000_000), 1_000_000],
    ["객체 20만 겹", () => '{"a":'.repeat(200_000), 1_000_000],
    ["닫는 글자가 틀림", () => `${"[".repeat(100_000)}}`, 100_000],
    ["10만 겹 정상", () => "[".repeat(100_000) + "]".repeat(100_000), undefined],
    ["닫는 글자가 하나 남음", () => "[".repeat(100_000) + "]".repeat(100_001), 200_000],
    ["긴 배열", () => `[${"1,".repeat(2_000_000)}@`, 4_000_001],
    ["긴 문자열", () => `"${"a".repeat(8_000_000)}`, 8_000_001],
    ["긴 공백", () => `${" ".repeat(8_000_000)}@`, 8_000_000],
    ["긴 숫자", () => `${"1".repeat(8_000_000)}x`, 8_000_000],
    ["긴 이스케이프", () => `"${"\\n".repeat(2_000_000)}`, 4_000_001],
  ])("%s", (_name, build, offset) => {
    const text = build();
    const used = startCpuTimer();
    const found = findJsonSyntaxError(text);
    expect(used()).toBeLessThan(5_000);
    expect(found).toBe(offset);
  });
});

describe("T-1725 findJsonSyntaxPosition — 줄·칸은 1부터", () => {
  it.each<[string, string, number, number]>([
    ["P1 쉼표 빠짐", '{\n  "a": "x"\n  "b": 1\n}', 3, 3],
    ["P2 객체 끝 쉼표", '{"a":1,}', 1, 8],
    ["P3 따옴표 없는 키", "{a:1}", 1, 2],
    ["P4 값 뒤의 글자", "{} x", 1, 4],
    ["P5 CRLF", '{\r\n  "a": 1\r\n  "b": 2\r\n}', 3, 3],
    ["P6 이모지 뒤", '{"😀": 1 x}', 1, 10],
    ["P7 콜론 빠짐", '{\n\t"a" 1}', 2, 6],
    ["N1 따옴표 없는 값", '{"a": secret}', 1, 7],
    ["N2 배열 끝 쉼표", '{\n  "list": [1,\n  ]\n}', 3, 3],
    ["N3 주석", "// c\n{}", 1, 1],
    ["N4 BOM", "﻿{}", 1, 1],
    ["N5 빈 파일", "", 1, 1],
    ["N6 값 자리에서 잘림", '{\n  "a":\n', 3, 1],
    ["N7 잘못된 리터럴", '{"a": tru}', 1, 10],
    ["N8 CRLF 의 낯선 글자", '{\r\n  "a": x\r\n}', 2, 8],
  ])("%s", (_name, text, line, column) => {
    expect(findJsonSyntaxPosition(text)).toStrictEqual({ line, column });
  });

  it.each(["{}", "[1]", '"x"'])("정상 JSON %j 은 위치가 없다", (text) => {
    expect(findJsonSyntaxPosition(text)).toBeUndefined();
  });

  it("무작위로 끊거나 바꾼 입력 500건에서 오프셋을 한 글자씩 센 줄·칸과 같다(고정 시드)", () => {
    let state = 0x1725;
    const random = (below: number): number => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return (state >>> 8) % below;
    };
    const seed = '{\n  "a": [1, 2],\r\n  "b": {"c": "x\\ny"}\n}\n';
    const chars = [...'{}[]",:x \n\r\t1'];
    let broken = 0;
    for (let run = 0; run < 500; run += 1) {
      const at = random(seed.length);
      const text = `${seed.slice(0, at)}${chars[random(chars.length)] ?? ""}${random(2) === 0 ? seed.slice(at + 1) : ""}`;
      const offset = findJsonSyntaxError(text);
      if (offset === undefined) {
        expect(findJsonSyntaxPosition(text)).toBeUndefined();
        continue;
      }
      broken += 1;
      let line = 1;
      let column = 1;
      for (let index = 0; index < offset; index += 1) {
        if (text.charAt(index) === "\n") {
          line += 1;
          column = 1;
        } else column += 1;
      }
      expect(findJsonSyntaxPosition(text), JSON.stringify(text)).toStrictEqual({ line, column });
    }
    expect(broken).toBeGreaterThan(100);
  });
});

/**
 * Broken JSON bodies that hold a marker (T-1725): a reason, log field or printed line made from one of them must
 * name the position and never carry the marker.
 */
import { vi } from "vitest";

export const JSON_MARK = "sk-TESTSECRET-b2";

/** The marker sits before, at and after the place where the text stops being JSON. */
export const BROKEN_JSON_WITH_MARK: ReadonlyArray<readonly [string, string]> = [
  ["따옴표 없는 값", `{"k": ${JSON_MARK}}`],
  ["중간에 끊김", `{"k": "${JSON_MARK}", `],
  ["표지만", JSON_MARK],
  ["값 뒤의 글자", `{"k": "${JSON_MARK}"} x`],
  ["BOM", `﻿{"k":"${JSON_MARK}"}`],
  ["배열 끝 쉼표", `["${JSON_MARK}",]`],
  ["주석", `// ${JSON_MARK}\n{}`],
];

/**
 * Runs `read` while `JSON.parse` refuses every text holding the marker with an error that quotes it — so the check
 * does not depend on how this Node version words a syntax error. Other texts parse as usual.
 */
export function withQuotingJsonParser<T>(read: () => T): T {
  const real = JSON.parse;
  const spy = vi.spyOn(JSON, "parse").mockImplementation((text, reviver) => {
    if (text.includes(JSON_MARK)) throw new SyntaxError(`Unexpected token, "${text}" is not valid JSON`);
    return real(text, reviver) as unknown;
  });
  try {
    return read();
  } finally {
    spy.mockRestore();
  }
}

import { describe, expect, it } from "vitest";
import { joinTurnText, lastTextStart, streamTurnText } from "../../../../src/adapters/providers/_common/turn-join.js";
import { lastTextOf } from "../../../../src/core/text/last-turn-excerpt.js";

// T-1995 — 도구 턴 사이의 글을 잇는 규칙. 통째로 이은 글(기록)과 조각으로 흘린 글(화면)이 같아야 한다.

function streamed(before: string, deltas: readonly string[]): string[] {
  const out: string[] = [];
  const push = streamTurnText(before, (text) => out.push(text));
  for (const delta of deltas) push(delta);
  return out;
}

/** 글을 나누는 모든 방법(짧은 글만). */
function everySplit(text: string): string[][] {
  const chars = [...text];
  if (chars.length === 0) return [[]];
  return Array.from({ length: 2 ** (chars.length - 1) }, (_, mask) => {
    const parts = [chars[0]!];
    chars.slice(1).forEach((char, i) => {
      if (mask & (1 << i)) parts.push(char);
      else parts[parts.length - 1] += char;
    });
    return parts;
  });
}

const CASES: Array<[label: string, before: string, turn: string, joined: string]> = [
  ["문장 뒤 문장", "내려보겠습니다.", "21쪽", "내려보겠습니다.\n\n21쪽"],
  ["제목", "봅니다.", "## 값", "봅니다.\n\n## 값"],
  ["표", "봅니다.", "|a|\n|-|", "봅니다.\n\n|a|\n|-|"],
  ["목록", "봅니다.", "- 값", "봅니다.\n\n- 값"],
  ["코드 블록", "봅니다.", "```\nx", "봅니다.\n\n```\nx"],
  ["들여 쓴 코드", "봅니다.", "    x", "봅니다.\n\n    x"],
  ["앞 글이 줄바꿈으로 끝남", "봅니다.\n", "값", "봅니다.\n값"],
  ["앞 글이 줄바꿈과 공백으로 끝남", "봅니다.\n ", "값", "봅니다.\n 값"],
  ["뒤 글이 줄바꿈으로 시작", "봅니다.", "\n값", "봅니다.\n값"],
  ["뒤 글이 공백과 줄바꿈으로 시작", "봅니다.", " \n값", "봅니다. \n값"],
  ["글 없는 턴", "봅니다.", "", "봅니다."],
  ["공백뿐인 턴", "봅니다.", " \n", "봅니다."],
  ["앞 글 없음", "", "값", "값"],
  ["앞이 공백뿐", " ", "값", " 값"],
  ["둘 다 없음", "", "", ""],
];

describe("턴 사이의 글 잇기 (T-1995)", () => {
  it.each(CASES)("%s", (_label, before, turn, joined) => {
    expect(joinTurnText(before, turn)).toBe(joined);
    for (const deltas of everySplit(turn)) expect(before + streamed(before, deltas).join("")).toBe(joined);
  });

  it("첫머리의 공백 조각은 글이 올 때 구분과 함께 한 번에 나간다", () => {
    expect(streamed("앞", [" ", "\t"])).toEqual([]);
    expect(streamed("앞", [" ", "\t", "본문", " ", "끝"])).toEqual(["\n\n \t본문", " ", "끝"]);
  });

  it("앞에 글이 없으면 조각을 쥐지 않고 온 그대로 흘린다", () => {
    expect(streamed("", [" ", "a", "b"])).toEqual([" ", "a", "b"]);
  });
});

describe("마지막 글이 시작하는 자리 (T-2002)", () => {
  const after = (...turns: string[]) => {
    let text = "";
    let start: number | undefined;
    for (const turn of turns) {
      const turnStart = text.length;
      text = joinTurnText(text, turn);
      start = lastTextStart(text, turnStart, start);
    }
    return { start, last: lastTextOf(text, start) };
  };

  it.each<[string, string[], number | undefined, string]>([
    ["J1 두 턴", ["A", "B"], 3, "B"],
    ["J2 세 턴", ["A", "B", "C"], 6, "C"],
    ["J3 첫 글 하나", ["A"], undefined, "A"],
    ["J3 빈 턴 뒤의 첫 글", ["", "A"], undefined, "A"],
    ["J3 공백뿐인 턴 뒤의 첫 글", [" \n", "A"], undefined, " \nA"],
    ["J4 빈 마지막 턴은 앞 자리를 지킨다", ["A", "B", ""], 3, "B"],
    ["J4 공백뿐인 마지막 턴도 같다", ["A", "B", " \n"], 3, "B"],
    ["J5 글 하나 뒤의 빈 턴", ["A", ""], undefined, "A"],
    ["J6 같은 글 두 번", ["A", "A"], 3, "A"],
    ["J7 그림 문자 뒤", ["확인🙂", "값"], 6, "값"],
  ])("%s", (_name, turns, start, last) => {
    expect(after(...turns)).toEqual({ start, last });
  });

  it.each(CASES.filter(([, before, turn]) => before.trim() !== "" && turn.trim() !== ""))("J8 %s — 자른 글이 그 턴의 글", (_label, before, turn, joined) => {
    expect(lastTextOf(joined, lastTextStart(joined, before.length, undefined)).trimStart()).toBe(turn.trimStart());
  });
});

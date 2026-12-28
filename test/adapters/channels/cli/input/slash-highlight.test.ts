import { describe, it, expect } from "vitest";
import { findHighlightTokens, findSkillTokens, findSlashToken, toRuns } from "../../../../../src/adapters/channels/cli/input/slash-highlight.js";

const NAMES = ["foo", "clear", "a.b", "navigate"];

describe("findSlashToken — 맨 앞 유효 토큰만", () => {
  it("공백 앞까지가 토큰", () => {
    expect(findSlashToken("/foo bar", 0, NAMES)).toEqual({ start: 0, end: 4 });
  });
  it("공백 없이 끝나도 토큰", () => {
    expect(findSlashToken("/foo", 0, NAMES)).toEqual({ start: 0, end: 4 });
  });
  it("대소문자 무시", () => {
    expect(findSlashToken("/FOO x", 0, NAMES)).toEqual({ start: 0, end: 4 });
  });
  it("빌트인도 대상", () => {
    expect(findSlashToken("/clear", 0, NAMES)).toEqual({ start: 0, end: 6 });
  });
  it("부분 입력·미등록 이름은 아님", () => {
    expect(findSlashToken("/nav", 0, NAMES)).toBeNull();
    expect(findSlashToken("/zzz", 0, NAMES)).toBeNull();
  });
  it("중간 토큰은 아님 (sponge는 맨 앞만 실행)", () => {
    expect(findSlashToken("hi /foo", 0, NAMES)).toBeNull();
  });
  it("첫 줄이 아니면 아님", () => {
    expect(findSlashToken("/foo", 1, NAMES)).toBeNull();
  });
  it("셸 접두는 아님", () => {
    expect(findSlashToken("!/foo", 0, NAMES)).toBeNull();
    expect(findSlashToken("! /foo", 0, NAMES)).toBeNull();
  });
  it("빈 줄·슬래시만은 던지지 않고 null", () => {
    expect(findSlashToken("", 0, NAMES)).toBeNull();
    expect(findSlashToken("/", 0, NAMES)).toBeNull();
  });
  it("탭도 구분자", () => {
    expect(findSlashToken("/foo\tx", 0, NAMES)).toEqual({ start: 0, end: 4 });
  });
  it("정규식 특수문자 이름은 정확 일치만", () => {
    expect(findSlashToken("/a.b", 0, NAMES)).toEqual({ start: 0, end: 4 });
    expect(findSlashToken("/axb", 0, NAMES)).toBeNull();
  });
  it("경로형 `/foo/bar`는 이름 불일치", () => {
    expect(findSlashToken("/foo/bar", 0, NAMES)).toBeNull();
  });
});

describe("toRuns — 토큰×커서 분할", () => {
  const join = (runs: { text: string }[]) => runs.map((r) => r.text).join("");

  it("커서 없음: 토큰 + 나머지", () => {
    expect(toRuns("/foo bar", { start: 0, end: 4 }, undefined)).toEqual([
      { text: "/foo", token: true, cursor: false },
      { text: " bar", token: false, cursor: false },
    ]);
  });
  it("토큰 없음·커서 없음: 한 덩어리", () => {
    expect(toRuns("hello", null)).toEqual([{ text: "hello", token: false, cursor: false }]);
  });
  it("커서가 토큰 안: 한 글자 run, 토큰 색 유지", () => {
    const runs = toRuns("/foo bar", { start: 0, end: 4 }, 2);
    expect(runs).toEqual([
      { text: "/f", token: true, cursor: false },
      { text: "o", token: true, cursor: true },
      { text: "o", token: true, cursor: false },
      { text: " bar", token: false, cursor: false },
    ]);
    expect(join(runs)).toBe("/foo bar");
  });
  it("커서가 줄 끝: 공백 한 칸 커서 run", () => {
    const runs = toRuns("ab", null, 2);
    expect(runs.at(-1)).toEqual({ text: " ", token: false, cursor: true });
    expect(join(runs)).toBe("ab ");
  });
  it("빈 줄 + 커서 0: 공백 커서 하나", () => {
    expect(toRuns("", null, 0)).toEqual([{ text: " ", token: false, cursor: true }]);
  });
  it("토큰 경계(시작·마지막 글자·바로 다음)에서 중복·누락 없음", () => {
    for (const col of [0, 3, 4]) {
      expect(join(toRuns("/foo bar", { start: 0, end: 4 }, col))).toBe("/foo bar");
    }
  });
  it("한글·이모지 줄도 원문 보존, 서로게이트를 쪼개지 않음", () => {
    const line = "/foo 안녕 👍";
    for (let col = 0; col <= line.length; col++) {
      if (col > 0 && col < line.length && line.charCodeAt(col) >= 0xdc00 && line.charCodeAt(col) <= 0xdfff) continue;
      const runs = toRuns(line, { start: 0, end: 4 }, col);
      expect(join(runs).replace(/ $/, "")).toBe(line.replace(/ $/, ""));
      expect(runs.every((r) => !/[\ud800-\udbff]$/.test(r.text) && !/^[\udc00-\udfff]/.test(r.text))).toBe(true);
    }
  });
  it("빈 run을 만들지 않는다", () => {
    for (const col of [undefined, 0, 2, 5]) {
      expect(toRuns("/foo", { start: 0, end: 4 }, col).every((r) => r.text.length > 0)).toBe(true);
    }
  });
});

describe("/structure 강조 (run 20261014_project-structure-review §5 O4)", () => {
  it("O4 /structure 는 내장 명령 목록에 들어 강조 대상이다", async () => {
    const { commandDescriptors } = await import("../../../../../src/adapters/channels/cli/slash-handler.js");
    const { cliText } = await import("../../../../../src/adapters/channels/cli/cli-text.js");
    const names = commandDescriptors(cliText("ko").slash).map((c) => c.name);
    expect(findSlashToken("/structure apply 1,3", 0, names)).toEqual({ start: 0, end: 10 });
    expect(findSlashToken("/structurex", 0, names)).toBeNull();
  });
});

describe("T-051 findSkillTokens — 중간 위치는 스킬 이름만", () => {
  const SKILLS = ["deploy", "리뷰", "a.b"];

  it("공백 뒤의 스킬 이름 토큰을 모두 찾는다", () => {
    expect(findSkillTokens("hi /deploy and /리뷰 now", 0, SKILLS)).toEqual([
      { start: 3, end: 10 },
      { start: 15, end: 18 },
    ]);
  });

  it("대소문자를 가리지 않는다", () => {
    expect(findSkillTokens("x /DEPLOY", 0, SKILLS)).toEqual([{ start: 2, end: 9 }]);
  });

  it("내장 명령 이름(스킬 목록에 없음)은 중간에서 칠하지 않는다", () => {
    expect(findSkillTokens("hi /clear", 0, SKILLS)).toEqual([]);
  });

  it("단어 안의 슬래시(경로·URL)는 토큰이 아니다", () => {
    expect(findSkillTokens("see src/deploy and a/deploy", 0, SKILLS)).toEqual([]);
  });

  it("첫 줄 맨 앞 토큰은 findSlashToken 의 몫이라 건너뛰고, 둘째 줄부터는 맨 앞도 중간이다", () => {
    expect(findSkillTokens("/deploy now", 0, SKILLS)).toEqual([]);
    expect(findSkillTokens("/deploy now", 1, SKILLS)).toEqual([{ start: 0, end: 7 }]);
  });

  it("스킬이 아닌 이름·이름이 길어진 토큰은 칠하지 않는다", () => {
    expect(findSkillTokens("x /deployment /dep", 0, SKILLS)).toEqual([]);
  });
});

describe("T-051 findHighlightTokens·toRuns — 여러 토큰", () => {
  it("맨 앞 토큰(내장 포함)과 중간 스킬 토큰을 함께 돌려준다", () => {
    expect(findHighlightTokens("/clear then /deploy", 0, ["clear", "deploy"], ["deploy"])).toEqual([
      { start: 0, end: 6 },
      { start: 12, end: 19 },
    ]);
  });

  it("맨 앞이 내장 명령이 아니라 평문이면 중간 내장 이름은 칠하지 않는다", () => {
    expect(findHighlightTokens("hi /clear", 0, ["clear"], [])).toEqual([]);
  });

  it("토큰 여러 개를 run 으로 나눈다(한글 코드포인트 기준)", () => {
    const runs = toRuns("가 /리뷰 나 /a", [{ start: 2, end: 5 }, { start: 8, end: 10 }]);
    expect(runs.filter((r) => r.token).map((r) => r.text)).toEqual(["/리뷰", "/a"]);
    expect(runs.map((r) => r.text).join("")).toBe("가 /리뷰 나 /a");
  });
});

describe("toRuns — 글자 묶음 (T-2380)", () => {
  const parts = ["a", "👍", "e\u0301", "🇰🇷", "👨\u200D👩\u200D👧", "⚠\uFE0F", "\u1112\u1161\u11AB", "한", "👍🏽", "b"];
  const line = parts.join("");
  const boundaries = parts.reduce((sums, part) => [...sums, sums[sums.length - 1]! + part.length], [0]);
  const cursorRuns = (runs: { text: string; cursor: boolean }[]) => runs.filter((r) => r.cursor).map((r) => r.text);

  it("커서 run 은 묶음 전체, 줄 끝은 공백 하나", () => {
    parts.forEach((part, i) => expect(cursorRuns(toRuns(line, null, boundaries[i]))).toEqual([part]));
    expect(cursorRuns(toRuns(line, null, line.length))).toEqual([" "]);
  });

  it("col 이 묶음 가운데여도 그 묶음을 통째로 그리고, 어느 run 도 묶음을 가르지 않는다", () => {
    for (let col = 1; col < line.length; col++) {
      const runs = toRuns(line, null, col);
      expect(runs.map((r) => r.text).join("")).toBe(line);
      expect(cursorRuns(runs)).toEqual([parts[boundaries.findLastIndex((b) => b <= col)]]);
      let end = 0;
      for (const run of runs) {
        expect(run.text.length).toBeGreaterThan(0);
        end += run.text.length;
        expect(boundaries).toContain(end);
      }
    }
  });

  it("토큰 안에서 시작하는 묶음은 통째로 토큰 색", () => {
    expect(toRuns("/fo\u0301 👨\u200D👩\u200D👧", { start: 0, end: 3 }, 2)).toEqual([
      { text: "/f", token: true, cursor: false },
      { text: "o\u0301", token: true, cursor: true },
      { text: " 👨\u200D👩\u200D👧", token: false, cursor: false },
    ]);
  });
});

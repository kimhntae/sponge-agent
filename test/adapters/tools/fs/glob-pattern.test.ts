import { describe, it, expect } from "vitest";
import {
  compileGlob,
  GlobPatternError,
  MAX_BRACE_EXPANSIONS,
  MAX_GLOB_PATTERN_LENGTH,
  splitAnchoredGlob,
} from "../../../../src/adapters/tools/fs/glob-pattern.js";
import { startCpuTimer } from "../../../helpers/cpu-time.js";

describe("compileGlob", () => {
  it("GP-01 *.{ts,tsx} 등 정상 brace 패턴은 그대로 동작한다", () => {
    const m = compileGlob("**/*.{ts,tsx}");
    expect(m.match("a/b/c.ts")).toBe(true);
    expect(m.match("x.tsx")).toBe(true);
    expect(m.match("x.js")).toBe(false);
    expect(m.match("x.ts.bak")).toBe(false);
  });

  it("GP-02 src/**/index.*", () => {
    const m = compileGlob("src/**/index.*");
    expect(m.match("src/index.ts")).toBe(true);
    expect(m.match("src/a/b/index.js")).toBe(true);
    expect(m.match("lib/index.ts")).toBe(false);
    expect(m.match("src/a/main.ts")).toBe(false);
  });

  it("GP-03 dot 파일을 매칭한다", () => {
    expect(compileGlob("**/*.ts").match(".github/x.ts")).toBe(true);
    expect(compileGlob(".env*").match(".env.local")).toBe(true);
  });

  it("GP-04/05 길이 상한 경계", () => {
    expect(() => compileGlob("a".repeat(MAX_GLOB_PATTERN_LENGTH))).not.toThrow();
    const attempt = () => compileGlob("a".repeat(MAX_GLOB_PATTERN_LENGTH + 1));
    expect(attempt).toThrow(GlobPatternError);
    expect(attempt).toThrow(String(MAX_GLOB_PATTERN_LENGTH));
  });

  it("GP-06/07 전개 폭발 패턴을 거절하고 상한을 알린다", () => {
    for (const p of ["{1..9999}{1..9999}", "{1..50}{1..50}", "{{1..99},{1..99}}"]) {
      expect(() => compileGlob(p)).toThrow(GlobPatternError);
      expect(() => compileGlob(p)).toThrow(String(MAX_BRACE_EXPANSIONS));
    }
  });

  it("GP-08/09 전개 상한 경계 — 초과는 조용히 잘리지 않고 거절된다", () => {
    expect(compileGlob(`{1..${String(MAX_BRACE_EXPANSIONS)}}`).match("100")).toBe(true);
    expect(() => compileGlob(`{1..${String(MAX_BRACE_EXPANSIONS + 1)}}`)).toThrow(GlobPatternError);
  });

  it("GP-10 깊은 중첩은 RangeError 가 아니라 GlobPatternError 로 나온다", () => {
    const deep = "{".repeat(5000) + "a" + "}".repeat(5000);
    expect(() => compileGlob(deep)).toThrow(GlobPatternError);
  });

  it("GP-11 오류는 Error 이며 메시지가 구체적이다", () => {
    try {
      compileGlob("{1..9999}{1..9999}");
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toMatch(/limit \d+/);
    }
  });

  it("GP-12 한 번 컴파일하면 많은 경로 매칭이 파일당 재파싱 없이 빠르다", () => {
    const m = compileGlob("**/*.{ts,tsx}");
    const used = startCpuTimer();
    let hits = 0;
    for (let i = 0; i < 20_000; i++) if (m.match(`d${String(i % 50)}/f${String(i)}.ts`)) hits++;
    expect(hits).toBe(20_000);
    expect(used()).toBeLessThan(2000);
  });

  it("GP-13 extglob 의미가 그대로다", () => {
    const plus = compileGlob("+(a|b).ts");
    expect(plus.match("a.ts")).toBe(true);
    expect(plus.match("abba.ts")).toBe(true);
    expect(plus.match("c.ts")).toBe(false);
    const not = compileGlob("!(x).ts");
    expect(not.match("y.ts")).toBe(true);
    const at = compileGlob("@(foo|bar)/*.md");
    expect(at.match("foo/a.md")).toBe(true);
    expect(at.match("baz/a.md")).toBe(false);
    const star = compileGlob("*(z)q");
    expect(star.match("q")).toBe(true);
    expect(star.match("zzq")).toBe(true);
  });

  it("GP-15 부정 패턴 — 맨 앞 ! 는 패턴 전체 부정(minimatch 규칙, Bash 와 다름), 맨 앞이 아닌 !(…) 는 Bash 의미", () => {
    // Leading "!" negates the whole pattern: "!(x).ts" means "anything but the literal (x).ts".
    const leading = compileGlob("!(x).ts");
    expect(leading.match("x.ts")).toBe(true);
    expect(leading.match("xx.ts")).toBe(true);
    expect(leading.match("y.ts")).toBe(true);
    expect(leading.match("(x).ts")).toBe(false);
    const inner = compileGlob("a!(x).ts");
    expect(inner.match("ax.ts")).toBe(false);
    expect(inner.match("axx.ts")).toBe(true);
    expect(inner.match("ay.ts")).toBe(true);
  });

  it("GP-16 도구 설명의 예시가 적힌 대로 동작한다 — !**/*.test.ts 는 테스트 전부 제외, **/!(*.test).ts 는 extglob (T-355)", () => {
    // The glob·grep tool descriptions quote these two patterns (tool-descriptions-shape A9).
    const negated = compileGlob("!**/*.test.ts");
    expect(negated.match("src/a.ts")).toBe(true);
    expect(negated.match("src/a.test.ts")).toBe(false);
    expect(negated.match("a.test.ts")).toBe(false);
    const extglob = compileGlob("**/!(*.test).ts");
    expect(extglob.match("src/a.ts")).toBe(true);
    expect(extglob.match("src/a.test.ts")).toBe(false);
    // Why the descriptions do not use "!*.test.ts": "*" stops at "/", so nested tests stay in.
    expect(compileGlob("!*.test.ts").match("src/a.test.ts")).toBe(true);
  });

  it("GP-14 적대적 extglob 은 거절되거나 빨리 끝난다", () => {
    let nested = "a";
    for (let i = 0; i < 100; i++) nested = `*(a|${nested})`;
    const patterns = [
      "+(".repeat(300) + "a" + ")".repeat(300),
      "!(".repeat(300) + "a*" + ")".repeat(300),
      nested,
      "+(a|aa)".repeat(140),
    ];
    const target = "a".repeat(200) + "b";
    for (const p of patterns) {
      expect(p.length).toBeLessThanOrEqual(MAX_GLOB_PATTERN_LENGTH);
      let m;
      try {
        m = compileGlob(p);
      } catch (err) {
        expect(err).toBeInstanceOf(GlobPatternError);
        continue;
      }
      const used = startCpuTimer();
      for (let i = 0; i < 100; i++) m.match(target);
      expect(used(), p.slice(0, 20)).toBeLessThan(1000);
    }
  });
});

describe("splitAnchoredGlob (T-2056)", () => {
  const split = (folder: string, pattern: string) => ({ kind: "split", folder, pattern });

  it.each([
    ["GA-01", "/a/b/**", "/a/b", "**"],
    ["GA-02", "/a/b/*.ts", "/a/b", "*.ts"],
    ["GA-03", "/a/b/c.txt", "/a/b", "c.txt"],
    ["GA-04", "/a/b", "/a", "b"],
    ["GA-04", "/x", "/", "x"],
    ["GA-05", "~/x/**", "~/x", "**"],
    ["GA-05", "~/**", "~", "**"],
    ["GA-06", "/a/{b,c}/*.ts", "/a", "{b,c}/*.ts"],
    ["GA-06", "/a/[bc]/x", "/a", "[bc]/x"],
    ["GA-06", "/a/b?/x", "/a", "b?/x"],
    ["GA-06", "/a/+(b)/x", "/a", "+(b)/x"],
    ["GA-06", "/a/\\*/x", "/a", "\\*/x"],
    ["GA-06", "/a/My (old)/**", "/a/My (old)", "**"],
  ])("%s %s", (_id, pattern, folder, rest) => {
    expect(splitAnchoredGlob(pattern, undefined)).toEqual(split(folder, rest));
  });

  it("GA-07 나눈 나머지의 `!`·`#` 는 글자로 읽는다", () => {
    const literal = (pattern: string) => compileGlob(pattern, { literalStart: true });
    expect(literal("!x").match("!x")).toBe(true);
    expect(literal("#x").match("#x")).toBe(true);
    expect(literal("!(x).ts").match("y.ts")).toBe(true);
    expect(literal("!(x).ts").match("x.ts")).toBe(false);
  });

  it.each([
    ["GA-08", "/a/../b/**"],
    ["GA-08", "/a/*/../x"],
    ["GA-08", "/a/*/./x"],
    ["GA-09", "/"],
    ["GA-09", "~"],
    ["GA-09", "~/"],
    ["GA-09", "/a/b/"],
  ])("%s 나눈 뒤 남는 모양 %s", (_id, pattern) => {
    const out = splitAnchoredGlob(pattern, undefined);
    // `..` inside the literal folder is resolved by the path functions, exactly as in `path`.
    if (pattern === "/a/../b/**") expect(out).toEqual(split("/a/../b", "**"));
    else expect(out).toEqual({ kind: "unsplittable" });
  });

  it("GA-09 `path` 를 함께 주면 나누지 않는다", () => {
    expect(splitAnchoredGlob("/a/**", "/a")).toEqual({ kind: "unsplittable" });
  });

  it.each(["src/**", "./x", "../x", "**/*.ts", "!/a/**", "~user/x"])("GA-09b 상대 패턴 %s 은 그대로", (pattern) => {
    expect(splitAnchoredGlob(pattern, undefined)).toEqual({ kind: "relative" });
    expect(splitAnchoredGlob(pattern, "/p")).toEqual({ kind: "relative" });
  });
});

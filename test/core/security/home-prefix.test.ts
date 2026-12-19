/**
 * 파일 도구 경로의 홈 접두 전개 — run 20260929_default-sponge-seal §5 H1~H8 (2026-09-28 F-9).
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import { collapseHomePrefix, expandHomePrefix, pathsForLog } from "../../../src/core/security/home-prefix.js";

const HOME = "/home/u";

describe("expandHomePrefix", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    ["~", "/home/u"],
    ["~/a/b", "/home/u/a/b"],
    ["~user/x", "~user/x"],
    ["~foo", "~foo"],
    ["a/~/b", "a/~/b"],
    ["$HOME/x", "$HOME/x"],
    ["/abs", "/abs"],
    ["rel/x", "rel/x"],
  ])("%s → %s", (input, expected) => {
    expect(expandHomePrefix(input, HOME)).toBe(expected);
  });

  it("홈은 인자만 따른다 — 환경변수 HOME과 무관", () => {
    vi.stubEnv("HOME", "/other");
    expect(expandHomePrefix("~/a/b", HOME)).toBe("/home/u/a/b");
    expect(expandHomePrefix("~/a/b", HOME)).toBe(expandHomePrefix("~/a/b", HOME));
  });
});

describe("collapseHomePrefix · pathsForLog (T-070)", () => {
  const H = "/Users/tester";

  it.each([
    ["H1", "/Users/tester", "~"],
    ["H2", "/Users/tester/proj/a.txt", "~/proj/a.txt"],
    ["H3 outside", "/tmp/x", "/tmp/x"],
    ["H3 outside", "/etc/hosts", "/etc/hosts"],
    ["H4 sibling prefix", "/Users/testerX/a", "/Users/testerX/a"],
  ])("%s %s", (_name, input, expected) => {
    expect(collapseHomePrefix(input, H)).toBe(expected);
    // H5: a trailing slash on the home does not change the result.
    expect(collapseHomePrefix(input, `${H}/`)).toBe(expected);
  });

  it("H6 keeps order and collapses each element", () => {
    expect(pathsForLog(["/Users/tester/a", "/tmp/b", "/Users/tester"], H)).toEqual(["~/a", "/tmp/b", "~"]);
  });

  it("H7 carries at most five paths", () => {
    const seven = Array.from({ length: 7 }, (_, i) => `/Users/tester/f${i}`);
    expect(pathsForLog(seven, H)).toEqual(seven.slice(0, 5).map((p) => p.replace(H, "~")));
  });

  it("H8 empty in, empty out", () => {
    expect(pathsForLog([], H)).toEqual([]);
  });

  it("H9 does not modify its input and is repeatable", () => {
    const input = ["/Users/tester/a", "/tmp/b"];
    const before = [...input];
    const first = pathsForLog(input, H);
    expect(input).toEqual(before);
    expect(pathsForLog(input, H)).toEqual(first);
  });
});

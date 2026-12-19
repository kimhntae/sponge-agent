/**
 * robots.txt 판정 (RFC 9309, T-1472 design §3 D5 · §5 R1~R12) — `*` 그룹만, 최장 일치, 같은 길이면 Allow.
 */
import { describe, expect, it } from "vitest";
import { isPathAllowed, parseRobotsTxt } from "../../../src/core/tools/robots-txt.js";

const allowed = (robots: string, path: string) => isPathAllowed(parseRobotsTxt(robots), path);

describe("robots.txt", () => {
  it("R1 Disallow 접두어", () => {
    const robots = "User-agent: *\nDisallow: /private\n";
    expect(allowed(robots, "/private/a")).toBe(false);
    expect(allowed(robots, "/public")).toBe(true);
  });

  it("R2 빈 Disallow 는 규칙이 아니다", () => {
    expect(allowed("User-agent: *\nDisallow:\n", "/anything")).toBe(true);
  });

  it("R3 더 긴 일치가 이긴다", () => {
    const robots = "User-agent: *\nDisallow: /a\nAllow: /a/b\n";
    expect(allowed(robots, "/a/b/c")).toBe(true);
    expect(allowed(robots, "/a/x")).toBe(false);
  });

  it("R4 같은 길이면 Allow", () => {
    expect(allowed("User-agent: *\nAllow: /p\nDisallow: /p\n", "/p")).toBe(true);
    expect(allowed("User-agent: *\nDisallow: /p\nAllow: /p\n", "/p")).toBe(true);
  });

  it("R5 * 는 아무 글자열", () => {
    const robots = "User-agent: *\nDisallow: /*.json\n";
    expect(allowed(robots, "/x/y.json")).toBe(false);
    expect(allowed(robots, "/x/y.html")).toBe(true);
  });

  it("R6 끝의 $ 는 끝을 붙잡는다", () => {
    const robots = "User-agent: *\nDisallow: /end$\n";
    expect(allowed(robots, "/end")).toBe(false);
    expect(allowed(robots, "/end/more")).toBe(true);
  });

  it("R7 쿼리까지 포함해 맞춘다", () => {
    expect(allowed("User-agent: *\nDisallow: /search\n", "/search?q=1")).toBe(false);
  });

  it("R8 필드 이름 대소문자·주석·빈 줄", () => {
    const robots = "# comment\n\nuser-AGENT: *   # all\n\nDISALLOW: /private # no\n";
    expect(allowed(robots, "/private")).toBe(false);
    expect(allowed(robots, "/open")).toBe(true);
  });

  it("R9 다른 이름 그룹만 있으면 모두 허용 — * 로 착각하지 않는다", () => {
    expect(allowed("User-agent: Googlebot\nDisallow: /\n", "/")).toBe(true);
  });

  it("R10 한 그룹의 여러 user-agent 줄 중 * 가 있으면 그 그룹을 쓴다", () => {
    expect(allowed("User-agent: a\nUser-agent: *\nDisallow: /x\n", "/x")).toBe(false);
  });

  it("R11 빈 문서·쓰레기 글자는 모두 허용하고 던지지 않는다", () => {
    expect(allowed("", "/x")).toBe(true);
    expect(allowed("\u0000\u0001 garbage ::: \n<html>nope</html>", "/x")).toBe(true);
  });

  it("R12 나뉜 * 그룹은 합쳐서 판정한다", () => {
    const robots = "User-agent: *\nDisallow: /one\n\nUser-agent: bot\nDisallow: /bot-only\n\nUser-agent: *\nDisallow: /two\n";
    expect(allowed(robots, "/one")).toBe(false);
    expect(allowed(robots, "/two")).toBe(false);
    expect(allowed(robots, "/bot-only")).toBe(true);
  });

  it("robots.txt 자신은 늘 허용", () => {
    expect(allowed("User-agent: *\nDisallow: /\n", "/robots.txt")).toBe(true);
  });

  it("정규식 특수 글자는 글자 그대로", () => {
    expect(allowed("User-agent: *\nDisallow: /a.b(c)\n", "/aXb(c)")).toBe(true);
    expect(allowed("User-agent: *\nDisallow: /a.b(c)\n", "/a.b(c)/d")).toBe(false);
  });
});

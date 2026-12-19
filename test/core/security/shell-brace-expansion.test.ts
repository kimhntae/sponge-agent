/**
 * `expandShellBraces` — 명령 원문의 중괄호 갈래를 bash 처럼 낱말 단위로 펼친다 (T-1717, 명세 PM-14·PM-23).
 * critical-removal·제거 목록만 이 원문을 렉서에 넘긴다 — 렉서 자체는 그대로다(T-1708).
 */
import { describe, expect, it } from "vitest";
import { expandShellBraces, MAX_BRACE_EXPANSIONS } from "../../../src/core/security/shell-brace-expansion.js";

describe("expandShellBraces — 펼치는 것", () => {
  it("PM-14 E1 T-1717 앞부분 없는 갈래", () => {
    expect(expandShellBraces("rm -rf {/,x}")).toBe("rm -rf / x");
  });

  it("PM-14 E2 T-1717 앞·뒷부분은 갈래마다 붙는다", () => {
    expect(expandShellBraces("rm a{b,c}d")).toBe("rm abd acd");
  });

  it("PM-14 E3 T-1717 중첩·연속", () => {
    expect(expandShellBraces("rm {a,{b,c}}")).toBe("rm a b c");
    expect(expandShellBraces("rm x{a,b}{1,2}")).toBe("rm xa1 xa2 xb1 xb2");
  });

  it("PM-14 E3b T-1717 빈 갈래", () => {
    expect(expandShellBraces("rm -rf /{,x}")?.split(/\s+/)).toEqual(["rm", "-rf", "/", "/x"]);
  });

  it("PM-14 E11 T-1717 중괄호 없는 명령은 그대로, 여러 명령은 조각마다", () => {
    expect(expandShellBraces("ls -la; echo hi")).toBe("ls -la; echo hi");
    expect(expandShellBraces("rm {/,x} && echo {a,b}")).toBe("rm / x && echo a b");
  });

  it("PM-14 E11b T-1717 치환 안도 펼친다", () => {
    expect(expandShellBraces("echo $(rm -rf {/,x})")).toBe("echo $(rm -rf / x)");
  });

  it("PM-14 E12 T-1717 같은 입력은 같은 결과", () => {
    const command = "rm -rf {a,{b,c}}x{1,2}; mv {~/D,/tmp/y}";
    expect(expandShellBraces(command)).toBe(expandShellBraces(command));
  });
});

describe("expandShellBraces — 그대로 두는 것", () => {
  it.each([
    ["E4 작은따옴표", "rm '{/,x}'"],
    ["E4 큰따옴표", 'rm "{/,x}"'],
    ["E4 따옴표가 쪼갠 중괄호", "rm '{'/,x}"],
    ["E5 백슬래시 중괄호", "rm \\{/,x\\}"],
    ["E5 백슬래시 쉼표", "rm {/\\,x}"],
    ["E6 매개변수", "rm ${a,b}"],
    ["E6 ${HOME}", "rm ${HOME}/x"],
    ["E6 기본값 안의 갈래", "rm ${x:-{a,b}}"],
    ["E7 빈 중괄호", "rm {}"],
    ["E7 갈래 하나", "rm {a}"],
    ["E7 묶음", "{ rm x; }"],
    ["E7 묶음 안 쉼표", "{ rm a,b; }"],
    ["E8 순서 표현 글자", "rm {a..z}"],
    ["E8 순서 표현 숫자", "rm {1..3}"],
  ])("PM-14 %s T-1717 — %j", (_label, command) => {
    expect(expandShellBraces(command)).toBe(command);
  });
});

describe("expandShellBraces — 상한 (명령 전체 합)", () => {
  it("PM-14 E9 T-1717 256 낱말까지는 펼치고 넘으면 undefined", () => {
    expect(MAX_BRACE_EXPANSIONS).toBe(256);
    const eight = expandShellBraces(`rm ${"{a,b}".repeat(8)}`);
    expect(eight?.split(" ").length).toBe(1 + 256);
    expect(expandShellBraces(`rm ${"{a,b}".repeat(9)}`)).toBeUndefined();
  });

  it("PM-14 E10 T-1717 상한은 낱말마다가 아니라 명령 전체의 합", () => {
    const four = "{a,b}".repeat(4); // 16
    const five = "{a,b}".repeat(5); // 32
    expect(expandShellBraces(`rm ${four}; echo hi; rm ${five}`)).toBeDefined();
    const seven = "{a,b}".repeat(7); // 128
    expect(expandShellBraces(`rm ${seven}; echo ${seven}`)).toBeDefined(); // 256
    expect(expandShellBraces(`rm ${seven}; echo ${seven}; rm {a,b}`)).toBeUndefined(); // 258
  });

  it("PM-14 E9b T-1717 아주 큰 곱도 바로 멈춘다", () => {
    expect(expandShellBraces(`rm ${"{a,b}".repeat(40)}`)).toBeUndefined();
  });
});

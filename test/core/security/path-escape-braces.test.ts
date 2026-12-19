/**
 * `listLiteralPaths` 가 중괄호 갈래로 더해지는 경로만 적힌 그대로 읽은 목록 뒤에 얹는다
 * (T-1724, 사용자 결정 2026-11-28 — run 20261128_bundle-b1-shell-reading §5 B-1~B-12·B-DET).
 *
 * 펼침은 `expandShellBraces` 하나 — 순서 표현·상한 초과·따옴표 안은 펼치지 않는다. 다시 읽는 프로그램 글(T-1109)은
 * 지금처럼 낱말을 뽑지 않는다.
 */
import { describe, expect, it } from "vitest";
import { listLiteralPaths } from "../../../src/core/security/path-escape.js";
import { expandShellBraces } from "../../../src/core/security/shell-brace-expansion.js";

const H = { homeDir: "/h" };
const paths = (command: string) => listLiteralPaths(command, H);

describe("T-1724 listLiteralPaths — 중괄호 갈래", () => {
  it("PM-12 B-1 갈래 경로를 더하고 적힌 그대로의 자른 낱말도 남긴다", () => {
    expect(paths("cat {/o/a,/o/b}")).toEqual(["/o/a,/o/b", "/o/a", "/o/b"]);
  });

  it("B-2 앞뒤 글자가 붙은 갈래", () => {
    const found = paths("cat /o/{a,b}/f");
    expect(found).toContain("/o/a/f");
    expect(found).toContain("/o/b/f");
  });

  it("PM-06 B-3 `cat {~/.ssh,x}/id_rsa` 는 집 기준 봉인 경로를 낸다", () => {
    expect(paths("cat {~/.ssh,x}/id_rsa")).toContain("/h/.ssh/id_rsa");
  });

  it("B-4 중첩 갈래", () => {
    const found = paths("cat /o/{a,{b,c}}");
    for (const p of ["/o/a", "/o/b", "/o/c"]) expect(found).toContain(p);
  });

  it.each([
    "cat {/o/a,/o/b}",
    "cat /o/{a,b}/f x {/p,/q}",
    "rm -rf {/tmp,x} && cat ~/{a,b}",
    "/bin/cat {/o/a,/o/b} /o/c",
  ])("B-5 %j — 앞부분은 펼침 없이 읽은 결과와 같고, 뒤는 새 경로만", (command) => {
    // 펼침 없이 읽은 결과: 갈래 쉼표를 백슬래시로 막은 같은 글 — 셸도 `expandShellBraces` 도 펼치지 않고, 렉서는
    // 백슬래시를 지워 같은 낱말로 자른다.
    const inert = command.replace(/,/g, "\\,");
    expect(expandShellBraces(inert)).toBe(inert);
    const written = paths(inert);
    const found = paths(command);
    expect(found.slice(0, written.length)).toEqual(written);
    const added = found.slice(written.length);
    expect(added.length).toBeGreaterThan(0);
    for (const p of added) expect(written).not.toContain(p);
    expect(new Set(found).size).toBe(found.length);
  });

  it.each(["cat /o/{1..3}", "cat /o/{a..c}"])("B-6 순서 표현은 펼치지 않는다 %j", (command) => {
    const found = paths(command);
    expect(found).not.toContain("/o/1");
    expect(found).not.toContain("/o/a");
    expect(found).toEqual(["/o"]); // 렉서가 중괄호에서 자른 적힌 그대로의 낱말뿐
  });

  it("B-7 상한을 넘으면 적힌 그대로만 읽고 예외가 없다", () => {
    const command = "cat /o/{a,b}{c,d}{e,f}{g,h}{i,j}{k,l}{m,n}{o,p}{q,r}";
    expect(expandShellBraces(command)).toBeUndefined();
    expect(paths(command)).toEqual(["/o"]);
  });

  it.each([`bash -c "cat {/o/a,/o/b}"`, `python3 -c 'open("{/o/a,/o/b}")'`])(
    "PM-12 B-8 프로그램 글 안 갈래는 낱말로 뽑지 않는다 %j",
    (command) => {
      const found = paths(command);
      expect(found).not.toContain("/o/a");
      expect(found).not.toContain("/o/b");
    },
  );

  it("PM-12 B-9 heredoc 본문의 갈래는 뽑지 않는다", () => {
    const found = paths("cat <<EOF\n{/o/a,/o/b}\nEOF");
    expect(found).not.toContain("/o/a");
    expect(found).not.toContain("/o/b");
  });

  it.each(["find . -exec cat {} \\;", "cat /o/{a}", "awk '{print $1}' /o/f"])(
    "B-10 펼침 대상이 아닌 중괄호는 새 경로를 내지 않는다 %j",
    (command) => {
      expect(expandShellBraces(command)).toBe(command);
    },
  );

  it("B-11 명령 첫 낱말인 실행 파일은 빼고 갈래는 더한다", () => {
    const found = paths("/bin/cat {/o/a,/o/b}");
    expect(found).not.toContain("/bin/cat");
    expect(found).toContain("/o/a");
    expect(found).toContain("/o/b");
  });

  it("B-11b 파이프 뒤 명령의 갈래도 더한다 (실행 파일 제외는 명령 첫 낱말뿐 — 기존 계약)", () => {
    const found = paths("echo x | /bin/cat {/o/a,/o/b}");
    expect(found).toContain("/o/a");
    expect(found).toContain("/o/b");
  });

  it("B-12 펼친 글의 첫 낱말(실행 파일)은 빼고 나머지 피연산자는 낸다", () => {
    const found = paths("{/bin/cat,/bin/head} /o/f");
    expect(found).not.toContain("/bin/cat");
    expect(found).toContain("/o/f");
  });

  it("B-DET 같은 입력은 같은 출력", () => {
    for (const command of ["cat {/o/a,/o/b}", "cat /o/{a,b}/f", "cat {~/.ssh,x}/id_rsa", "cat /o/{a,{b,c}}"]) {
      expect(paths(command)).toEqual(paths(command));
    }
  });
});

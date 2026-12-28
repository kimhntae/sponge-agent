/**
 * `listOperandWriteTargets` — 경로 표기·래퍼·할당 뒤 `tee` 의 피연산자를 쓰기 대상으로 낸다 (T-1885,
 * run 20261205_shell-proc-write-command-position §5 OW-1~OW-10).
 *
 * 렉서의 쓰기 대상(`listWriteTargets`)은 `tee` 가 첫 낱말일 때만 피연산자를 낸다. 게이트는 이 목록을 더해
 * `/usr/bin/tee`·`env tee`·`nice tee`·`A=1 tee`·`(env tee …)` 뒤의 `/proc` 쓰기를 `shell-proc-write` 로 거부한다.
 */
import { describe, expect, it } from "vitest";
import { listLiteralPaths, listOperandWriteTargets } from "../../../src/core/security/path-escape.js";
import { listWriteTargets } from "../../../src/core/security/shell-write-targets.js";

const params = { homeDir: "/h" };
const SHAPES: readonly [string, (x: string) => string][] = [
  ["/usr/bin/tee", (x) => `/usr/bin/tee ${x}`],
  ["env tee", (x) => `env tee ${x}`],
  ["nice tee", (x) => `nice tee ${x}`],
  ["A=1 tee", (x) => `A=1 tee ${x}`],
  ["(env tee)", (x) => `(env tee ${x})`],
];
const list = (command: string): string[] => listOperandWriteTargets(command, params);

/** OW-9 가 모든 입력을 다시 본다. */
const seen: string[] = [];
const read = (command: string): string[] => {
  seen.push(command);
  return list(command);
};

describe("T-1885 listOperandWriteTargets", () => {
  it.each(SHAPES)("OW-1 %s 뒤의 /proc 피연산자를 낸다", (_name, shape) => {
    expect(read(shape("/proc/self/x"))).toEqual(["/proc/self/x"]);
  });

  it.each(SHAPES)("OW-2 %s 는 리터럴 tee 와 같은 문자열을 낸다", (_name, shape) => {
    expect(read(shape("~/x"))).toEqual(["/h/x"]);
    expect(read(shape("$HOME/y"))).toEqual(["/h/y"]);
    expect(list(shape("~/x"))).toEqual(listWriteTargets("tee ~/x", params));
    expect(list(shape("$HOME/y"))).toEqual(listWriteTargets("tee $HOME/y", params));
  });

  it("OW-3 대시 낱말은 옵션이라 빠진다", () => {
    expect(read("env tee -a /proc/self/x")).toEqual(["/proc/self/x"]);
    expect(read("nice tee --append /o/f")).toEqual(["/o/f"]);
    expect(read("env tee --output-error=warn /o/f")).toEqual(["/o/f"]);
  });

  it("OW-4 리다이렉트 피연산자는 빠진다", () => {
    expect(read("env tee /o/a < /o/in")).toEqual(["/o/a"]);
    expect(read("env tee /o/a 2> /o/err")).toEqual(["/o/a"]);
    expect(read("env tee /o/a > /o/b")).toEqual(["/o/a"]);
  });

  it("OW-5 변수·치환 낱말은 내지 않는다", () => {
    expect(read("env tee $X")).toEqual([]);
    expect(read('env tee "$(pwd)"')).toEqual([]);
  });

  it("OW-6 읽기 명령은 래퍼 뒤에서도 아무것도 내지 않는다", () => {
    for (const command of ["cat /proc/self/x", "env cat /proc/cpuinfo", "nice cat /o/a", "/usr/bin/cat /o/a", "A=1 cat /o/a"]) {
      expect(read(command)).toEqual([]);
    }
  });

  it("OW-7 명령 이름 낱말과 무해 경로는 내지 않는다", () => {
    expect(read("env /usr/bin/tee /o/a")).toEqual(["/o/a"]);
    expect(read("env tee /dev/null")).toEqual([]);
    expect(read("tee /o/a")).toEqual(["/o/a"]);
  });

  it("OW-8 조각 경계 — tee 조각의 피연산자만", () => {
    expect(read("cat /o/r | env tee /o/w")).toEqual(["/o/w"]);
    expect(read("cat /o/r && nice tee /o/w")).toEqual(["/o/w"]);
    expect(read("echo $(env tee /proc/self/x)")).toEqual(["/proc/self/x"]);
    expect(read("(cat /o/r; env tee /o/w)")).toEqual(["/o/w"]);
  });

  it("OW-10 상대 낱말은 내지 않는다 (listLiteralPaths 와 같은 규칙)", () => {
    expect(read("env tee ../x")).toEqual([]);
  });

  it("OW-9 결과는 모두 같은 입력의 listLiteralPaths 안에 있다", () => {
    expect(seen.length).toBeGreaterThan(0);
    for (const command of seen) {
      const literal = new Set(listLiteralPaths(command, params));
      for (const target of list(command)) expect(literal.has(target), `${command} → ${target}`).toBe(true);
    }
  });
});

describe("T-2298 피연산자 읽기를 옮겨도 게이트의 목록은 그대로", () => {
  it.each([
    ["tee /x/a /x/b > /x/c", ["/x/a", "/x/b"]],
    ["{ tee /x/a; }", ["/x/a"]],
    ["env curl -o /x/c u", []],
  ])("OPW-1 %s", (command, expected) => {
    expect(list(command)).toEqual(expected);
  });
});

/** run 20261226_leading-redirect-command-t2327 §5 OP (T-2327). */
describe("T-2327 리다이렉트가 어느 자리에 와도 tee 의 피연산자를 낸다", () => {
  it.each(["> /x/b tee /x/a", "> /x/b env tee /x/a", "> /x/b /usr/bin/tee /x/a"])("OP-1 명령 앞: %s", (command) => {
    expect(list(command)).toEqual(["/x/a"]);
  });

  it.each(["env > /x/b tee /x/a", "nice -n > /x/b 5 tee /x/a", "2>&1 env tee /x/a", "A=1 > /x/b tee /x/a"])(
    "OP-2 래퍼·할당 사이: %s",
    (command) => {
      expect(list(command)).toEqual(["/x/a"]);
    },
  );

  it.each(["tee > /x/b /x/a", "tee /x/a > /x/b", "env tee > /x/b /x/a"])("OP-3 낱말 사이·뒤: %s", (command) => {
    expect(list(command)).toEqual(["/x/a"]);
  });

  it.each(["> /x/b cat /x/a", "> /x/tee cat /x/a", "> tee /x/a"])("OP-4 읽기 명령과 이름이 tee 인 파일은 내지 않는다: %s", (command) => {
    expect(list(command)).toEqual([]);
  });

  it("OP-5 렉서의 쓰기 대상은 넓어지지 않는다", () => {
    expect(listWriteTargets("> /x/b env tee /x/a", params)).toEqual(["/x/b"]);
  });
});

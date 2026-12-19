/**
 * `everyCommandWord` (T-787) — 쓰기 감시가 명령이 부른 관리 파일 전부를 고르는 낱말 걷기.
 * `firstCommandWord`·`someCommandWord` 와 같은 낱말 집합을 같은 순서로 본다.
 */
import { describe, expect, it } from "vitest";
import { detectManagedFileTargetPath } from "../../../src/core/projects/write-guard.js";
import {
  commandMutates,
  everyCommandWord,
  firstCommandWord,
  someCommandWord,
} from "../../../src/core/security/shell-mutation.js";

const p = (project: string, file: string): string => `~/.sponge/projects/${project}/${file}`;

const INPUTS = [
  `cat ${p("a", "todo.md")}`,
  `cp ${p("a", "todo.md")} ${p("b", "memory.md")}`,
  `cat ${p("a", "PROJECT.md")}; echo x >> ${p("b", "todo.md")}`,
  `cat ${p("a", "PROJECT.md")} && tee ${p("a", "STRUCTURE.md")}`,
  `cat ${p("a", "todo.md")} | tee ${p("b", "memory.md")}`,
  `echo x > ${p("a", "memory.md")}`,
  `cp $(echo ${p("b", "memory.md")}) ${p("a", "todo.md")}`,
  `echo ${p("a", "todo.md")} \`cat ${p("b", "PROJECT.md")}\``,
  `$(cat projects/x/README)projects/b/todo.md$(cat projects/a/memory.md)`,
  "ls -la",
  "cat README.md",
];

const pick = (text: string) => detectManagedFileTargetPath(text);

describe("T-787 everyCommandWord", () => {
  it.each(INPUTS)("E1 %j — 첫 원소는 firstCommandWord, 비었는지는 someCommandWord 와 같다", (input) => {
    const every = everyCommandWord(input, pick);
    const first = firstCommandWord(input, pick);
    expect(every[0] ?? null).toEqual(first);
    expect(every.length > 0).toBe(someCommandWord(input, (text) => pick(text) !== null));
  });

  it("E2 낱말마다 pick 이 값을 주면 낱말 순서대로 모두, null 은 빠진다", () => {
    expect(everyCommandWord("a b c", (text) => (text === "b" ? null : text))).toEqual(["a", "c"]);
    expect(everyCommandWord("a b c", (text) => text)).toEqual(["a", "b", "c"]);
  });

  it("E3 한 낱말의 치환 둘이 각각 관리 파일을 부르면 둘 다 나온다", () => {
    const found = everyCommandWord(`x$(cat ${p("a", "todo.md")})$(cat ${p("b", "memory.md")})`, pick);
    expect(new Set(found.map((t) => `${t.projectId}/${t.file}`))).toEqual(new Set(["a/todo.md", "b/memory.md"]));
  });

  it("E4 T-1277 낱말 전체가 치환이어도 판정에 넘기는 값은 모두 문자열이다", () => {
    for (const input of INPUTS) {
      const seen: unknown[] = [];
      someCommandWord(input, (text) => {
        seen.push(text);
        return false;
      });
      expect(seen.every((text) => typeof text === "string"), input).toBe(true);
    }
  });
});

describe("T-1234 commandMutates — 보호 집합 점검의 변경 신호", () => {
  it.each([
    ["W1", "cat x 2>&1", false],
    ["W2a", "rm f", true],
    ["W2b", "cp a b", true],
    ["W2c", "mv a b", true],
    ["W3", "sed -i s/a/b/ f", true],
    ["W4", "echo x > f", true],
  ] as const)("%s %j → %s", (_id, command, expected) => {
    expect(commandMutates(command)).toBe(expected);
  });
});

// T-1262: 개인층도 보호 집합과 같은 렉서 읽기를 쓴다 — 파일을 쓰지 않는 `>` 는 변경이 아니다(M1·M2 가 true → false).
describe("T-1262 commandMutates — 개인층도 파일을 쓰는 리다이렉트만 변경 신호로 본다", () => {
  it.each([
    ["M1", "cat x 2>&1", false],
    ["M2", "cat x 2>/dev/null", false],
    ["M3", 'echo "a>b"', true],
    ["M4", "cat x", false],
    ["S3", "cat memory.md >&2", false],
    ["S4", "grep '>' memory.md", false],
    ["S5", "cat memory.md # > x", false],
    ["W-gt", "echo x > memory.md", true],
    ["W-append", "echo x >> memory.md", true],
    ["W-dupfile", "echo x >&memory.md", true],
    ["W-rw", "echo x <>memory.md", true],
    ["W-both", "echo x &> memory.md", true],
    ["W-var", 'F=memory.md; echo x > "$F"', true],
    ["W-bashc", "bash -c 'echo x > memory.md'", true],
    ["W-heredoc", "bash <<'EOF'\necho x > memory.md\nEOF", true],
    ["W-awk", 'awk \'{print > "memory.md"}\' memory.md', true],
    ["W-mixed", "cat memory.md 2>&1 > memory.md", true],
    ["W-chain", "cat memory.md 2>&1; echo x > memory.md", true],
    ["W-elsewhere", "grep x memory.md > /tmp/x", true],
    ["W-quoted", "echo 'a > b'; cat memory.md", true],
    ["W-awkcmp", "awk '$1>3' memory.md", true],
  ] as const)("%s %j → %s", (_id, command, expected) => {
    expect(commandMutates(command)).toBe(expected);
  });
});

/** 옵션으로 파일을 쓰는 명령 (T-1622) — sed 고정 규칙을 어휘표의 맵 하나로 바꾸고 curl 을 더했다. */
describe("T-1622 commandMutates — 옵션으로 쓰는 명령", () => {
  it.each([
    "sed -i s/a/b/ f",
    "sed -i.bak s/a/b/ f",
    "sed -Ei s/a/b/ f",
    'bash -c "sed -i s/a/b/ f"',
    "xargs sed -i s/a/b/",
    "/usr/bin/sed -n -i s/a/b/ f",
  ])("T-1622 B1·B2 sed 의 제자리 편집은 그대로 변경이다 — %j", (command) => {
    expect(commandMutates(command)).toBe(true);
  });

  it.each(["sed -n p f", "sed s/a/b/ f"])("T-1622 B3 -i 없는 sed 는 변경이 아니다 — %j", (command) => {
    expect(commandMutates(command)).toBe(false);
  });

  it.each([
    "curl -o sponge.config.json https://x",
    "curl --output f https://x",
    "curl --output=f https://x",
    "curl -O https://x/f",
    "curl --remote-name https://x/f",
    "curl --remote-name-all https://x/f",
    "curl --output-dir d -O https://x/f",
    "curl --output-dir=d https://x",
    "curl -sSLo f https://x",
    "curl -ofile https://x",
    "curl -s -o f https://x",
    "sudo curl -o f https://x",
    'bash -c "curl -s -o f https://x"',
    "echo hi && curl -o f https://x",
  ])("T-1622 B5~B8·B11 curl 의 출력 옵션은 변경이다 — %j", (command) => {
    expect(commandMutates(command)).toBe(true);
  });

  it("T-1622 B9 값 안의 o 도 출력 옵션으로 본다(curl -XPOST) — 받아들인 과대 판정", () => {
    expect(commandMutates("curl -XPOST https://x")).toBe(true);
  });

  it.each([
    "curl https://x/sponge.config.json",
    "curl -s https://x",
    "curl --oauth2-bearer t https://x",
    "curl https://x | sed -n p",
    "echo -o curl",
  ])("T-1622 B10 출력 옵션이 없으면 변경이 아니다 — %j", (command) => {
    expect(commandMutates(command)).toBe(false);
  });
});

/** 묶음 B16 — curl 의 다른 쓰기 옵션·wget(T-1676), find 의 쓰는 옵션(T-1677)을 변경 신호가 읽는다. */
describe("T-1676·T-1677 commandMutates — 옵션·이름으로 파일을 쓰는 명령 후속", () => {
  const CONFIG = "sponge.config.json";

  it.each([
    `curl -D ${CONFIG} https://x`,
    `curl -sSD ${CONFIG} https://x`,
    `curl -Dh https://x/${CONFIG}`,
    `curl -c ${CONFIG} https://x`,
    `curl -sc ${CONFIG} https://x`,
    `curl --dump-header=${CONFIG} https://x`,
    `curl --cookie-jar ${CONFIG} https://x`,
    `curl --etag-save ${CONFIG} https://x`,
    `curl --libcurl ${CONFIG} https://x`,
    `curl --hsts ${CONFIG} https://x`,
    `curl --alt-svc ${CONFIG} https://x`,
    `curl --trace ${CONFIG} https://x`,
    `curl --trace-ascii ${CONFIG} https://x`,
    `curl --stderr ${CONFIG} https://x`,
    `curl --ssl-sessions ${CONFIG} https://x`,
    `curl -XDELETE https://x/${CONFIG}`,
  ])("T-1676 A1~A14·A19 curl 의 파일 쓰기 옵션은 변경이다 — %j", (command) => {
    expect(commandMutates(command)).toBe(true);
  });

  it.each([
    `curl --trace-time https://x/${CONFIG}`,
    `curl --trace-ids https://x/${CONFIG}`,
    `curl --trace-config all https://x/${CONFIG}`,
    `curl -sSL https://x/${CONFIG}`,
    `curl -b ${CONFIG} https://x`,
    `curl --cookie ${CONFIG} https://x`,
  ])("T-1676 A15~A18 쓰지 않는 curl 옵션은 변경이 아니다 — %j", (command) => {
    expect(commandMutates(command)).toBe(false);
  });

  it.each([
    `wget https://x/${CONFIG}`,
    `wget -O ${CONFIG} https://x`,
    `wget --spider https://x/${CONFIG}`,
    `wget -O - https://x/${CONFIG}`,
  ])("T-1676 W2·W4 wget 은 이름만으로 변경이다(저장 안 하는 모양도 — 받아들인 과대 판정) — %j", (command) => {
    expect(commandMutates(command)).toBe(true);
  });

  it.each([
    `find ${CONFIG} -delete`,
    `find . -fprint ${CONFIG}`,
    `find . -fprint0 ${CONFIG}`,
    `find . -fprintf ${CONFIG} %p`,
    `find . -fls ${CONFIG}`,
    `find ${CONFIG} -DELETE`,
    `find ${CONFIG} -exec rm {} \\;`,
  ])("T-1677 F1·F3·F4·F6 find 의 쓰는 옵션(과 -exec 안의 rm)은 변경이다 — %j", (command) => {
    expect(commandMutates(command)).toBe(true);
  });

  it.each([
    `find ${CONFIG} -name x -exec grep foo {} +`,
    `find ${CONFIG} -name delete`,
    `find ${CONFIG} -name '*.json'`,
    `find ${CONFIG} -print`,
    `find ${CONFIG} -ls`,
    `find ${CONFIG} -type f`,
    `find ${CONFIG} -deletex`,
    `find ${CONFIG} -delete-me`,
  ])("T-1677 F5·F7~F9 읽기 옵션·다른 낱말은 변경이 아니다 — %j", (command) => {
    expect(commandMutates(command)).toBe(false);
  });
});

/** 묶음 C2 — 글롭·중괄호·변수로 숨긴 쓰기 옵션을 읽기 추정과 같은 술어로 변경으로 읽는다(T-1691). */
describe("T-1691 commandMutates — 숨긴 쓰기 옵션", () => {
  const C = "sponge.config.json";

  it.each([
    ["H1", `find ${C} -[d]elete`],
    ["H1", `find ${C} -del?te`],
    ["H1", `find ${C} -delet*`],
    ["H1", `find ${C} -{delete,y}`],
    ["H1", `find ${C} $OPT`],
    ["H1", `find ${C} \${OPT}`],
    ["H1", `find ${C} "$OPT"`],
    ["H1", `find ${C} -ex[e]c rm {} +`],
    ["H2", `sed -[i] s/a/b/ ${C}`],
    ["H2", `sed -{i,} s/a/b/ ${C}`],
    ["H2", `sed $FLAG s/a/b/ ${C}`],
    ["H2", `sed "$I" s/a/b/ ${C}`],
    ["H3", `curl -[o] ${C} https://x`],
    ["H3", `curl -{o,} ${C} https://x`],
    ["H3", `curl $O ${C} https://x`],
    ["H3", `curl -s -[D] ${C} https://x`],
    ["H4", `bash -c "find ${C} -[d]elete"`],
    ["H4", `sudo sed -[i] s/a/b/ ${C}`],
    ["H4", `ls; find ${C} -{delete,y}`],
    ["H4", `/usr/bin/find ${C} $X`],
    ["H4", `echo hi && curl $O ${C} https://x`],
  ])("T-1691 %s %j → 변경", (_id, command) => {
    expect(commandMutates(command)).toBe(true);
  });

  it.each([
    "find . -name x",
    `find ${C} -name '*.json'`,
    `find ${C} -type f`,
    `find ${C} -path '*/skills/*' -prune -o -print`,
    "find $HOME/docs -name '*.md'",
    "echo -o curl",
    "curl https://x | sed -n p",
    "sed s/a/b/ $HOME/f",
    'curl -H "Accept: */*" https://x',
    "cat -- -[d]elete",
    "ls $X",
  ])("T-1691 H5 쓰는 옵션이 없으면 변경이 아니다 — %j", (command) => {
    expect(commandMutates(command)).toBe(false);
  });

  it.each([
    ["X1 sed 대본의 $", "sed -n '$p' memory.md"],
    ["X2 sed 대본의 $", `sed 's/ *$//' ${C}`],
    ["X3 curl URL 의 변수", "curl https://x/$P"],
    ["X4 값 자리의 대시 글롭", `find ${C} -name '-*'`],
    ["X5 이름이 다른 명령의 인자", `echo find ${C} -[d]elete`],
    ["X6 이름이 낱말 일부", "grep curl.log -o x"],
  ])("T-1691 %s %j → 변경 — 받아들인 과대 판정(D2·D4)", (_id, command) => {
    expect(commandMutates(command)).toBe(true);
  });
});

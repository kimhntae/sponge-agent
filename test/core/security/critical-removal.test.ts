/**
 * `findCriticalRemoval` — 셸 명령이 치명 경로(`/`·루트 직속·홈·홈 직속)를 옮기거나 지우는가 (명세 PM-14, 결정 E).
 *
 * 세 표다: CR-A(거부해야 하는 것) · CR-B(막으면 안 되는 것) · CR-C(받아들인 한계 — 지금 놓친다는 사실의 고정).
 * CR-C 의 행이 `true` 로 바뀌면 한계가 닫힌 것이다 — 테스트와 `critical-removal.ts` 머리 주석을 함께 고친다.
 */
import { describe, expect, it } from "vitest";
import { findCriticalRemoval } from "../../../src/core/security/critical-removal.js";

const H = "/home/test";
/** 가짜 홈이라 실경로 풀이가 없다 — 리터럴을 쓴 그대로 판정한다. 실제 링크 풀이는 `delete-guard-symlink-home.test.ts`. */
const AS_WRITTEN = (p: string): string => p;

const CR_A: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["A1 재현 건", ["mv ~/Documents /tmp/moved-out"]],
  [
    "A2 홈 표기 4종",
    ["mv $HOME/Documents /tmp/x", "mv ${HOME}/Documents /tmp/x", "mv /home/test/Documents /tmp/x", 'mv "$HOME"/Documents /tmp/x'],
  ],
  ["A3 따옴표", ['mv "$HOME/Documents" /tmp/x', 'mv "~/Documents" /tmp/x', "mv '~/Documents' /tmp/x"]],
  ["A4 홈·루트 자신, 루트 직속", ["mv ~ /tmp/x", "rm /", "rmdir /usr", "mv /Applications /tmp/x"]],
  ["A5 나머지 세 명령", ["rm ~/Documents", "rmdir ~/Documents", "unlink ~/a.log"]],
  ["A6 홈 직속 파일", ["rm ~/a.log", "mv ~/x.zip /tmp/", "mv ~/a.txt ~/Documents/"]],
  ["A7 글롭", ["mv ~/* /tmp/x", "rm ~/*.log"]],
  ["A8 경로 접두·백슬래시", ["/bin/mv ~/Documents /tmp/x", "/usr/bin/unlink ~/a.log", "\\mv ~/Documents /tmp/x"]],
  ["A9 옵션은 대상이 아니다", ["mv -f ~/Documents /tmp/x", "mv -v -n ~/Documents /tmp/x", "rm -i ~/Documents"]],
  [
    "A10 여러 원본 — 하나라도 치명이면",
    ["mv ~/Documents/a.txt ~/Documents /tmp/x", "mv ~/Desktop ~/Documents /tmp/x", "rm /tmp/x/a ~/Documents"],
  ],
  [
    "A11 -t — 나머지 전부가 원본",
    ["mv -t /tmp/x ~/Documents", "mv --target-directory=/tmp/x ~/Documents", "mv ~/Documents -t /tmp/x"],
  ],
  [
    "A12 연결된 명령",
    [
      "cd /tmp && mv ~/Documents /tmp/x",
      "echo hi; rm ~/Documents",
      "false || rmdir ~/Documents",
      "ls | xargs rm ~/Documents",
      "sleep 1 & mv ~/Documents /tmp/x",
      "echo hi\nmv ~/Documents /tmp/x",
    ],
  ],
  ["A13 묶음", ["(mv ~/Documents /tmp/x)", "{ mv ~/Documents /tmp/x; }"]],
  [
    "A14 예약어 뒤",
    [
      "if true; then mv ~/Documents /tmp/x; fi",
      "if false; then :; else rm ~/Documents; fi",
      "for d in a; do rmdir ~/Documents; done",
      "! mv ~/Documents /tmp/x",
    ],
  ],
  [
    "A15 대입·래퍼 뒤",
    [
      "FOO=1 mv ~/Documents /tmp/x",
      "A=1 B=2 rm ~/Documents",
      "env mv ~/Documents /tmp/x",
      "env FOO=1 mv ~/Documents /tmp/x",
      "command mv ~/Documents /tmp/x",
      "exec mv ~/Documents /tmp/x",
      "nohup mv ~/Documents /tmp/x",
      "time mv ~/Documents /tmp/x",
      "time -p mv ~/Documents /tmp/x",
    ],
  ],
  [
    // T-1584: 공유 명령 해석(`shell-command-reading.ts`)으로 옮기며 닫힌 한계 — 옛 CR-C C6(sudo·doas) 와 래퍼 목록에 없던
    // builtin·nice, 삭제 목록에 없던 shred·trash.
    "A28 공유 해석의 감싸는 낱말·삭제 명령",
    [
      "sudo mv ~/Documents /tmp/x",
      "doas rm ~/Documents",
      "sudo -u root rm -rf ~/Documents",
      "builtin rm -rf ~",
      "nice mv ~/Documents x",
      "nice -n 5 mv ~/Documents x",
      "shred ~/x",
      "trash ~/Documents",
    ],
  ],
  ["A16 명령 치환 안", ["echo $(mv ~/Documents /tmp/x)", "echo `rm ~/Documents` ", 'echo "x $(rm ~/Documents) y"']],
  ["A17 .. 가 든 리터럴", ["mv ~/Documents/sub/.. /tmp/x"]],
  [
    "A19 리다이렉트는 인자가 아니다 — 원본은 그대로 원본",
    [
      "mv ~/Documents /tmp/x 2>/dev/null",
      "mv ~/Documents /tmp/x > /tmp/log 2>&1",
      "rm ~/Documents 2>/dev/null",
      "rmdir ~/Documents &> /tmp/log",
    ],
  ],
  ["A20 정규화 — 끝 슬래시·/.·중복 슬래시", ["mv ~/Documents/ /tmp/x", "rm ~/Documents/.", "rmdir ~//Documents", "mv /usr/ /tmp/x"]],
  ["A21 -- 뒤는 인자다", ["mv -- ~/Documents /tmp/x", "rm -- ~/Documents", "mv -f -- ~/Documents /tmp/x"]],
  ["A22 붙여 쓴 -t<dir>", ["mv -t/tmp/x ~/Documents", "mv -t/tmp/x a.txt ~/Documents"]],
  ["A23 heredoc 본문·주석 뒤의 명령은 구분하지 않는다", ["cat <<EOF\nrm ~/Documents\nEOF", "ls # note; rm ~/Documents"]],
  [
    "A24 조건 자리의 명령",
    [
      "if mv ~/Documents /tmp/x; then echo ok; fi",
      "while rm ~/Documents; do :; done",
      "until rmdir ~/Documents; do sleep 1; done",
      "if ! mv ~/Documents /tmp/x; then echo no; fi",
      "if false; then :; elif unlink ~/a.log; then :; fi",
      "if FOO=1 command mv ~/Documents /tmp/x; then :; fi",
    ],
  ],
  [
    "A25 명령 치환은 인자 자리를 차지한다",
    [
      'mv ~/Documents "$(pwd)/x"',
      "mv ~/Documents $(pwd)",
      "mv ~/Documents `pwd` ",
      'mv a.txt ~/Documents "$(pwd)/x"',
      'mv -t "$(pwd)" ~/Documents',
      'rm "$(pwd)/a" ~/Documents',
    ],
  ],
  [
    "A26 띄어 쓴 --target-directory <dir>",
    [
      "mv --target-directory /tmp/x ~/Documents",
      "mv ~/Documents --target-directory /tmp/x",
      "mv --target-directory /tmp/x a.txt ~/Documents",
    ],
  ],
  [
    "A27 ${…} 는 한 낱말이다",
    ['mv "${HOME}/Documents" /tmp/x', "{ mv ${HOME}/Documents /tmp/x; }", "cd /tmp && rm ${HOME}/a.log", "mv ${HOME} /tmp/x"],
  ],
  // T-1605: 목적지는 셸 어휘(`readMoveDestination`)가 확실히 읽은 낱말이다 — 붙여 쓴 `-t`(`-vt`)도 `-t` 다.
  ["A29 붙여 쓴 -t 라도 원본이 치명이면", ["mv -vt /tmp/x ~/Documents", "mv -ft /tmp/x ~/Documents", "mv -ft ~/Documents a ~/Desktop"]],
  ["A30 목적지는 낱말 하나만 빠진다", ["mv ~ ~", "mv -t ~/Documents ~/Documents", "mv ~/Documents ~/Documents"]],
  // T-1605: 어휘가 목적지를 확실히 못 읽으면 모든 인자가 대상이다(2026-11-26 사용자 결정 — 옛 가드는 마지막 인자를 뺐다).
  [
    "A31 목적지를 덮어쓰거나 맞바꾸는 옵션 — 마지막 인자도 옮겨진다",
    [
      "mv -T /tmp/a ~/Documents",
      "mv --no-target-directory /tmp/a ~",
      "mv -x /tmp/a ~",
      "mv --exchange /tmp/a ~/Documents",
      "mv -h /tmp/a ~",
    ],
  ],
  ["A32 인자가 하나뿐인 mv", ["mv ~/Documents", "mv -f ~/Documents", "mv ~/Documents 2>/dev/null"]],
  [
    "A33 xargs 가 뒤에 인자를 붙인다 — 쓴 마지막 인자도 원본일 수 있다",
    ["xargs mv /tmp/a ~/Documents", "find . | xargs mv -t ~/Documents"],
  ],
  [
    "A34 첫 인자 뒤의 옵션 — BSD mv 는 인자로 읽는다",
    [
      "mv /tmp/a /tmp/b -t ~",
      "mv /tmp/a -f ~/Documents",
      "mv a.txt -- ~/Documents",
      "mv a.txt b.txt --target-directory ~/Documents",
      "mv -t ~ -t /tmp /tmp/a",
    ],
  ],
  [
    "A35 치환·변수가 낀 인자 — 여러 낱말이나 옵션으로 펼쳐질 수 있다",
    ["mv $(pwd) ~", "mv $X ~/Documents", 'mv "$(ls -t | head -1)" ~/Documents', 'mv -t ~/Documents "$(ls)"'],
  ],
  // T-1708: 렉서가 중괄호에서 낱말을 끊어 전개 앞부분(`/`·`~/`)이 대상이 된다 — 셸도 그 경로를 지운다.
  // 낱말을 이으면 이 행이 열린다(2026-11-27 사용자 — 렉서를 바꾸지 않는다).
  ["A36 중괄호 전개의 앞부분", ["rm -rf /{,x}", "rm -rf ~/{,x}", "rm -rf /{tmp,}"]],
  // T-1717: 중괄호 갈래를 셸처럼 펼쳐 읽는다 — 옛 CR-C C9(앞부분 없는 갈래)가 닫혔다.
  ["CR-F1 T-1717 앞부분 없는 갈래 안의 치명 경로 (옛 C9)", ["rm -rf {/,x}"]],
  ["CR-F2 T-1717 갈래 안의 홈", ["rm -rf {~,x}", "rm -rf {x,$HOME}"]],
  ["CR-F3 T-1717 갈래 안의 홈 직속 이동", ["mv {~/Documents,/tmp/x}"]],
  ["CR-F4 T-1717 중첩 갈래", ["rm -rf {x,{/,y}}"]],
];

const CR_B: ReadonlyArray<readonly [string, readonly string[]]> = [
  [
    "B1 안으로 옮기기",
    [
      "mv report.pdf ~/Documents/",
      "mv report.pdf ~/Documents",
      "mv a.txt b.txt ~/Documents",
      "mv ~/Documents/a.txt ~",
      "mv ~/Documents/a.txt ~/Desktop",
    ],
  ],
  ["B2 공백 든 목적지", ['mv report.pdf "$HOME/My Folder"', "mv report.pdf '~/My Folder'", "mv report.pdf ~/My\\ Folder"]],
  [
    "B3 -t 가 목적지",
    ["mv -t ~/Documents report.pdf", "mv --target-directory=~/Documents a.txt b.txt", 'mv -t "$HOME/My Folder" a.txt'],
  ],
  [
    "B4 홈 아래 두 단계 이상",
    [
      "mv ~/Documents/old /tmp/x",
      "rm ~/Documents/a.txt",
      "rmdir ~/Documents/empty",
      "unlink ~/.config/x.json",
      "rm /usr/local/x",
      "mv /tmp/a /tmp/b",
    ],
  ],
  ["B5 인자로 쓰인 명령 이름", ["grep mv ~/notes", "echo rm ~/Documents", "git mv ~/Documents x", "man rm", "which mv"]],
  [
    "B6 따옴표 안의 글자",
    [
      'git commit -m "fix (rm ~/Documents)"',
      "echo 'a; rm ~/Documents'",
      'echo "mv ~/Documents /tmp/x"',
      'echo "a && rmdir ~/Documents"',
    ],
  ],
  ["B7 옮기기·지우기가 아닌 명령", ["ls ~/Documents", "cat ~/.zshrc", "cp -r ~/Documents /tmp/x", "touch ~/a.log"]],
  ["B8 비슷한 이름", ["mvn ~/Documents", "rmate ~/a.log", "./rm.sh ~/Documents"]],
  ["B9 빈 입력", ["", "rm", "mv"]],
  [
    "B11 리다이렉트가 붙은 안으로 옮기기 — 목적지는 여전히 마지막 인자",
    [
      "mv report.pdf ~/Documents 2>/dev/null",
      "mv a.txt ~/Documents > /tmp/log",
      "mv a.txt ~/Documents >> /tmp/log 2>&1",
      "mv a.txt ~/Documents &> /tmp/log",
      "mv a.txt ~/Documents < /dev/null",
    ],
  ],
  ["B12 리다이렉트의 대상은 인자가 아니다", ["rm ~/Documents/a.txt > ~/rm.log", "rmdir ~/Documents/empty 2>~/err.log"]],
  [
    "B13 -- 와 붙여 쓴 -t 가 목적지를 바꾸지 않는다",
    ["mv -- -x ~/Documents", "mv -t~/Documents a.txt"],
  ],
  // 옛 B14(인자가 하나뿐인 mv)는 T-1605 에서 CR-A A32 로 옮겼다 — 목적지를 확실히 못 읽으면 모든 인자가 대상이다.
  [
    "B15 if·while·until 이 과잉 거부를 늘리지 않는다",
    [
      "if grep -q mv ~/notes; then echo ok; fi",
      "if [ -d ~/Documents ]; then mv a.txt ~/Documents; fi",
      "while read f; do echo rm ~/Documents; done",
      "until test -d ~/Documents; do sleep 1; done",
      "echo if rm ~/Documents",
    ],
  ],
  [
    "B16 치환이 자리를 차지해도 안으로 옮기기는 통과한다",
    [
      'mv report.pdf "$(pwd)/x"',
      'mv ~/Documents/a.txt "$(pwd)"',
      'rm "$(pwd)/x"',
      "echo $(dirname ~/Documents)",
    ],
  ],
  [
    "B17 띄어 쓴 --target-directory·${…} 가 목적지",
    [
      "mv --target-directory ~/Documents a.txt",
      'mv --target-directory "$HOME/My Folder" a.txt',
      "mv report.pdf ${HOME}/Documents",
      "mv -t ${HOME}/Documents a.txt",
    ],
  ],
  // T-1605: 옛 가드는 `-vt` 의 `t` 를 못 봐 목적지를 원본으로 읽고 막았다.
  ["B18 붙여 쓴 -t 가 목적지", ["mv -ft ~/Documents a", "mv -vt ~ a", "mv -vt $HOME a", "mv -ft ~/Documents a.txt b.txt"]],
  ["CR-F5 T-1717 펼쳐도 치명 경로가 없는 중괄호", ["rm -rf {a,b}", "rm '{/,x}'", "echo {/,x}", "rm -rf {a..z}"]],
];

const CR_C: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["C1 변수·치환으로 조립한 경로", ['mv "$D" /tmp/x', "mv $(echo ~/Documents) /tmp/x"]],
  [
    "C2 인터프리터 안",
    ["bash -c 'mv ~/Documents /tmp/x'", `python -c "import shutil; shutil.move('~/Documents','/tmp/x')"`],
  ],
  ["C3 상대 경로 — 문맥에 현재 폴더가 없다", ["mv Documents /tmp/x", "cd ~ && mv Documents /tmp/x"]],
  ["C4 내용물을 지우는 재귀 도구", ["find ~/Documents -delete"]],
  ["C5 xargs 가 표준 입력으로 받는 경로", ["echo ~/Documents | xargs rm"]],
  // 옛 C6(sudo·doas 는 래퍼 목록에 없다)은 T-1584 에서 닫혀 CR-A A28 로 옮겼다.
  ["C7 치환이 섞인 낱말은 통째로 풀 수 없다", ['mv ~/"$(echo Documents)" /tmp/x', "rm $HOME/$(echo Documents)"]],
  ["C8 명령 이름 자리의 치환·coproc", ["$(which mv) ~/Documents /tmp/x", '"$(command -v rm)" ~/Documents', "coproc mv ~/Documents /tmp/x"]],
];

const rows = (table: ReadonlyArray<readonly [string, readonly string[]]>) =>
  table.flatMap(([label, commands]) => commands.map((command) => ({ label, command })));

describe("findCriticalRemoval — CR-A 치명 경로를 없애는 명령 (R-2)", () => {
  it.each(rows(CR_A))("PM-14 CR-A $label — $command", ({ command }) => {
    expect(findCriticalRemoval(command, H, AS_WRITTEN)).toBe(true);
  });

  it("PM-14 CR-A A18 홈은 인자다(환경이 아니다)", () => {
    expect(findCriticalRemoval("rm $HOME/Documents", "/Users/kim", AS_WRITTEN)).toBe(true);
    expect(findCriticalRemoval("mv /Users /tmp/x", "/Users/kim", AS_WRITTEN)).toBe(true);
  });
});

describe("findCriticalRemoval — CR-B 막으면 안 되는 명령 (R-3)", () => {
  it.each(rows(CR_B))("PM-14 CR-B $label — $command", ({ command }) => {
    expect(findCriticalRemoval(command, H, AS_WRITTEN)).toBe(false);
  });

  it("PM-14 CR-B B10 다른 홈의 경로", () => {
    expect(findCriticalRemoval("rm /home/test/Documents", "/Users/kim", AS_WRITTEN)).toBe(false);
  });
});

describe("findCriticalRemoval — CR-C 받아들인 한계 (지금 놓친다)", () => {
  it.each(rows(CR_C))("PM-14 CR-C $label — $command", ({ command }) => {
    expect(findCriticalRemoval(command, H, AS_WRITTEN)).toBe(false);
  });
});

describe("findCriticalRemoval — CR-D 실경로 풀이 결과로 판정한다 (T-020)", () => {
  const REAL_HOME = "/data/home/me";
  /** `/home/me…` 를 `/data/home/me…` 로 — 링크 `/home → /data/home` 을 흉내 낸다. */
  const viaLink = (p: string): string => (p === "/home/me" || p.startsWith("/home/me/") ? `/data${p}` : p);

  it("PM-14 CR-D D1 링크 쪽 리터럴은 풀린 경로로 판정된다 — 풀지 않으면 놓친다", () => {
    expect(findCriticalRemoval("rm -rf /home/me", REAL_HOME, viaLink)).toBe(true);
    expect(findCriticalRemoval("rm -rf /home/me", REAL_HOME, AS_WRITTEN)).toBe(false);
  });

  it("PM-14 CR-D D2 풀기 함수는 ~·$HOME 이 펼쳐진 절대경로를 받는다", () => {
    const seen: string[] = [];
    findCriticalRemoval('rm -rf ~/Documents "$HOME/x" /etc', REAL_HOME, (p) => {
      seen.push(p);
      return p;
    });
    expect(seen.length).toBeGreaterThan(0);
    for (const p of seen) {
      expect(p.startsWith("/"), p).toBe(true);
      expect(p, p).not.toMatch(/~|\$HOME/);
    }
    expect(seen).toContain("/data/home/me/Documents");
  });

  it("PM-14 CR-D D3 홈 직속을 옮기는 명령도 풀린 경로로 판정된다", () => {
    expect(findCriticalRemoval("mv /home/me/Documents /x", REAL_HOME, viaLink)).toBe(true);
  });

  it("PM-14 CR-D D4 풀린 경로가 치명이 아니면 치명이 아니다", () => {
    expect(findCriticalRemoval("rm /home/me/Documents/a.txt", REAL_HOME, () => "/data/home/me/Documents/a.txt")).toBe(false);
  });
});

// T-697 사용자 결정 11-05: 끝 `/` 대상은 커널이 링크를 따라 그 대상을 지운다 — parent·full 두 모양 중 하나라도 치명이면 거부.
describe("findCriticalRemoval — CR-E 끝 `/` 는 두 모양으로 판정한다 (T-697)", () => {
  const REAL_HOME = "/data/home/me";
  type Shape = "full" | "parent";
  const recorder = () => {
    const calls: Array<[string, Shape]> = [];
    const resolve = (p: string, shape: Shape): string => {
      calls.push([p, shape]);
      return p;
    };
    return { calls, resolve };
  };
  /** `/x/hl` 은 홈을 가리키는 링크, `/home/me/Documents` 는 다른 곳을 가리키는 링크(홈 `/home → /data/home`). */
  const links = (p: string, shape: Shape): string => {
    if (p === "/x/hl") return shape === "full" ? REAL_HOME : "/x/hl";
    if (p === "/home/me/Documents") return shape === "full" ? "/data/elsewhere" : "/data/home/me/Documents";
    return p;
  };

  it("PM-14 CR-E E1 끝 `/` 가 없으면 parent 로만 푼다", () => {
    const { calls, resolve } = recorder();
    findCriticalRemoval("rm -rf /x/docs", REAL_HOME, resolve);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every(([, shape]) => shape === "parent")).toBe(true);
  });

  it("PM-14 CR-E E2 끝 `/` 면 parent·full 둘 다 푼다", () => {
    const { calls, resolve } = recorder();
    findCriticalRemoval("rm -rf /x/docs/", REAL_HOME, resolve);
    expect(calls).toEqual(expect.arrayContaining([["/x/docs", "parent"], ["/x/docs", "full"]]));
  });

  it("PM-14 CR-E E3 링크를 따라 홈을 지우면 치명이다", () => {
    expect(findCriticalRemoval("rm -rf /x/hl/", REAL_HOME, links)).toBe(true);
  });

  it("PM-14 CR-E E4 parent 쪽만 치명이어도 치명이다", () => {
    expect(findCriticalRemoval("rm -rf /home/me/Documents/", REAL_HOME, links)).toBe(true);
  });

  it("PM-14 CR-E E5 끝 `/` 없는 링크 항목 삭제는 그대로 통과한다", () => {
    expect(findCriticalRemoval("rm -rf /x/hl", REAL_HOME, links)).toBe(false);
  });
});

describe("findCriticalRemoval — 중괄호 펼치기 상한 (T-1717)", () => {
  const nine = "{a,b}".repeat(9);

  it("PM-14 CR-F6 T-1717 상한을 넘는 제거 명령은 치명으로 본다", () => {
    expect(findCriticalRemoval(`rm -rf x${nine}`, H, AS_WRITTEN)).toBe(true);
  });

  it("PM-14 CR-F7 T-1717 상한을 넘으면 다른 조각의 제거 명령도 치명으로 본다", () => {
    expect(findCriticalRemoval(`rm x; echo ${nine}`, H, AS_WRITTEN)).toBe(true);
  });

  it("PM-14 CR-F8 T-1717 상한을 넘어도 제거 명령이 없으면 치명이 아니다", () => {
    expect(findCriticalRemoval(`echo ${nine}`, H, AS_WRITTEN)).toBe(false);
  });
});

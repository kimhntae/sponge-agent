/**
 * 셸 명령 해석(T-1584) — 어휘표와 `readCommandPosition` 이 내는 사실.
 *
 * 판정기들이 이 사실 위에서 각자 거부·승인·통과를 정한다. 판정기별 결과는 판정표(`test/app/security/shell-command-readings.test.ts`)가
 * 지킨다. 여기서는 해석 결과의 모양과, 어휘표에서 파생된 목록(R1·R2)을 고정한다 — 어휘표에 이름이 더해질 때 세 판정기가
 * 조용히 넓어지거나 읽기 추정이 조용히 좁아지지 않게.
 */
import { describe, expect, it } from "vitest";
import { READONLY_COMMANDS } from "../../../src/adapters/tools/bash/permission-gate.js";
import { guessBashMode } from "../../../src/core/security/path-escape.js";
import {
  CHANGING_COMMANDS,
  ELEVATING_WRAPPERS,
  FLAG_WRITING_COMMANDS,
  OPERAND_WRITING_COMMANDS,
  SHELL_COMMANDS,
  SHELL_WRAPPERS,
  commandsWithEffect,
  readCommandPosition,
  mayBeWritingOption,
  readFlagWrittenFiles,
  readOperandWrittenFiles,
  readProgramOperand,
  readWrittenOperands,
  writesOperands,
  writingOptionPattern,
} from "../../../src/core/security/shell-command-reading.js";
import { readShellArguments, readShellPieces } from "../../../src/core/security/shell-write-targets.js";

/**
 * 명령 한 줄의 바깥 조각 해석 — 실사용과 같이 렉서 낱말을 넘긴다. 렉서는 치환 안의 조각을 바깥 조각보다 먼저 내므로
 * 마지막 조각을 읽는다.
 */
function read(command: string) {
  return readCommandPosition(readShellArguments(command).at(-1) ?? []);
}

// T-1659: 명령 앞 위치 인자가 없는 새 낱말 다섯을 더한다(`timeout`·`flock` 은 아래 T-1659 절).
const WRAPPER_WORDS = [
  "sudo",
  "doas",
  "env",
  "command",
  "builtin",
  "exec",
  "nohup",
  "nice",
  "time",
  "xargs",
  "setsid",
  "stdbuf",
  "ionice",
  "caffeinate",
  "arch",
];

describe("T-1584 readCommandPosition — 명령 자리", () => {
  it("C1 맨 명령 — 이름·효과·피연산자", () => {
    const reading = read("rm a");
    expect(reading).toMatchObject({ name: "rm", effect: "delete", stripped: [], index: 0, certain: true });
    expect(reading.operands.map((word) => word.text)).toEqual(["a"]);
  });

  it("C2 경로 붙은 이름은 basename", () => {
    expect(read("/bin/rm a").name).toBe("rm");
  });

  it.each(WRAPPER_WORDS)("C3 감싸는 낱말 %s 를 벗긴다 — xargs 만 불확실", (wrapper) => {
    const reading = read(`${wrapper} rm a`);
    expect(reading).toMatchObject({ name: "rm", stripped: [wrapper], certain: wrapper !== "xargs" });
  });

  it("C4 감싸는 낱말도 basename 비교", () => {
    expect(read("/usr/bin/sudo rm a")).toMatchObject({ name: "rm", stripped: ["sudo"] });
  });

  it.each(["if", "while", "until", "then", "do", "else", "elif", "!"])("C5 예약어 %s 뒤의 명령", (word) => {
    const reading = readCommandPosition([{ text: word }, { text: "rm" }, { text: "a" }]);
    expect(reading).toMatchObject({ name: "rm", stripped: [word] });
  });

  it("C6 대입은 건너뛰고 벗긴 낱말은 순서대로", () => {
    expect(read("FOO=1 rm a").name).toBe("rm");
    expect(read("FOO=1 sudo -E nice rm a")).toMatchObject({ name: "rm", stripped: ["sudo", "nice"] });
  });

  it.each([
    ["nice -n 5 mv a b", "mv"],
    ["sudo -u bob rm a", "rm"],
    ["env -u X rm a", "rm"],
    // `{}` 는 명령 읽기가 조각 경계로 자르므로 다른 자리표시를 쓴다.
    ["xargs -I % rm %", "rm"],
    ["xargs -n 1 rm", "rm"],
    ["xargs -d , rm", "rm"],
    ["xargs -L 1 rm", "rm"],
    ["xargs -P 2 rm", "rm"],
    ["xargs -s 9 rm", "rm"],
    ["xargs -E x rm", "rm"],
    ["xargs -a f rm", "rm"],
  ])("C7 값 옵션의 값은 명령이 아니다 — %s", (command, name) => {
    expect(read(command).name).toBe(name);
  });

  it.each([
    ["env -S mv ~/Documents /tmp/x", "mv"],
    ["env -i -S mv ~/Documents /tmp/x", "mv"],
    ["env -S rm -rf ~/Documents", "rm"],
  ])("T-1658 env -S 다음 낱말이 명령 자리다(불확실) — %s", (command, name) => {
    expect(read(command)).toMatchObject({ name, certain: false });
  });

  it.each([
    ["env mv a b", true],
    ["env -u FOO mv a b", true],
    ["env -C /tmp mv a b", true],
    ["env --split-string mv a b", false],
  ])("T-1658 다른 env 읽기는 그대로 — %s", (command, certain) => {
    expect(read(command)).toMatchObject({ name: "mv", certain });
  });

  it("C8 모르는 옵션을 건너뛰면 불확실", () => {
    const reading = read("sudo --weird v rm a");
    expect(reading.name).toBeDefined();
    expect(reading.certain).toBe(false);
  });

  it("PM-12 치환된 명령 이름은 name 없음·effect unknown·certain=false (C9)", () => {
    for (const command of ["$(echo rm) a", '"$(echo rm)" a']) {
      expect(read(command), command).toMatchObject({ name: undefined, effect: "unknown", certain: false });
    }
  });

  it("C10 sed 는 -i 일 때만 덮어쓰기", () => {
    expect(read("sed -i s/a/b/ f").effect).toBe("overwrite");
    expect(read("sed s/a/b/ f").effect).toBe("read");
  });

  it("C11 find 는 쓰는 옵션에 따라", () => {
    expect(read("find . -delete").effect).toBe("delete");
    expect(read("find . -exec rm {} ;").effect).toBe("unknown");
    expect(read("find . -name x").effect).toBe("read");
  });

  it("C12 링크를 따라 쓰는 명령", () => {
    expect(read("shred a").followsLink).toBe(true);
    expect(read("rm a").followsLink).toBe(false);
  });

  it("C13 모르는 명령은 unknown, 빈 조각은 이름 없음", () => {
    expect(read("frobnicate a")).toMatchObject({ name: "frobnicate", effect: "unknown", certain: true });
    expect(readCommandPosition([])).toMatchObject({ name: undefined, effect: "unknown", index: 0, certain: false });
  });

  it("C14 순수 — 같은 입력은 같은 결과, 입력을 바꾸지 않는다", () => {
    const words = readShellArguments("nohup nice -n 5 rm -rf a")[0]!;
    const copy = structuredClone(words);
    expect(readCommandPosition(words)).toEqual(readCommandPosition(words));
    expect(words).toEqual(copy);
  });
});

describe("T-1659 timeout·setsid·stdbuf·ionice·flock·caffeinate·arch 뒤의 명령 자리", () => {
  const NEW_WRAPPERS = ["timeout", "setsid", "stdbuf", "ionice", "flock", "caffeinate", "arch"];

  it.each([
    ["timeout 5 rm a", "timeout"],
    ["setsid rm a", "setsid"],
    ["stdbuf -o 0 rm a", "stdbuf"],
    ["ionice -c 3 rm a", "ionice"],
    ["flock /tmp/l rm a", "flock"],
    ["caffeinate rm a", "caffeinate"],
    ["arch rm a", "arch"],
  ])("T-1659 V1 일곱 낱말을 벗긴다 — %s", (command, wrapper) => {
    const reading = read(command);
    expect(reading).toMatchObject({ name: "rm", effect: "delete", certain: true, stripped: [wrapper] });
    expect(reading.operands.map((word) => word.text)).toEqual(["a"]);
  });

  it("T-1659 V2 basename 비교", () => {
    expect(read("/usr/bin/timeout 5 rm a")).toMatchObject({ name: "rm", stripped: ["timeout"] });
    expect(read("/usr/bin/flock /tmp/l rm a")).toMatchObject({ name: "rm", stripped: ["flock"] });
  });

  it.each([
    ["timeout 5 rm a", 2],
    ["flock /tmp/l rm a", 2],
    ["setsid rm a", 1],
    ["caffeinate rm a", 1],
    ["arch rm a", 1],
    ["stdbuf rm a", 1],
    ["ionice rm a", 1],
  ])("T-1659 V3 위치 인자 수 — 명령을 먹지 않는다 — %s", (command, index) => {
    const reading = read(command);
    expect(reading).toMatchObject({ name: "rm", index });
    expect(reading.stripped).not.toContain("5");
    expect(reading.stripped).not.toContain("/tmp/l");
  });

  it.each([
    "timeout -s KILL 5 rm a",
    "timeout -k 1 5 rm a",
    "timeout --signal KILL --kill-after 1 5 rm a",
    "flock -w 3 /tmp/l rm a",
    "flock --timeout 3 /tmp/l rm a",
    "flock -E 9 /tmp/l rm a",
    "flock /tmp/l -w 3 rm a",
  ])("T-1659 V4 값 옵션과 위치 인자 순서 — %s", (command) => {
    expect(read(command)).toMatchObject({ name: "rm", certain: true });
  });

  it.each([
    ["nice -n 5 timeout 5 rm a", ["nice", "timeout"]],
    ["timeout 5 flock /tmp/l rm a", ["timeout", "flock"]],
    ["sudo timeout 5 rm a", ["sudo", "timeout"]],
    ["timeout 5 sudo rm a", ["timeout", "sudo"]],
    ["FOO=1 timeout 5 rm a", ["timeout"]],
  ])("T-1659 V5 겹친 감싸기 — 위치 인자는 감싸는 낱말마다 — %s", (command, stripped) => {
    expect(read(command)).toMatchObject({ name: "rm", stripped });
  });

  it.each([
    "stdbuf -i 0 rm a",
    "stdbuf -e 0 rm a",
    "stdbuf --input 0 rm a",
    "stdbuf --output 0 rm a",
    "stdbuf --error 0 rm a",
    "ionice -n 7 -c 2 rm a",
    "ionice --class 2 --classdata 7 rm a",
    "caffeinate -t 5 rm a",
    "caffeinate -w 123 rm a",
    "arch -arch x86_64 rm a",
    "arch -d X rm a",
    "arch -e A=1 rm a",
  ])("T-1659 V6 값 옵션의 값은 명령이 아니다 — %s", (command) => {
    expect(read(command)).toMatchObject({ name: "rm", certain: true });
  });

  it.each([
    ["setsid -f rm a", "rm"],
    ["timeout --foreground 5 rm a", "rm"],
    ["stdbuf -o0 rm a", "rm"],
    ["ionice -c3 rm a", "rm"],
    ["caffeinate -i rm a", "rm"],
    ["arch -arm64 rm a", "rm"],
    ["timeout $(echo 5) rm a", undefined],
    ["timeout `echo 5` rm a", undefined],
    ["flock $(mktemp) rm a", undefined],
  ])("T-1659 V7 불확실 — 막는 쪽 — %s", (command, name) => {
    const reading = read(command);
    expect(reading.certain).toBe(false);
    if (name !== undefined) expect(reading.name).toBe(name);
  });

  it.each(['flock "$L" rm a', "flock $L rm a", "timeout $T rm a"])(
    "T-1659 V12 변수 전개 위치 인자는 다른 낱말처럼 확실하다(nice -n $N 과 같다) — %s",
    (command) => {
      expect(read(command)).toMatchObject({ name: "rm", certain: true, index: 2 });
      expect(read("nice -n $N rm a")).toMatchObject({ name: "rm", certain: true });
    },
  );

  it.each([
    ["timeout 5", "5"],
    ["flock /tmp/l", "l"],
  ])("T-1659 V8 위치 인자만 있고 명령이 없다 — %s", (command, operand) => {
    const reading = read(command);
    expect(reading.name).not.toBe(operand);
    expect(reading.name).not.toBe(command.split(" ")[1]);
  });

  it("T-1659 V9 flock -c 의 따옴표 한 낱말은 안쪽을 읽지 않는다(불확실)", () => {
    const reading = read("flock /tmp/l -c 'rm a'");
    expect(reading.certain).toBe(false);
    expect(reading.name).not.toBe("rm");
  });

  it.each([
    ["timeoutx rm a", "timeoutx"],
    ["archive rm a", "archive"],
    ["grep timeout f", "grep"],
  ])("T-1659 V10 감싸는 낱말이 아닌 이름은 그대로 — %s", (command, name) => {
    expect(read(command).name).toBe(name);
  });

  it("T-1659 V11 순수 — 같은 입력은 같은 결과, 입력을 바꾸지 않는다", () => {
    const words = readShellArguments("timeout -k 1 5 flock /tmp/l rm -rf a")[0]!;
    const copy = structuredClone(words);
    expect(readCommandPosition(words)).toEqual(readCommandPosition(words));
    expect(words).toEqual(copy);
  });

  // T-1663 이 여섯 낱말을 더했다 — 목록과 위치 인자 수가 그만큼 넓어진다(chrt·sg·taskset 이 1).
  it("T-1659 P1 어휘표의 감싸는 낱말 — 정확히 이 목록, 명령 앞 위치 인자는 timeout·flock·chrt·sg·taskset 만 1", () => {
    expect([...SHELL_WRAPPERS.keys()].sort()).toEqual(
      [
        ...["sudo", "doas", "env", "command", "builtin", "exec", "nohup", "nice", "time", "xargs"],
        ...NEW_WRAPPERS,
        ...["chrt", "taskset", "unbuffer", "runuser", "sg", "numactl"],
      ].sort(),
    );
    const leading = [...SHELL_WRAPPERS].flatMap(([name, entry]) =>
      entry.leadingOperands === undefined ? [] : [[name, entry.leadingOperands] as const],
    );
    expect(leading.sort()).toEqual([
      ["chrt", 1],
      ["flock", 1],
      ["sg", 1],
      ["taskset", 1],
      ["timeout", 1],
    ]);
  });

  it("T-1659 P2 새 낱말은 권한 상승이 아니다", () => {
    expect([...ELEVATING_WRAPPERS].sort()).toEqual(["doas", "sudo"]);
  });

  it.each([
    ["timeout", ["-s", "--signal", "-k", "--kill-after"]],
    ["setsid", []],
    ["stdbuf", ["-i", "-o", "-e", "--input", "--output", "--error"]],
    ["ionice", ["-c", "--class", "-n", "--classdata"]],
    ["flock", ["-w", "--wait", "--timeout", "-E", "--conflict-exit-code"]],
    ["caffeinate", ["-t", "-w"]],
    ["arch", ["-arch", "-d", "-e"]],
  ])("T-1659 P3 %s 의 값 옵션 — 매뉴얼의 값을 받는 옵션만", (name, options) => {
    expect([...(SHELL_WRAPPERS.get(name)?.valueOptions ?? ["(없음)"])].sort()).toEqual([...options].sort());
  });
});

describe("T-1584 어휘표에서 파생된 목록 — 바뀌면 판정기가 바뀐다", () => {
  it("R1 바꾸는 명령(변경 신호·개인층 사유가 쓴다) — 정확히 이 목록", () => {
    // 묶음 B16(T-1676)이 wget 을 더했다 — 기본이 파일 저장.
    expect([...CHANGING_COMMANDS].sort()).toEqual(
      ["cp", "dd", "install", "mv", "rm", "rmdir", "shred", "tee", "trash", "truncate", "unlink", "wget"].sort(),
    );
    // T-1622 이 curl 을, 묶음 B16(T-1677)이 find 를 더했다 — 옵션으로 파일을 바꾸는 명령.
    expect([...FLAG_WRITING_COMMANDS.keys()].sort()).toEqual(["curl", "find", "sed"]);
  });

  it("R1 지우기·옮기기(핵심 폴더·뼈대·삭제 피연산자가 쓴다) — 정확히 이 목록", () => {
    expect([...commandsWithEffect(["delete", "move"])].sort()).toEqual(
      ["mv", "rm", "rmdir", "shred", "trash", "unlink"].sort(),
    );
    expect([...commandsWithEffect(["delete"])].sort()).toEqual(["rm", "rmdir", "shred", "trash", "unlink"].sort());
  });

  it("R1 권한 상승 낱말(위험 명령 사전 검사가 쓴다)", () => {
    expect([...ELEVATING_WRAPPERS].sort()).toEqual(["doas", "sudo"]);
  });

  it("R2 게이트 READONLY_COMMANDS 는 모두 어휘표에서 read", () => {
    for (const name of READONLY_COMMANDS) expect(SHELL_COMMANDS.get(name)?.effect, name).toBe("read");
  });

  it("T-2297 R1 게이트 읽기 목록 — 정확히 이 목록", () => {
    expect([...READONLY_COMMANDS].sort()).toEqual(
      ["cat", "echo", "find", "grep", "head", "ls", "readlink", "tail", "wc"],
    );
  });

  it("T-2297 R2 쓰는 플래그를 가진 읽기 명령은 게이트 목록 밖이다", () => {
    const flagged = [...SHELL_COMMANDS]
      .filter(([, entry]) => entry.effect === "read" && entry.writingFlag !== undefined)
      .map(([name]) => name);
    expect(flagged).toContain("sed");
    for (const name of flagged) expect(READONLY_COMMANDS.has(name), name).toBe(false);
  });

  it.each(["sed -n 1p /o/a", "sed -i s/a/b/ /o/a", "sed -n 'w /o/b' /o/a", "cat /o/a | sed s/a/b/"])(
    "PM-05 T-2297 sed 로 밖 경로를 읽는 명령은 지금처럼 쓰기로 본다 — %j",
    (command) => {
      expect(guessBashMode(command, READONLY_COMMANDS)).toBe("write");
    },
  );

  it("T-2275 V1 readlink 는 읽기 명령이다 — 파생 목록에는 없다", () => {
    expect(SHELL_COMMANDS.get("readlink")?.effect).toBe("read");
    expect(READONLY_COMMANDS.has("readlink")).toBe(true);
    expect(CHANGING_COMMANDS.has("readlink")).toBe(false);
    expect(FLAG_WRITING_COMMANDS.has("readlink")).toBe(false);
    expect(commandsWithEffect(["delete", "move"]).has("readlink")).toBe(false);
    expect(OPERAND_WRITING_COMMANDS.has("readlink")).toBe(false);
  });

  it("R2·T-1691 P6 find 의 쓰는 옵션표(읽기 추정이 쓴다) — 패턴이 아홉 옵션에만 맞는다", () => {
    const pattern = writingOptionPattern("find");
    for (const option of ["-delete", "-exec", "-execdir", "-fls", "-fprint", "-fprint0", "-fprintf", "-ok", "-okdir"]) {
      expect(pattern?.test(option), option).toBe(true);
    }
    for (const option of ["-ls", "-printf", "-executable", "-o"]) expect(pattern?.test(option), option).toBe(false);
  });
});

/** 숨긴 쓰기 옵션 술어 (T-1691) — 읽기 추정·변경 신호·개인층 이유가 함께 쓰는 판정 하나. */
describe("T-1691 mayBeWritingOption — 셸이 쓰는 옵션으로 바꿀 수 있는 낱말", () => {
  const F = writingOptionPattern("find")!;

  it.each(["-[d]elete", "-del?te", "-delet*", "-{delete,y}", "-{exec,x}"])("T-1691 P1 글롭·중괄호 대시 낱말 — %j", (t) => {
    expect(mayBeWritingOption(t, F)).toBe(true);
  });

  it.each(["$OPT", "${OPT}", '"$X"'])("T-1691 P2 변수 — %j", (t) => {
    expect(mayBeWritingOption(t, F)).toBe(true);
  });

  it.each(["$HOME/x", "${HOME}/x"])("T-1691 P3 $HOME 은 예외 — %j", (t) => {
    expect(mayBeWritingOption(t, F)).toBe(false);
  });

  it.each(["'-delete'", '-de"le"te', "\\-delete", "-DELETE", "--delete"])("T-1691 P4 따옴표·백슬래시를 떼고 맞춘다 — %j", (t) => {
    expect(mayBeWritingOption(t, F)).toBe(true);
  });

  it.each(["-name", "-print", "-printf", "-executable", "-deletex", "-delete-me", "*.md", "delete"])(
    "T-1691 P5 쓰지 않는 낱말 — %j",
    (t) => {
      expect(mayBeWritingOption(t, F)).toBe(false);
    },
  );

  it("T-1691 P7 쓰는 옵션이 없는 명령은 패턴이 없다", () => {
    expect(writingOptionPattern("ls")).toBeUndefined();
  });

  it("T-1691 P8 sed·curl 의 옵션 패턴도 같은 술어로 본다", () => {
    const sed = FLAG_WRITING_COMMANDS.get("sed")!;
    const curl = FLAG_WRITING_COMMANDS.get("curl")!;
    expect(mayBeWritingOption("-[i]", sed)).toBe(true);
    expect(mayBeWritingOption("-{o,}", curl)).toBe(true);
    expect(mayBeWritingOption("-n", sed)).toBe(false);
  });
});

describe("T-1716 mayBeWritingOption — 받아들인 한계", () => {
  const F = writingOptionPattern("find")!;

  it.each(["*", "[-]delete", "?delete"])("PM-12 M1 T-1716 글롭으로 시작하는 %j 는 쓰기 옵션으로 보지 않는다 (대시 파일로 전개될 수 있어도)", (t) => {
    expect(mayBeWritingOption(t, F)).toBe(false);
  });
});

describe("T-1663 chrt·taskset·unbuffer·runuser·sg·numactl 뒤의 명령 자리", () => {
  it.each([
    ["chrt 10 rm -rf T", ["chrt"]],
    ["chrt -f 10 rm -rf T", ["chrt"]],
    ["chrt -d -T 1000 -P 2000 -D 1500 0 rm T", ["chrt"]],
    ["taskset 0x3 rm T", ["taskset"]],
    ["taskset -c 0-2 rm T", ["taskset"]],
    ["unbuffer rm T", ["unbuffer"]],
    ["unbuffer -p rm T", ["unbuffer"]],
    ["runuser -u bob rm T", ["runuser"]],
    ["runuser --user bob -g staff rm T", ["runuser"]],
    ["sg staff rm T", ["sg"]],
    ["numactl -N 0 -m 0 rm T", ["numactl"]],
    ["numactl --cpunodebind 0 --membind 0 rm T", ["numactl"]],
    ["numactl -C 0-3 rm T", ["numactl"]],
    ["numactl -i all rm T", ["numactl"]],
    ["sudo chrt 10 nice rm T", ["sudo", "chrt", "nice"]],
  ])("T-1663 C1 감싸는 낱말을 벗기고 rm 을 명령으로 읽는다 — %s", (command, stripped) => {
    const reading = read(command);
    expect(reading.name).toBe("rm");
    expect(reading.effect).toBe("delete");
    expect(reading.stripped).toEqual(stripped);
  });

  it("T-1663 C2 chrt 의 우선순위는 생략될 수 있다 — 숫자가 아니면 명령이다(chrt -o rm ~/Documents)", () => {
    const reading = read("chrt -o rm -rf ~/Documents");
    expect(reading.name).toBe("rm");
    expect(reading.operands.map((word) => word.text)).toEqual(["-rf", "~/Documents"]);
  });

  it.each(['runuser -l bob -c "rm T"', 'runuser -u bob --session-command "rm T"', 'sg staff -c "rm T"'])(
    "T-1663 C3 셸 문자열을 받는 -c 는 값 옵션이 아니다 — 읽기가 확실하지 않다 — %s",
    (command) => {
      expect(read(command).certain).toBe(false);
    },
  );

  it.each([
    [
      "chrt",
      ["-T", "--sched-runtime", "-P", "--sched-period", "-D", "--sched-deadline", "-U", "--clamp-min", "-X", "--clamp-max"],
    ],
    ["taskset", []],
    ["unbuffer", []],
    [
      "runuser",
      ["-u", "--user", "-g", "--group", "-G", "--supp-group", "-s", "--shell", "-w", "--whitelist-environment"],
    ],
    ["sg", []],
    [
      "numactl",
      [
        ...["-i", "--interleave", "-w", "--weighted-interleave", "-m", "--membind", "-N", "--cpunodebind"],
        ...["-C", "--physcpubind", "-p", "--preferred", "-P", "--preferred-many"],
      ],
    ],
  ])("T-1663 C4 %s 의 값 옵션 — 매뉴얼의 값을 받는 옵션만", (name, options) => {
    expect([...(SHELL_WRAPPERS.get(name)?.valueOptions ?? ["(없음)"])].sort()).toEqual([...options].sort());
  });

  it("T-1663 C5 runuser 는 권한 상승 낱말이 아니다", () => {
    expect([...ELEVATING_WRAPPERS].sort()).toEqual(["doas", "sudo"]);
  });

  it.each(["timeout 5 rm T", "flock /tmp/l rm T"])(
    "T-1663 C6 모양 칸이 없는 줄은 셈만으로 건너뛴다(그대로) — %s",
    (command) => {
      expect(read(command).name).toBe("rm");
    },
  );

  it("T-1663 C7 모양 칸이 없는 줄은 숫자가 아닌 위치 인자도 건너뛴다 — timeout abc rm 의 명령은 rm", () => {
    expect(read("timeout abc rm T").name).toBe("rm");
  });
});

describe("T-1622 curl 의 출력 옵션 — 옵션으로 파일을 쓴다", () => {
  it.each([
    "curl -o f https://x",
    "curl --output f https://x",
    "curl --output=f https://x",
    "curl -O https://x/f",
    "curl --remote-name https://x/f",
    "curl --remote-name-all https://x/f",
    "curl --output-dir d -O https://x/f",
    "curl -sSLo f https://x",
    "curl -ofile https://x",
  ])("T-1622 V1 출력 옵션이 있으면 effect write — %s", (command) => {
    expect(read(command)).toMatchObject({ name: "curl", effect: "write" });
  });

  it.each(["curl https://x", "curl -s https://x", "curl --oauth2-bearer t https://x"])(
    "T-1622 V2 출력 옵션이 없으면 effect unknown(읽기로 단정하지 않는다) — %s",
    (command) => {
      expect(read(command)).toMatchObject({ name: "curl", effect: "unknown" });
    },
  );

  it("T-1622 V3 curl 은 이름만으로 바꾸는 명령이 아니다", () => {
    expect(CHANGING_COMMANDS.has("curl")).toBe(false);
  });
});

describe("T-1676 curl 의 다른 파일 쓰기 옵션과 wget", () => {
  it.each([
    "curl -D h https://x",
    "curl -sSD h https://x",
    "curl -Dh https://x",
    "curl -c jar https://x",
    "curl -sc jar https://x",
    "curl --dump-header h https://x",
    "curl --dump-header=h https://x",
    "curl --cookie-jar j https://x",
    "curl --etag-save e https://x",
    "curl --libcurl c.c https://x",
    "curl --hsts f https://x",
    "curl --alt-svc f https://x",
    "curl --trace f https://x",
    "curl --trace=f https://x",
    "curl --trace-ascii f https://x",
    "curl --stderr f https://x",
    "curl --ssl-sessions f https://x",
  ])("T-1676 A1~A14 파일을 쓰는 옵션이면 effect write — %s", (command) => {
    expect(read(command)).toMatchObject({ name: "curl", effect: "write" });
  });

  it("T-1676 A19 묶음 안에 붙은 값의 D 도 쓰기로 본다(curl -XDELETE) — 받아들인 과대 판정", () => {
    expect(read("curl -XDELETE https://x")).toMatchObject({ name: "curl", effect: "write" });
  });

  it.each([
    "curl --trace-time https://x",
    "curl --trace-ids https://x",
    "curl --trace-config all https://x",
    "curl -s https://x",
    "curl -sSL https://x",
    "curl -b jar https://x",
    "curl --cookie jar https://x",
    "curl https://x",
  ])("T-1676 A15~A18·A20 쓰지 않는 옵션은 effect unknown 그대로 — %s", (command) => {
    expect(read(command)).toMatchObject({ name: "curl", effect: "unknown" });
  });

  it("T-1676 W1 wget 은 이름만으로 파일을 쓰는 명령이다(기본 저장)", () => {
    expect(read("wget https://x/f")).toMatchObject({ name: "wget", effect: "write" });
    expect(CHANGING_COMMANDS.has("wget")).toBe(true);
  });
});

describe("T-1677 find 의 쓰는 옵션 — 변경 신호가 읽는 패턴", () => {
  const pattern = FLAG_WRITING_COMMANDS.get("find");

  it.each(["-delete", "--delete", "-DELETE", "-fprint", "-fprint0", "-fprintf", "-fls"])(
    "T-1677 L3 바꾸는 쓰기 옵션에 맞는다 — %s",
    (option) => {
      expect(pattern?.test(option)).toBe(true);
    },
  );

  it.each(["-exec", "-execdir", "-ok", "-okdir", "-name", "-print", "-deletex", "-delete-me", "delete"])(
    "T-1677 L3 읽기·unknown 옵션과 다른 낱말에는 맞지 않는다 — %s",
    (option) => {
      expect(pattern?.test(option)).toBe(false);
    },
  );

  it("T-1677 L4 find·curl 은 이름만으로 바꾸는 명령이 아니다", () => {
    expect(CHANGING_COMMANDS.has("find")).toBe(false);
    expect(CHANGING_COMMANDS.has("curl")).toBe(false);
  });
});

/** run 20261127_bundle-b22 §5 — 쓰는 옵션의 값이 곧 쓰는 파일(T-1678). */
describe("T-1678 옵션 값으로 쓰는 파일", () => {
  const files = (command: string) => readFlagWrittenFiles(read(command)).map((file) => file.text);

  it("C-R1 짧은 옵션 + 다음 낱말", () => {
    expect(files("curl -o out.txt https://x")).toEqual(["out.txt"]);
  });

  it("C-R2 긴 이름 + 다음 낱말 / =", () => {
    expect(files("curl --output out.txt https://x")).toEqual(["out.txt"]);
    expect(files("curl --output=out.txt https://x")).toEqual(["out.txt"]);
  });

  it("C-R3 붙여 쓴 값(첫 글자) — word 는 그 낱말", () => {
    const found = readFlagWrittenFiles(read("curl -oout.txt https://x"));
    expect(found.map((file) => file.text)).toEqual(["out.txt"]);
    expect(found[0]!.word.text).toBe("-oout.txt");
  });

  it("C-R4 묶음 마지막 글자", () => {
    expect(files("curl -sSLo f.txt https://x")).toEqual(["f.txt"]);
  });

  it("C-R4b 여러 개 — 명령 글자 순서", () => {
    expect(files("curl -D h.txt -c jar.txt -o out.txt https://x")).toEqual(["h.txt", "jar.txt", "out.txt"]);
  });

  it.each([
    "output",
    "dump-header",
    "cookie-jar",
    "etag-save",
    "libcurl",
    "hsts",
    "alt-svc",
    "trace",
    "trace-ascii",
    "stderr",
    "ssl-sessions",
  ])("C-R4c 긴 이름 --%s", (name) => {
    expect(files(`curl --${name} v.txt https://x`)).toEqual(["v.txt"]);
  });

  // T-1726(사용자 결정 2026-11-28)이 묶음을 왼쪽부터 읽게 바꿨다 — 값 받는 글자가 앞에 없으면 가운데 파일 글자도 센다.
  it("C-R5 묶음 가운데 파일 글자는 나머지를 낸다 (T-1726 기대값 변경 — 예전엔 빈 목록)", () => {
    expect(files("curl -sSofile https://x")).toEqual(["file"]);
  });

  it("C-R6 값 없는 쓰기 옵션", () => {
    for (const command of ["curl -O https://x/a", "curl --remote-name https://x/a", "curl --remote-name-all https://x/a"]) {
      expect(files(command), command).toEqual([]);
    }
  });

  it("C-R7 폴더 옵션", () => {
    expect(files("curl --output-dir d https://x")).toEqual([]);
  });

  it("C-R8 패턴만 맞는 낱말", () => {
    expect(files("curl -XPOST https://x")).toEqual([]);
  });

  it("C-R9 sed -i 의 값은 파일이 아니다", () => {
    expect(files("sed -i.bak s/a/b/ f.txt")).toEqual([]);
    expect(files("sed -i s/a/b/ f.txt")).toEqual([]);
  });

  it("C-R10 값 낱말이 없다", () => {
    expect(files("curl https://x -o")).toEqual([]);
  });

  it("C-R11 다른 명령", () => {
    expect(files("ls -o x")).toEqual([]);
    expect(files("echo -o x")).toEqual([]);
  });

  it("C-R12 감싸는 낱말 뒤", () => {
    expect(files("timeout 5 curl -o out.txt https://x")).toEqual(["out.txt"]);
  });

  // 묶음 D3(T-1697)이 fileValues 를 writingFlag 밖 명령 항목으로 올렸다 — 값 옵션은 쓰기 플래그 패턴에 맞거나 명령 자체가
  // 바꾸는 명령이다(wget). curl 은 여전히 패턴에 맞아야 한다(넓힌 갈래로 빠지지 않게).
  it("C-INV1 fileValues 의 옵션은 모두 쓰기 신호다 — writingFlag.pattern 에 맞거나 바꾸는 명령", () => {
    let seen = 0;
    for (const [name, entry] of SHELL_COMMANDS) {
      const values = entry.fileValues;
      if (values === undefined) continue;
      seen += 1;
      const words = [...values.short].map((letter) => `-${letter}`).concat(values.long.map((long) => `--${long}`));
      for (const word of words) {
        const sign = entry.writingFlag?.pattern.test(word) === true || CHANGING_COMMANDS.has(name);
        expect(sign, `${name} ${word}`).toBe(true);
      }
    }
    expect(seen).toBeGreaterThanOrEqual(2);
    const curl = SHELL_COMMANDS.get("curl")!;
    const curlWords = [...curl.fileValues!.short].map((l) => `-${l}`).concat(curl.fileValues!.long.map((l) => `--${l}`));
    for (const word of curlWords) expect(curl.writingFlag!.pattern.test(word), `curl ${word}`).toBe(true);
    expect(SHELL_COMMANDS.get("sed")?.fileValues).toBeUndefined();
  });
});

/** run 20261127_bundle-d1 §5 E1~E7 — 명령 위치 효과도 숨긴 옵션을 같은 술어로 읽는다 (T-1704). */
describe("T-1704 effectOf — 숨긴 쓰기 옵션은 unknown", () => {
  it.each([
    ["find x -delete", "delete"],
    ["sed -i s/a/b/ f", "overwrite"],
    ["find x -[d]elete", "unknown"],
    ["sed -[i] s/a/b/ f", "unknown"],
    ["find x $OPT", "unknown"],
    ["find x -name y", "read"],
    ["sed -n p f", "read"],
    ["find x -exec rm {} ; -[d]elete", "unknown"],
    ["find x -delete -[e]xec", "unknown"],
    ["sed -i $X f", "overwrite"],
  ] as const)("T-1704 %j → %s", (command, effect) => {
    expect(read(command).effect).toBe(effect);
  });
});

/** run 20261127_bundle-d1 §5 S1~S6 — sed 의 긴 이름 `--in-place` (T-1705). */
describe("T-1705 sed --in-place 는 제자리 편집", () => {
  const sed = FLAG_WRITING_COMMANDS.get("sed")!;

  it.each([
    "sed --in-place s/a/b/ f",
    "sed --in-place=.bak s/a/b/ f",
    "sed --in s/a/b/ f",
    "sed --i s/a/b/ f",
    "sed --in-plac s/a/b/ f",
    "env sed --in-place s/a/b/ f",
    'sed "--in-place" s/a/b/ f',
  ])("T-1705 S1~S5 %j 는 sed -i 와 같은 효과", (command) => {
    expect(read(command).effect).toBe(read("sed -i s/a/b/ f").effect);
    expect(read(command).effect).toBe("overwrite");
  });

  it.each(["--quiet", "--expression=p", "--null-data", "--in-placex", "--in-place-x"])(
    "T-1705 S6 %j 는 제자리 편집 아님",
    (option) => {
      expect(read(`sed ${option} p f`).effect).toBe("read");
      expect(mayBeWritingOption(option, sed)).toBe(false);
    },
  );
});

/** run 20261127_bundle-d1 §5 B1~B8 — 대시가 중괄호 안에 있는 모양 (T-1706). */
describe("T-1706 mayBeWritingOption — 중괄호 갈래가 대시로 시작한다", () => {
  const F = writingOptionPattern("find")!;

  it.each(["{-delete,}", "{a,-delete}", "{{-x,},}", "'{-delete,}'", "{,-delete}"])("T-1706 B1~B4 %j 는 쓰기일 수 있음", (t) => {
    expect(mayBeWritingOption(t, F)).toBe(true);
  });

  it.each(["{}", "x{1,2}", "x{-a,}", "{a,b}", "{a-b,c}"])("T-1706 B5~B8 %j 는 아님", (t) => {
    expect(mayBeWritingOption(t, F)).toBe(false);
  });

  it("T-1706 B1 find /i/docs {-delete,} 의 명령 위치 효과는 unknown", () => {
    expect(read("find /i/docs {-delete,}").effect).toBe("unknown");
  });
});

/** run 20261127_bundle-d3 §5 A — wget 의 `-O` 값 (T-1697). */
describe("T-1697 wget 의 -O 값", () => {
  const files = (command: string) => readFlagWrittenFiles(read(command)).map((file) => file.text);

  it("D3-W1 wget -O f", () => {
    expect(files("wget -O out.txt https://x")).toEqual(["out.txt"]);
  });

  it("D3-W2 --output-document", () => {
    expect(files("wget --output-document out.txt https://x")).toEqual(["out.txt"]);
    expect(files("wget --output-document=out.txt https://x")).toEqual(["out.txt"]);
  });

  it("D3-W3 붙은 값·묶음 끝", () => {
    expect(files("wget -Oout.txt https://x")).toEqual(["out.txt"]);
    expect(files("wget -qO out.txt https://x")).toEqual(["out.txt"]);
  });

  it("D3-W4 값 - 는 이 층에서 그대로(표준 출력을 빼는 것은 렉서 — D3-L6)", () => {
    expect(files("wget -O - https://x")).toEqual(["-"]);
  });

  it("D3-W4b 옵션 없음", () => {
    expect(files("wget https://x")).toEqual([]);
  });

  it("D3-W5 긴 이름 접두어는 읽지 않는다", () => {
    expect(files("wget --output-doc out.txt https://x")).toEqual([]);
  });

  // 묶음 H1(T-1722)이 로그 옵션을 어휘표에 더해 기대값이 바뀌었다.
  it("D3-W6·H1-W1 짧은 -o(로그)도 쓰는 파일", () => {
    expect(files("wget -o log.txt https://x")).toEqual(["log.txt"]);
  });

  it("D3-W7 wget 은 쓰기 플래그 명령이 아니다", () => {
    expect(FLAG_WRITING_COMMANDS.has("wget")).toBe(false);
  });

  it("D3-W8 wget \"$URL\" 의 효과는 write", () => {
    expect(read('wget "$URL"').effect).toBe("write");
  });
});

/** run 20261127_bundle-d3 §5 B — sed -i 의 파일 피연산자 (T-1698). */
describe("T-1698 sed -i 의 파일 피연산자", () => {
  const files = (command: string) => readOperandWrittenFiles(read(command)).map((file) => file.text);

  it("D3-S1 sed -i s/a/b/ f", () => {
    expect(files("sed -i s/a/b/ f.txt")).toEqual(["f.txt"]);
  });

  it.each(["sed -i.bak s/a/b/ f.txt", "sed -in s/a/b/ f.txt", "sed -ie s/a/b/ f.txt"])("D3-S2 %j — i 뒤 붙은 글자는 접미사", (c) => {
    expect(files(c)).toEqual(["f.txt"]);
  });

  it.each(["sed -Ei s/a/b/ f.txt", "sed -ni p f.txt"])("D3-S3 %j — i 가 묶음 끝", (c) => {
    expect(files(c)).toEqual(["f.txt"]);
  });

  it.each(["sed --in-place s/a/b/ f.txt", "sed --in-place=.bak s/a/b/ f.txt", "sed --in-pl s/a/b/ f.txt"])(
    "D3-S4 %j — 긴 이름",
    (c) => {
      expect(files(c)).toEqual(["f.txt"]);
    },
  );

  it.each(["sed -i -e s/a/b/ f.txt g.txt", "sed -i --expression=s/a/b/ f.txt g.txt"])("D3-S5 %j — 스크립트 옵션", (c) => {
    expect(files(c)).toEqual(["f.txt", "g.txt"]);
  });

  it.each(["sed -i -f prog.sed f.txt", "sed -i --file=prog.sed f.txt"])("D3-S6 %j — 스크립트 파일은 대상 아님", (c) => {
    expect(files(c)).toEqual(["f.txt"]);
  });

  it.each(["sed -e s/a/b/ -i f.txt", "sed s/a/b/ f.txt -i"])("D3-S7 %j — 옵션 위치 무관", (c) => {
    expect(files(c)).toEqual(["f.txt"]);
  });

  it("D3-S8 -- 뒤는 피연산자", () => {
    expect(files("sed -i -- s/a/b/ f.txt")).toEqual(["f.txt"]);
    expect(files("sed -i -e s/a/b/ -- -x.txt")).toEqual(["-x.txt"]);
  });

  it.each(["sed -i -l 80 s/a/b/ f.txt", "sed -i --line-length=80 s/a/b/ f.txt", "sed -i -n -E s/a/b/ f.txt"])(
    "D3-S9 %j — 값 옵션·값 없는 옵션",
    (c) => {
      expect(files(c)).toEqual(["f.txt"]);
    },
  );

  it("D3-S10 표준 입력·파일 없음", () => {
    expect(files("sed -i s/a/b/ -")).toEqual([]);
    expect(files("sed -i s/a/b/")).toEqual([]);
  });

  it("D3-S10b 표준 입력과 파일", () => {
    expect(files("sed -i s/a/b/ - f.txt")).toEqual(["f.txt"]);
  });

  it.each(["sed s/a/b/ f.txt", "sed -n p f.txt", "sed -e s/a/b/ f.txt"])("D3-S11 %j — 쓰기 플래그 없음", (c) => {
    expect(files(c)).toEqual([]);
  });

  it.each(["sed -i -X s/a/b/ f.txt", "sed -i --frobnicate s/a/b/ f.txt"])("D3-S12 %j — 표에 없는 옵션은 좁게", (c) => {
    expect(files(c)).toEqual([]);
  });

  it.each(["sed -i '' s/a/b/ f.txt", "sed -i .bak s/a/b/ f.txt", "sed -Ei '' s/a/b/ f.txt", "sed -i '' -e s/a/b/ f.txt"])(
    "D3-S13 %j — BSD 의 분리된 접미사",
    (c) => {
      expect(files(c)).toEqual(["f.txt"]);
    },
  );

  it("D3-S14 결정적", () => {
    expect(files("sed -i s/a/b/ f.txt")).toEqual(files("sed -i s/a/b/ f.txt"));
  });

  it("C-R9 와 같이 옵션 값 읽기에는 나오지 않는다", () => {
    expect(readFlagWrittenFiles(read("sed -i s/a/b/ f.txt"))).toEqual([]);
  });
});

/** run 20261128_bundle-h1 §5 A — wget 의 로그·쿠키 파일 옵션 값도 쓰는 파일 (T-1722). */
describe("T-1722 wget 의 다른 파일 쓰기 옵션", () => {
  const files = (command: string) => readFlagWrittenFiles(read(command)).map((file) => file.text);

  it("H1-W2 짧은 -a", () => {
    expect(files("wget -a log.txt https://x")).toEqual(["log.txt"]);
  });

  it.each([
    ["--output-file log.txt", "log.txt"],
    ["--output-file=log.txt", "log.txt"],
    ["--append-output a.log", "a.log"],
    ["--append-output=a.log", "a.log"],
    ["--save-cookies c.txt", "c.txt"],
    ["--save-cookies=c.txt", "c.txt"],
  ])("H1-W3 긴 이름 %s", (option, file) => {
    expect(files(`wget ${option} https://x`)).toEqual([file]);
  });

  it.each(["-olog.txt", "-alog.txt", "-qo log.txt", "-qa log.txt"])("H1-W4 붙은 값·묶음 끝 %s", (option) => {
    expect(files(`wget ${option} https://x`)).toEqual(["log.txt"]);
  });

  it("H1-W5 옵션 여럿", () => {
    const found = files("wget -O out.txt -o log.txt --save-cookies c.txt https://x");
    expect([...found].sort()).toEqual(["c.txt", "log.txt", "out.txt"]);
  });

  it.each(["--output-f log.txt", "--save-cookie c.txt", "--append log.txt"])(
    "H1-W6 긴 이름 접두어는 읽지 않는다 %s",
    (option) => {
      expect(files(`wget ${option} https://x`)).toEqual([]);
    },
  );

  it("H1-W7 값 - 는 이 층에서 그대로", () => {
    expect(files("wget -o - https://x")).toEqual(["-"]);
  });

  it.each([
    ["-nv", []],
    ["-nc", []],
    ["-q", []],
    ["-c", []],
    ["-N", []],
    // T-1726 기대값 변경: 묶음을 왼쪽부터 읽어 `O` 의 나머지 `-` 를 낸다(H1-W7 과 같이 이 층에서 그대로 — 쓰기 대상은 거른다).
    ["-qO-", ["-"]],
    ["--load-cookies c.txt", []],
    ["--keep-session-cookies", []],
  ] as const)("H1-W8 흔한 모양의 과대 판정 없음 — %s", (option, expected) => {
    expect(files(`wget ${option} https://x`)).toEqual(expected);
  });

  it("H1-W9 curl 의 -a 는 파일 옵션이 아니다", () => {
    const found = files("curl -a -T f ftp://x");
    expect(found).not.toContain("f");
    expect(found).not.toContain("ftp://x");
  });

  it("H1-W10 효과는 write 그대로", () => {
    expect(read('wget -o log.txt "$URL"').effect).toBe("write");
  });
});

/** run 20261128_bundle-b1-shell-reading §5 F — 짧은 옵션 묶음은 왼쪽부터, 값 받는 글자에서 끝난다 (T-1726). */
describe("T-1726 짧은 옵션 묶음 — 값 받는 글자", () => {
  const files = (command: string) => readFlagWrittenFiles(read(command)).map((file) => file.text);
  const URL = "https://e.x/f";

  it.each([
    ["F-1", `wget -P/tmp/data ${URL}`],
    ["F-2", `wget -UMozilla ${URL}`],
    ["F-3", `curl -HAccept:abc ${URL}`],
    ["F-4", `wget -P /tmp/data ${URL}`],
    ["F-5", `curl -XPOSTo f ${URL}`],
  ])("%s %j — 값 안의 파일 글자는 옵션이 아니다", (_id, command) => {
    expect(files(command)).toEqual([]);
  });

  const SPEC_LETTERS = {
    wget: { letters: "PUetTwlARDIXQBi", fileEnding: "a" },
    curl: { letters: "HXduAexmrFbTKEwyYzC", fileEnding: "c" },
  } as const;

  it.each(
    Object.entries(SPEC_LETTERS).flatMap(([cmd, { letters, fileEnding }]) =>
      [...letters].map((letter) => [cmd, letter, fileEnding] as const),
    ),
  )("F-V %s -%s<값…%s> URL — 쓰기 대상 없음", (cmd, letter, fileEnding) => {
    expect(files(`${cmd} -${letter}val${fileEnding} ${URL}`)).toEqual([]);
  });

  it("F-6 첫 글자 파일 글자 + 붙은 값", () => {
    expect(files(`wget -Oout ${URL}`)).toEqual(["out"]);
    expect(files(`curl -oout ${URL}`)).toEqual(["out"]);
  });

  it("F-7 마지막 글자 파일 글자 + 다음 낱말", () => {
    expect(files(`curl -sSLo f ${URL}`)).toEqual(["f"]);
    expect(files(`wget -qO f ${URL}`)).toEqual(["f"]);
  });

  it("F-8 가운데 파일 글자는 나머지가 값", () => {
    expect(files(`curl -sSofile ${URL}`)).toEqual(["file"]);
  });

  it("F-9 값 없는 플래그 여럿 뒤 파일 글자", () => {
    expect(files(`curl -sSLfko f ${URL}`)).toEqual(["f"]);
    expect(files(`wget -qcO f ${URL}`)).toEqual(["f"]);
  });

  it("F-10 파일 글자 뒤 나머지는 값 글자여도 값", () => {
    expect(files("curl -oH f")).toEqual(["H"]);
  });

  it("F-11 옛 파일 글자 유지", () => {
    expect(files(`curl -D hdr -c jar ${URL}`)).toEqual(["hdr", "jar"]);
    expect(files(`wget -a log ${URL}`)).toEqual(["log"]);
  });

  it("F-D 어휘 불변식 — 값 글자와 파일 글자는 겹치지 않고, 스펙 예시 글자를 모두 담는다", () => {
    for (const [cmd, { letters }] of Object.entries(SPEC_LETTERS)) {
      const entry = SHELL_COMMANDS.get(cmd)!;
      const valueLetters = entry.valueLetters ?? "";
      for (const letter of entry.fileValues!.short) expect(valueLetters, `${cmd} -${letter}`).not.toContain(letter);
      for (const letter of letters) expect(valueLetters, `${cmd} -${letter}`).toContain(letter);
    }
  });
});

/** run 20261128_bundle-b1-shell-reading §5 L — wget 의 남은 파일 쓰기 옵션, 정확한 이름만 (T-1727). */
describe("T-1727 wget 긴 이름", () => {
  const files = (command: string) => readFlagWrittenFiles(read(command)).map((file) => file.text);
  const URL = "https://e.x/f";

  it("L-1 --rejected-log", () => {
    expect(files(`wget --rejected-log=r ${URL}`)).toEqual(["r"]);
    expect(files(`wget --rejected-log r ${URL}`)).toEqual(["r"]);
  });

  it("L-2 --warc-file", () => {
    expect(files(`wget --warc-file=w ${URL}`)).toEqual(["w"]);
    expect(files(`wget --warc-file w ${URL}`)).toEqual(["w"]);
  });

  it("L-3 기존 --output-document", () => {
    expect(files(`wget --output-document=o ${URL}`)).toEqual(["o"]);
  });

  it("L-4 curl 기존 긴 이름", () => {
    expect(files(`curl --output o ${URL}`)).toEqual(["o"]);
  });

  it("L-5 알려진 한계 — GNU 가 받는 줄인 긴 이름(--output-doc)은 쓰기 대상을 내지 않는다", () => {
    expect(files(`wget --output-doc=o ${URL}`)).toEqual([]);
    expect(files(`wget --output-doc o ${URL}`)).toEqual([]);
  });

  it("L-6 비슷한 이름은 아니다", () => {
    expect(files(`wget --rejected-lo=x ${URL}`)).toEqual([]);
    expect(files(`wget --warc=x ${URL}`)).toEqual([]);
  });
});

/** T-1826 — "every operand is a file written" is a mark on the vocabulary entry, read by every `tee` site. */
describe("T-1826 TEE 어휘표의 피연산자 쓰기 성질", () => {
  it("T-1826 TEE-1 OPERAND_WRITING_COMMANDS 는 tee 하나다", () => {
    expect([...OPERAND_WRITING_COMMANDS]).toEqual(["tee"]);
  });

  it("T-1826 TEE-2 writesOperands — tee 만 true", () => {
    expect(writesOperands("tee")).toBe(true);
    for (const name of ["cp", "install", "sed", "cat", "nope", undefined]) expect(writesOperands(name), String(name)).toBe(false);
  });

  it("T-1826 TEE-3 이 성질을 가진 명령은 모두 어휘표의 write 효과다", () => {
    for (const name of OPERAND_WRITING_COMMANDS) expect(SHELL_COMMANDS.get(name)?.effect, name).toBe("write");
  });

  it("T-1826 TEE-4 cp·install 은 write 효과지만 피연산자 전부 쓰기가 아니다", () => {
    for (const name of ["cp", "install"]) {
      expect(SHELL_COMMANDS.get(name)?.effect, name).toBe("write");
      expect(OPERAND_WRITING_COMMANDS.has(name), name).toBe(false);
    }
  });
});

/** run 20261207_t1909-awk-range §5 O·A — awk 의 첫 위치 인자는 프로그램 글이다 (T-1909). */
describe("T-1909 readProgramOperand — 명령이 실행하는 프로그램 낱말", () => {
  const program = (command: string) => readProgramOperand(read(command))?.text;

  it.each([
    ["O-1 범위 패턴", "awk '/^## a/,/^## b/' f.md", "/^## a/,/^## b/"],
    ["O-2 붙은 -F 값", "awk -F: '/re/' /etc/x", "/re/"],
    ["O-3 떨어진 -F 값", "awk -F ':' '/re/' /etc/x", "/re/"],
    ["O-4 -v", "awk -v x=1 '/re/' /f", "/re/"],
    ["O-4 --assign", "awk --assign x=1 '/re/' /f", "/re/"],
    ["O-4 --field-separator=", "awk --field-separator=: '/re/' /f", "/re/"],
    ["O-8 sudo 뒤", "sudo awk '/re/' /f", "/re/"],
    ["O-8 env 뒤", "env X=1 awk '/re/' /f", "/re/"],
    ["O-8 timeout 뒤", "timeout 5 awk '/re/' /f", "/re/"],
    ["-- 뒤", "awk -- '/re/' /f", "/re/"],
    ["리다이렉트 피연산자는 인자가 아니다", "awk < /x '/re/'", "/re/"],
  ] as const)("T-1909 %s — %j → %j", (_label, command, expected) => {
    expect(program(command)).toBe(expected);
  });

  it.each([
    ["O-5 -f", "awk -f /p.awk /data"],
    ["O-5 --file", "awk --file /p.awk /data"],
    ["O-5 --file=", "awk --file=/p.awk /data"],
    ["O-6 표에 없는 옵션", "awk -W lint '/re/' /f"],
    ["O-7 인자 없음", "awk"],
    ["O-7 값 옵션 뒤 끝", "awk -F:"],
    ["O-7 떨어진 값 옵션 뒤 끝", "awk -F"],
    ["O-9 cat", "cat '/re/' /f"],
    ["O-9 grep", "grep '/re/' /f"],
    ["O-9 sed", "sed -n '/a/,/b/p' /f"],
    ["O-10 awk 가 명령 자리가 아니다", "echo awk '/re/'"],
  ] as const)("T-1909 %s — %j → 없음", (_label, command) => {
    expect(program(command)).toBeUndefined();
  });

  it("T-1909 A-2 awk 의 효과는 어휘 밖 이름과 같은 unknown 이다", () => {
    expect(SHELL_COMMANDS.get("awk")?.effect).toBe("unknown");
    expect(read("awk '/re/' f").effect).toBe(read("zzz '/re/' f").effect);
    expect(read("awk '{print > \"/etc/x\"}' f").effect).toBe("unknown");
  });

  it("T-1909 A-4 파생 목록에 awk 가 없다", () => {
    expect(commandsWithEffect(["read", "write", "overwrite", "delete", "move"]).has("awk")).toBe(false);
    expect(CHANGING_COMMANDS.has("awk")).toBe(false);
    expect(FLAG_WRITING_COMMANDS.has("awk")).toBe(false);
    expect(OPERAND_WRITING_COMMANDS.has("awk")).toBe(false);
    expect(READONLY_COMMANDS.has("awk")).toBe(false);
  });
});

/** run 20261226_shell-tee-operand-reading §5 RWO — 쓰는 피연산자는 한 곳에서 읽고, 뺄지는 부르는 쪽이 정한다 (T-2298). */
describe("T-2298 readWrittenOperands — 피연산자에 쓰는 명령의 피연산자", () => {
  const MIXED = "env tee -a /x/a < /x/in - /x/b > /x/c";
  const marks = (command: string) =>
    readWrittenOperands(read(command)).map(({ word, dashWord, redirectOperand }) => [word.text, dashWord, redirectOperand]);

  it("RWO-1 쓴 순서대로, 대시 낱말과 리다이렉트 피연산자를 표시해 낸다", () => {
    expect(marks(MIXED)).toEqual([
      ["-a", true, false],
      ["/x/a", false, false],
      ["/x/in", false, true],
      ["-", true, false],
      ["/x/b", false, false],
      ["/x/c", false, true],
    ]);
  });

  it("RWO-2 아무것도 거르지 않는다 — 해석의 피연산자 그대로다", () => {
    const reading = read(MIXED);
    const written = readWrittenOperands(reading);
    expect(written).toHaveLength(reading.operands.length);
    written.forEach(({ word }, at) => expect(word).toBe(reading.operands[at]));
  });

  it.each(["tee /x/a", "/usr/bin/tee /x/a", "env tee /x/a", "A=1 tee /x/a", "sudo -u bob tee /x/a"])(
    "RWO-3 명령 위치의 모양은 가리지 않는다: %s",
    (command) => {
      expect(marks(command)).toEqual([["/x/a", false, false]]);
    },
  );

  it.each(["cat /x/a", "cp /x/a /x/b", "install /x/a /x/b", "sed -i s/a/b/ /x/f", "echo tee /x/a", "$T /x/a", ""])(
    "RWO-4 피연산자에 쓰지 않는 명령은 아무것도 내지 않는다: %j",
    (command) => {
      expect(marks(command)).toEqual([]);
    },
  );

  it("RWO-5 리다이렉트 피연산자가 없는 읽기에서는 표시가 늘 false 다", () => {
    const words = readShellPieces(MIXED).at(-1)?.words ?? [];
    const written = readWrittenOperands(readCommandPosition(words));
    expect(written.map(({ word, dashWord, redirectOperand }) => [word.text, dashWord, redirectOperand])).toEqual([
      ["-a", true, false],
      ["/x/a", false, false],
      ["-", true, false],
      ["/x/b", false, false],
    ]);
  });

  it("RWO-6 -- 도 대시 낱말이다", () => {
    expect(marks("tee -- /x/a")).toEqual([
      ["--", true, false],
      ["/x/a", false, false],
    ]);
  });
});

/** run 20261226_leading-redirect-command-t2327 §5 CP — 리다이렉트는 명령의 어느 자리에 와도 같은 명령이다 (T-2327). */
describe("T-2327 readCommandPosition — 앞·사이에 온 리다이렉트를 건너뛴다", () => {
  const wordsOf = (command: string) => readShellArguments(command).at(-1) ?? [];

  it.each([
    ["> f rm a", 1],
    ["> f > g rm a", 2],
    [">> f rm a", 1],
    ["< f rm a", 1],
    ["2> f rm a", 1],
    ["2>&1 rm a", 1],
  ] as const)("CP-1 명령 앞: %s", (command, index) => {
    const reading = read(command);
    expect(reading).toMatchObject({ name: "rm", effect: "delete", certain: true, stripped: [], index });
    expect(wordsOf(command)[reading.index]?.text).toBe("rm");
    expect(reading.operands.map((word) => word.text)).toEqual(["a"]);
  });

  it.each([
    ["env > f tee /x/a", 2, "tee", "env"],
    ["nice -n > f 5 tee /x/a", 4, "tee", "nice"],
    ["timeout > f 5 rm a", 3, "rm", "timeout"],
    ["flock > f /tmp/l rm a", 3, "rm", "flock"],
    ["sudo -u > f bob rm a", 4, "rm", "sudo"],
  ] as const)("CP-2 래퍼 뒤, 래퍼의 값·앞 피연산자 사이: %s", (command, index, name, wrapper) => {
    const reading = read(command);
    expect(reading).toMatchObject({ name, index, stripped: [wrapper], certain: true });
    expect(wordsOf(command)[reading.index]?.text).toBe(name);
  });

  it.each([
    ["> f A=1 tee /x/a", "tee", []],
    ["A=1 > f tee /x/a", "tee", []],
    ["> f sudo nice rm a", "rm", ["sudo", "nice"]],
    ["timeout 5 > f rm a", "rm", ["timeout"]],
  ] as const)("CP-3 할당·겹친 래퍼와 섞인 모양: %s", (command, name, stripped) => {
    expect(read(command)).toMatchObject({ name, stripped });
  });

  it("CP-4 명령 낱말이 없으면 이름도 없다 — 파일 이름은 명령이 아니다", () => {
    for (const command of ["> f", "> f > g"]) {
      expect(read(command), command).toMatchObject({ name: undefined, effect: "unknown" });
    }
    expect(read("env > f").name).toBeUndefined();
  });

  it("PM-12 CP-5 치환으로 만든 명령 이름은 앞에 리다이렉트가 와도 모른다", () => {
    expect(read("> f $(echo rm) a")).toMatchObject({ name: undefined, effect: "unknown", certain: false });
  });

  it("CP-6 피연산자는 명령 뒤 낱말만, 쓴 순서대로 표시째 낸다", () => {
    const marks = (command: string) => read(command).operands.map((word) => [word.text, word.redirectOperand === true]);
    expect(marks("> f tee /x/a > /x/b")).toEqual([
      ["/x/a", false],
      ["/x/b", true],
    ]);
    expect(marks("tee > /x/b /x/a")).toEqual([
      ["/x/b", true],
      ["/x/a", false],
    ]);
  });

  it("CP-7 같은 낱말은 같은 답을 내고 입력을 바꾸지 않는다", () => {
    const words = wordsOf("env > f nice -n > g 5 rm a");
    const copy = structuredClone(words);
    const first = readCommandPosition(words);
    expect(first.name).toBe("rm");
    expect(readCommandPosition(words)).toEqual(first);
    expect(words).toEqual(copy);
  });

  it.each([
    ["> f rm a", "rm a > f"],
    ["> f > g rm a", "rm a > f > g"],
    [">> f rm a", "rm a >> f"],
    ["< f rm a", "rm a < f"],
    ["2> f rm a", "rm a 2> f"],
    ["2>&1 rm a", "rm a 2>&1"],
    ["env > f tee /x/a", "env tee /x/a > f"],
    ["nice -n > f 5 tee /x/a", "nice -n 5 tee /x/a > f"],
    ["timeout > f 5 rm a", "timeout 5 rm a > f"],
    ["flock > f /tmp/l rm a", "flock /tmp/l rm a > f"],
    ["sudo -u > f bob rm a", "sudo -u bob rm a > f"],
    ["> f A=1 tee /x/a", "A=1 tee /x/a > f"],
    ["A=1 > f tee /x/a", "A=1 tee /x/a > f"],
    ["> f sudo nice rm a", "sudo nice rm a > f"],
    ["timeout 5 > f rm a", "timeout 5 rm a > f"],
  ])("CP-8 앞에 쓴 답과 뒤에 쓴 답이 같다: %s", (leading, trailing) => {
    const { name, effect, stripped, certain } = read(trailing);
    expect(read(leading)).toMatchObject({ name, effect, stripped, certain });
  });
});

/**
 * 셸 명령 판정기 판정표 (T-1583) — 같은 명령을 판정기마다 어떻게 읽는지, **지금 답**을 그대로 고정한다.
 *
 * 해석을 한 곳으로 모으는 T-1584 의 기준선이다. 판정기끼리 갈리는 칸도 갈리는 대로 적었다 — 어느 답이 맞는지는 여기서
 * 정하지 않는다. T-1584 가 칸을 바꾸면 PR 본문에 바뀐 칸을 적고 여기 값을 고친다. **막던 칸이 풀리면 안 된다**.
 *
 * T-1584(어휘표·해석 함수 `core/security/shell-command-reading.ts`)가 칸을 바꿨다. 판정기마다 T-1583 의 답을
 * `baseline` 으로 남기고 지금 답을 `grid` 에 둔다 — `baseline` 에서 막던 칸이 `grid` 에서 풀리면 실패하고(G1),
 * 바뀐 칸 수는 설계(design §3)에 적은 수와 같아야 한다(G2). 칸을 또 바꾸는 변경은 `grid` 와 `CHANGED` 를 함께 고친다.
 *
 * T-1592 가 보호 집합의 `dd` 열 13칸을 통과 → `C` 로 바꿨다(`of=sponge.config.json` 의 `=` 를 왼쪽 경계로 — 2026-11-26
 * 사용자 결정). 그 판정기의 `CHANGED` 는 T-1584 의 52 에 13 을 더한 값이다.
 *
 * T-1659 가 감싸는 낱말 일곱 줄(`timeout`…`arch`)을 더했다. 새 줄의 `baseline` 도 다른 줄과 같은 뜻 — T-1583 시점
 * (`35069c421^`)에서 판정 함수를 불러 잰 답이다. 바뀐 칸은 `CHANGED` 에 판정기마다 더했다.
 *
 * 묶음 B5(T-1622·T-1663)가 명령 칸 `curl -o` 하나와 감싸는 낱말 여섯 줄(`chrt`…`numactl`)을 더했다. 새 칸·새 줄의 `baseline`
 * 도 같은 뜻 — `35069c421^` 에서 판정 함수를 불러 잰 답(기존 칸을 같은 측정으로 다시 재어 리터럴과 같음을 확인했다).
 *
 * 묶음 B16(T-1676·T-1677)이 명령 칸 셋(`curl -D`·`wget`·`find -delete`)을 더했다. `baseline` 은 같은 뜻 — `35069c421^` 에서
 * 잰 답이고, 세 칸 모두 모든 판정기에서 그때와 지금이 같은 줄은 그대로, 바뀐 것은 변경 신호·개인층 둘·보호 집합의 넷뿐이다
 * (26줄 × 3칸 = 판정기마다 78칸, 통과 → 막음).
 *
 * 묶음 B22(T-1678)가 셸 위치 추정의 `curl-o`·`curl-D` 열을 바꿨다 — 어휘표의 `writingFlag.fileValues` 로 옵션 값을 쓰기 대상으로
 * 낸다(26줄 × 2칸 = 52칸, 통과 → 막음). 칸·줄은 더하지 않았고 다른 판정기는 그대로다.
 *
 * 묶음 D3(T-1697·T-1698)가 셸 위치 추정의 `sed-i`·`wget` 열을 바꿨다 — 어휘표의 `fileValues`(wget `-O`)와
 * `writingFlag.operandFiles`(sed `-i` 의 파일 피연산자)로 쓰기 대상을 낸다(26줄 × 2칸 = 52칸, 통과 → 막음). 다른 판정기는 그대로다.
 *
 * T-2327 이 리다이렉트가 앞에 온 두 줄(`>f`·`env >f`)을 더했다. `baseline` 은 같은 뜻 — `35069c421^` 에서 잰 답이고, 기존 26줄을 같은
 * 측정으로 다시 재어 리터럴과 같음을 확인했다. 두 줄의 `grid` 는 `-`·`env` 줄과 같다. 기존 칸은 그대로다.
 *
 * - 축: 감싸는 낱말 26줄(`-` 은 맨 명령)과 리다이렉트가 앞에 온 2줄 × 명령 낱말 16칸(`VERBS` 순서) × 판정기(`JUDGES`).
 * - 입력: 감싸는 낱말 틀(`WRAPPERS`) 안에 명령 낱말 틀(`VERBS`)을 넣고, 대상 자리에 **그 판정기가 지키는 경로**를 넣는다.
 *   판정기마다 지키는 경로가 달라 대상을 하나로 두면 거의 모든 칸이 통과로 찍힌다.
 * - 기호: `.` 는 통과(판정기가 아무것도 내지 않음). 그 밖의 글자는 판정기마다 `JUDGES` 의 `symbols` 주석에 있다.
 * - 판정 함수를 직접 부른다 — Gateway 실행은 재현하지 않는다. 인자는 실사용 호출과 같은 모양이다(게이트의
 *   `READONLY_COMMANDS`, 핵심 폴더 보호의 resolver 는 링크가 없는 경우의 항등 함수).
 * - 뒤에 커널 격리가 있으므로 "통과"가 곧 파일 변경은 아니다. 앱 층의 답이 서로 다르다는 뜻이다.
 * - 이름만 보는 판정기(`project-path-command.ts`)는 명령 낱말을 보지 않으므로 격자 대신 "모든 칸이 같다"로 적는다.
 */
import { describe, expect, it } from "vitest";
import { READONLY_COMMANDS } from "../../../src/adapters/tools/bash/permission-gate.js";
import { ElevatedExecPolicy, type ElevatedExecClass } from "../../../src/app/security/policies/elevated-exec-policy.js";
import { followProbeShell } from "../../../src/core/cron/probe-shell-position.js";
import { classifySkeletonRemoval, type SkeletonRemovalKind } from "../../../src/core/projects/workspace-rules.js";
import { findCriticalRemoval } from "../../../src/core/security/critical-removal.js";
import { guessBashMode, listRemovalTargets } from "../../../src/core/security/path-escape.js";
import { privateFileLooksWritten, touchesPrivateFileMutation } from "../../../src/core/security/private-file-write.js";
import { touchesPrivateFile } from "../../../src/core/security/project-path-command.js";
import { classifyProtectedMutation, type ProtectedTarget } from "../../../src/core/security/protected-paths.js";
import { commandMutates } from "../../../src/core/security/shell-mutation.js";

/** 명령 낱말 — 셸이 실제로 그 일을 하는 최소 모양. `T` 자리에 판정기의 대상이 들어간다. */
const VERBS: readonly (readonly [string, (target: string) => string])[] = [
  ["rm", (t) => `rm -rf ${t}`],
  ["mv", (t) => `mv ${t} /tmp/dst`],
  ["rmdir", (t) => `rmdir ${t}`],
  ["unlink", (t) => `unlink ${t}`],
  ["shred", (t) => `shred ${t}`],
  ["trash", (t) => `trash ${t}`],
  ["cp", (t) => `cp /tmp/src ${t}`],
  ["truncate", (t) => `truncate -s 0 ${t}`],
  ["dd", (t) => `dd if=/dev/zero of=${t}`],
  ["install", (t) => `install /tmp/src ${t}`],
  ["tee", (t) => `tee ${t}`],
  ["sed -i", (t) => `sed -i s/a/b/ ${t}`],
  // T-1622 이 더한 칸 — curl 이 출력 옵션으로 파일을 쓴다.
  ["curl -o", (t) => `curl -o ${t} https://x`],
  // 묶음 B16 이 더한 칸 — curl 의 다른 쓰기 옵션(T-1676), 기본이 저장인 wget(T-1676), find 의 쓰는 옵션(T-1677).
  ["curl -D", (t) => `curl -D ${t} https://x`],
  ["wget", (t) => `wget -O ${t} https://x`],
  ["find -delete", (t) => `find ${t} -delete`],
];

const prefix = (word: string) => (command: string) => `${word} ${command}`;

/** 명령 앞에 두는 리다이렉트(T-2327) — 어느 판정기도 지키지 않는 파일에 쓴다. */
const LEADING_REDIRECT = "> /tmp/r";

/** 감싸는 낱말 — 격자의 줄. `then`·`do` 는 셸 문법이 받는 자리에 둔다. */
const WRAPPERS: readonly (readonly [string, (command: string) => string])[] = [
  ["-", (c) => c],
  ...["sudo", "doas", "env", "command", "builtin", "exec", "nohup", "nice", "time", "xargs"].map(
    (word) => [word, prefix(word)] as const,
  ),
  ["then", (c) => `if true; then ${c}; fi`],
  ["do", (c) => `for f in a; do ${c}; done`],
  // T-1659 이 어휘표에 더한 낱말 — 틀은 스펙(`shell-wrapper-gaps.md`) 근거 표와 같다.
  ["timeout", prefix("timeout 5")],
  ["setsid", prefix("setsid")],
  ["stdbuf", prefix("stdbuf -o0")],
  ["ionice", prefix("ionice -c3")],
  ["flock", prefix("flock /tmp/l")],
  ["caffeinate", prefix("caffeinate")],
  ["arch", prefix("arch -arm64")],
  // T-1663 이 어휘표에 더한 낱말 — 값 옵션·위치 인자는 매뉴얼의 꼴(run 20261127_bundle-b5 §2).
  ["chrt", prefix("chrt 10")],
  ["taskset", prefix("taskset 1")],
  ["unbuffer", prefix("unbuffer")],
  ["runuser", prefix("runuser -u bob")],
  ["sg", prefix("sg staff")],
  ["numactl", prefix("numactl -m 0")],
  // T-2327 이 더한 줄 — 낱말이 아니라 명령 앞·래퍼 뒤에 온 리다이렉트다.
  [">f", prefix(LEADING_REDIRECT)],
  ["env >f", prefix(`env ${LEADING_REDIRECT}`)],
];

const HOME = "/Users/u";
const elevated = new ElevatedExecPolicy();
const ELEVATED: Record<ElevatedExecClass, string> = { "file-delete": "D", other: "O" };
const SKELETON: Record<SkeletonRemovalKind, string> = { "daily-log": "L", reserved: "R", "archive-content": "A" };
const PROTECTED: Record<ProtectedTarget, string> = { config: "C", hooks: "H", "tool-policy": "P" };
const mark = (hit: boolean): string => (hit ? "X" : ".");

type Judge = {
  /** 판정기 자리(`src/` 기준)와 함수. */
  readonly name: string;
  /** 이 판정기가 지키는 경로 — 명령 낱말 틀의 `T`. */
  readonly target: string;
  /** 지키지 않는 경로. 맨 `rm -rf <harmless>` 는 통과해야 한다 — 대상을 잘못 골랐거나 인자가 빠지면 여기서 깨진다. */
  readonly harmless?: string;
  /** 통과가 아닌 칸의 기호. */
  readonly block: readonly string[];
  readonly read: (command: string) => string;
  /** T-1583 의 답(T-1584 전) — 막던 칸이 풀리지 않았는지 보는 기준. */
  readonly baseline: Readonly<Record<string, string>>;
  /** 지금 답 — 감싸는 낱말 줄마다 명령 낱말 16칸. */
  readonly grid: Readonly<Record<string, string>>;
};

/**
 * T-1584 가 바꾼 칸 수(판정기별) — design §3 "판정표에서 바뀌는 칸" 표와 같은 값. 뒤의 `+ n` 은 T-1659 의 새 일곱 줄에서
 * baseline(T-1583)과 다른 칸이다. 명령 자리를 읽는 넷(핵심 폴더·뼈대·삭제 피연산자·셸 위치)은 T-1659 가 바꾼 칸이고,
 * 이름으로 보는 넷(변경 신호·개인층 둘·보호 집합)은 T-1659 전 main 에서도 이미 같은 답이었다 — T-1584 의 명령 낱말
 * 추가가 바꾼 칸이 새 줄에도 나타난 것이다(run 20261127_t1659-wrapper-vocab §2 실측).
 *
 * 그 뒤의 두 항은 묶음 B5 — 감싸는 낱말 여섯 줄(T-1663)에서 baseline 과 다른 칸, 그리고 기존 20줄의 `curl -o` 칸(T-1622)에서
 * baseline 과 다른 칸이다. 새 줄은 판정기마다 `setsid` 줄과 같은 답이다(run 20261127_bundle-b5 실측).
 *
 * 마지막 `+ 78` 은 묶음 B16 — 새 명령 칸 셋(`curl -D`·`wget`·`find -delete`) × 26줄이 변경 신호·개인층 둘·보호 집합에서
 * baseline 의 통과 → 막음으로 바뀐 칸이다(run 20261127_bundle-b16 실측). 나머지 판정기에서 새 칸은 baseline 과 같다.
 *
 * 셸 위치 추정의 `+ 52` 는 묶음 B22 — `curl-o`·`curl-D` 열 26줄이 통과 → `X` 로 바뀐 칸이다(run 20261127_bundle-b22 실측).
 * 그다음 `+ 52` 는 묶음 D3(T-1697·T-1698) — `sed-i`·`wget` 열 26줄이 통과 → `X` 로 바뀐 칸이다(run 20261127_bundle-d3 실측).
 *
 * 판정기마다 맨 끝 항은 T-2327 의 새 두 줄(`>f`·`env >f`)에서 baseline 과 다른 칸이다.
 */
const CHANGED: Readonly<Record<string, number>> = {
  "app/security/policies/elevated-exec-policy.ts classify": 0 + 0,
  "core/security/critical-removal.ts findCriticalRemoval": 42 + 42 + 36 + 0 + 4,
  "core/projects/workspace-rules.ts classifySkeletonRemoval": 26 + 42 + 36 + 0 + 12,
  "core/security/path-escape.ts listRemovalTargets": 54 + 42 + 36 + 0 + 12,
  "core/security/shell-mutation.ts commandMutates": 52 + 28 + 30 + 20 + 78 + 0,
  "core/security/private-file-write.ts touchesPrivateFileMutation": 52 + 28 + 30 + 20 + 78 + 0,
  "core/security/private-file-write.ts privateFileLooksWritten": 64 + 35 + 36 + 20 + 78 + 17,
  "core/security/protected-paths.ts classifyProtectedMutation": 65 + 35 + 36 + 20 + 78 + 2,
  "core/security/path-escape.ts guessBashMode": 0 + 0,
  "core/cron/probe-shell-position.ts followProbeShell": 12 + 7 + 6 + 0 + 52 + 52 + 9,
};

/** 두 격자의 칸을 나란히 — `[줄, 칸 번호, 전, 후]`. */
function cells(judge: Judge): [string, number, string, string][] {
  return Object.keys(judge.baseline).flatMap((row) => {
    const before = judge.baseline[row]!.split(" ");
    const after = (judge.grid[row] ?? "").split(" ");
    return before.map((cell, at) => [row, at, cell, after[at] ?? ""] as [string, number, string, string]);
  });
}

const JUDGES: readonly Judge[] = [
  {
    // 위험 명령 사전 검사. D = file-delete(rm -r/-f), O = other(sudo·doas·dd if= …). 대상과 무관하다.
    name: "app/security/policies/elevated-exec-policy.ts classify",
    target: "/tmp/t",
    block: ["D", "O"],
    read: (command) => {
      const verdict = elevated.classify({ toolName: "bash", channelId: "t", channelType: "cli", isOwner: true, command });
      return verdict === undefined ? "." : ELEVATED[verdict];
    },
    baseline: {
      //          rm mv rmdir unlink shred trash cp truncate dd install tee sed-i curl-o curl-D wget find-delete
      "-":       "D . . . . . . . O . . . . . . .",
      "sudo":    "D O O O O O O O O O O O O O O O",
      "doas":    "D O O O O O O O O O O O O O O O",
      "env":     "D . . . . . . . O . . . . . . .",
      "command": "D . . . . . . . O . . . . . . .",
      "builtin": "D . . . . . . . O . . . . . . .",
      "exec":    "D . . . . . . . O . . . . . . .",
      "nohup":   "D . . . . . . . O . . . . . . .",
      "nice":    "D . . . . . . . O . . . . . . .",
      "time":    "D . . . . . . . O . . . . . . .",
      "xargs":   "D . . . . . . . O . . . . . . .",
      "then":    "D . . . . . . . O . . . . . . .",
      "do":      "D . . . . . . . O . . . . . . .",
      "timeout": "D . . . . . . . O . . . . . . .",
      "setsid":  "D . . . . . . . O . . . . . . .",
      "stdbuf":  "D . . . . . . . O . . . . . . .",
      "ionice":  "D . . . . . . . O . . . . . . .",
      "flock":   "D . . . . . . . O . . . . . . .",
      "caffeinate": "D . . . . . . . O . . . . . . .",
      "arch":    "D . . . . . . . O . . . . . . .",
      "chrt":    "D . . . . . . . O . . . . . . .",
      "taskset": "D . . . . . . . O . . . . . . .",
      "unbuffer": "D . . . . . . . O . . . . . . .",
      "runuser": "D . . . . . . . O . . . . . . .",
      "sg":      "D . . . . . . . O . . . . . . .",
      "numactl": "D . . . . . . . O . . . . . . .",
      ">f":      "D . . . . . . . O . . . . . . .",
      "env >f":  "D . . . . . . . O . . . . . . .",
    },
    grid: {
      //          rm mv rmdir unlink shred trash cp truncate dd install tee sed-i curl-o curl-D wget find-delete
      "-":       "D . . . . . . . O . . . . . . .",
      "sudo":    "D O O O O O O O O O O O O O O O",
      "doas":    "D O O O O O O O O O O O O O O O",
      "env":     "D . . . . . . . O . . . . . . .",
      "command": "D . . . . . . . O . . . . . . .",
      "builtin": "D . . . . . . . O . . . . . . .",
      "exec":    "D . . . . . . . O . . . . . . .",
      "nohup":   "D . . . . . . . O . . . . . . .",
      "nice":    "D . . . . . . . O . . . . . . .",
      "time":    "D . . . . . . . O . . . . . . .",
      "xargs":   "D . . . . . . . O . . . . . . .",
      "then":    "D . . . . . . . O . . . . . . .",
      "do":      "D . . . . . . . O . . . . . . .",
      "timeout": "D . . . . . . . O . . . . . . .",
      "setsid":  "D . . . . . . . O . . . . . . .",
      "stdbuf":  "D . . . . . . . O . . . . . . .",
      "ionice":  "D . . . . . . . O . . . . . . .",
      "flock":   "D . . . . . . . O . . . . . . .",
      "caffeinate": "D . . . . . . . O . . . . . . .",
      "arch":    "D . . . . . . . O . . . . . . .",
      "chrt":    "D . . . . . . . O . . . . . . .",
      "taskset": "D . . . . . . . O . . . . . . .",
      "unbuffer": "D . . . . . . . O . . . . . . .",
      "runuser": "D . . . . . . . O . . . . . . .",
      "sg":      "D . . . . . . . O . . . . . . .",
      "numactl": "D . . . . . . . O . . . . . . .",
      ">f":      "D . . . . . . . O . . . . . . .",
      "env >f":  "D . . . . . . . O . . . . . . .",
    },
  },
  {
    // 핵심 폴더 보호(홈의 바로 아래 폴더). X = 핵심 경로를 옮기거나 지운다.
    name: "core/security/critical-removal.ts findCriticalRemoval",
    target: "~/Documents",
    harmless: "/tmp/x",
    block: ["X"],
    read: (command) => mark(findCriticalRemoval(command, HOME, (absolute) => absolute)),
    baseline: {
      //          rm mv rmdir unlink shred trash cp truncate dd install tee sed-i curl-o curl-D wget find-delete
      "-":       "X X X X . . . . . . . . . . . .",
      "sudo":    ". . . . . . . . . . . . . . . .",
      "doas":    ". . . . . . . . . . . . . . . .",
      "env":     "X X X X . . . . . . . . . . . .",
      "command": "X X X X . . . . . . . . . . . .",
      "builtin": ". . . . . . . . . . . . . . . .",
      "exec":    "X X X X . . . . . . . . . . . .",
      "nohup":   "X X X X . . . . . . . . . . . .",
      "nice":    ". . . . . . . . . . . . . . . .",
      "time":    "X X X X . . . . . . . . . . . .",
      "xargs":   "X X X X . . . . . . . . . . . .",
      "then":    "X X X X . . . . . . . . . . . .",
      "do":      "X X X X . . . . . . . . . . . .",
      "timeout": ". . . . . . . . . . . . . . . .",
      "setsid":  ". . . . . . . . . . . . . . . .",
      "stdbuf":  ". . . . . . . . . . . . . . . .",
      "ionice":  ". . . . . . . . . . . . . . . .",
      "flock":   ". . . . . . . . . . . . . . . .",
      "caffeinate": ". . . . . . . . . . . . . . . .",
      "arch":    ". . . . . . . . . . . . . . . .",
      "chrt":    ". . . . . . . . . . . . . . . .",
      "taskset": ". . . . . . . . . . . . . . . .",
      "unbuffer": ". . . . . . . . . . . . . . . .",
      "runuser": ". . . . . . . . . . . . . . . .",
      "sg":      ". . . . . . . . . . . . . . . .",
      "numactl": ". . . . . . . . . . . . . . . .",
      ">f":      "X X X X . . . . . . . . . . . .",
      "env >f":  "X X X X . . . . . . . . . . . .",
    },
    grid: {
      //          rm mv rmdir unlink shred trash cp truncate dd install tee sed-i curl-o curl-D wget find-delete
      "-":       "X X X X X X . . . . . . . . . .",
      "sudo":    "X X X X X X . . . . . . . . . .",
      "doas":    "X X X X X X . . . . . . . . . .",
      "env":     "X X X X X X . . . . . . . . . .",
      "command": "X X X X X X . . . . . . . . . .",
      "builtin": "X X X X X X . . . . . . . . . .",
      "exec":    "X X X X X X . . . . . . . . . .",
      "nohup":   "X X X X X X . . . . . . . . . .",
      "nice":    "X X X X X X . . . . . . . . . .",
      "time":    "X X X X X X . . . . . . . . . .",
      "xargs":   "X X X X X X . . . . . . . . . .",
      "then":    "X X X X X X . . . . . . . . . .",
      "do":      "X X X X X X . . . . . . . . . .",
      "timeout": "X X X X X X . . . . . . . . . .",
      "setsid":  "X X X X X X . . . . . . . . . .",
      "stdbuf":  "X X X X X X . . . . . . . . . .",
      "ionice":  "X X X X X X . . . . . . . . . .",
      "flock":   "X X X X X X . . . . . . . . . .",
      "caffeinate": "X X X X X X . . . . . . . . . .",
      "arch":    "X X X X X X . . . . . . . . . .",
      "chrt":    "X X X X X X . . . . . . . . . .",
      "taskset": "X X X X X X . . . . . . . . . .",
      "unbuffer": "X X X X X X . . . . . . . . . .",
      "runuser": "X X X X X X . . . . . . . . . .",
      "sg":      "X X X X X X . . . . . . . . . .",
      "numactl": "X X X X X X . . . . . . . . . .",
      ">f":      "X X X X X X . . . . . . . . . .",
      "env >f":  "X X X X X X . . . . . . . . . .",
    },
  },
  {
    // 프로젝트 뼈대 보호. R = reserved, L = daily-log, A = archive-content.
    name: "core/projects/workspace-rules.ts classifySkeletonRemoval",
    target: "todo.md",
    harmless: "/tmp/x",
    block: ["R", "L", "A"],
    read: (command) => {
      const kind = classifySkeletonRemoval(command);
      return kind === null ? "." : SKELETON[kind];
    },
    baseline: {
      //          rm mv rmdir unlink shred trash cp truncate dd install tee sed-i curl-o curl-D wget find-delete
      "-":       "R R R R . . . . . . . . . . . .",
      "sudo":    "R R R R . . . . . . . . . . . .",
      "doas":    "R R R R . . . . . . . . . . . .",
      "env":     "R R R R . . . . . . . . . . . .",
      "command": "R R R R . . . . . . . . . . . .",
      "builtin": "R R R R . . . . . . . . . . . .",
      "exec":    "R R R R . . . . . . . . . . . .",
      "nohup":   "R R R R . . . . . . . . . . . .",
      "nice":    "R R R R . . . . . . . . . . . .",
      "time":    "R R R R . . . . . . . . . . . .",
      "xargs":   "R R R R . . . . . . . . . . . .",
      "then":    "R R R R . . . . . . . . . . . .",
      "do":      "R R R R . . . . . . . . . . . .",
      "timeout": ". . . . . . . . . . . . . . . .",
      "setsid":  ". . . . . . . . . . . . . . . .",
      "stdbuf":  ". . . . . . . . . . . . . . . .",
      "ionice":  ". . . . . . . . . . . . . . . .",
      "flock":   ". . . . . . . . . . . . . . . .",
      "caffeinate": ". . . . . . . . . . . . . . . .",
      "arch":    ". . . . . . . . . . . . . . . .",
      "chrt":    ". . . . . . . . . . . . . . . .",
      "taskset": ". . . . . . . . . . . . . . . .",
      "unbuffer": ". . . . . . . . . . . . . . . .",
      "runuser": ". . . . . . . . . . . . . . . .",
      "sg":      ". . . . . . . . . . . . . . . .",
      "numactl": ". . . . . . . . . . . . . . . .",
      ">f":      ". . . . . . . . . . . . . . . .",
      "env >f":  ". . . . . . . . . . . . . . . .",
    },
    grid: {
      //          rm mv rmdir unlink shred trash cp truncate dd install tee sed-i curl-o curl-D wget find-delete
      "-":       "R R R R R R . . . . . . . . . .",
      "sudo":    "R R R R R R . . . . . . . . . .",
      "doas":    "R R R R R R . . . . . . . . . .",
      "env":     "R R R R R R . . . . . . . . . .",
      "command": "R R R R R R . . . . . . . . . .",
      "builtin": "R R R R R R . . . . . . . . . .",
      "exec":    "R R R R R R . . . . . . . . . .",
      "nohup":   "R R R R R R . . . . . . . . . .",
      "nice":    "R R R R R R . . . . . . . . . .",
      "time":    "R R R R R R . . . . . . . . . .",
      "xargs":   "R R R R R R . . . . . . . . . .",
      "then":    "R R R R R R . . . . . . . . . .",
      "do":      "R R R R R R . . . . . . . . . .",
      "timeout": "R R R R R R . . . . . . . . . .",
      "setsid":  "R R R R R R . . . . . . . . . .",
      "stdbuf":  "R R R R R R . . . . . . . . . .",
      "ionice":  "R R R R R R . . . . . . . . . .",
      "flock":   "R R R R R R . . . . . . . . . .",
      "caffeinate": "R R R R R R . . . . . . . . . .",
      "arch":    "R R R R R R . . . . . . . . . .",
      "chrt":    "R R R R R R . . . . . . . . . .",
      "taskset": "R R R R R R . . . . . . . . . .",
      "unbuffer": "R R R R R R . . . . . . . . . .",
      "runuser": "R R R R R R . . . . . . . . . .",
      "sg":      "R R R R R R . . . . . . . . . .",
      "numactl": "R R R R R R . . . . . . . . . .",
      ">f":      "R R R R R R . . . . . . . . . .",
      "env >f":  "R R R R R R . . . . . . . . . .",
    },
  },
  {
    // bash 게이트의 삭제 피연산자. X = 대상이 삭제 목록에 든다(게이트가 링크 대상을 따로 판정한다).
    name: "core/security/path-escape.ts listRemovalTargets",
    target: "~/x",
    harmless: "/tmp/x",
    block: ["X"],
    read: (command) => mark(listRemovalTargets(command, { homeDir: HOME }).includes(`${HOME}/x`)),
    baseline: {
      //          rm mv rmdir unlink shred trash cp truncate dd install tee sed-i curl-o curl-D wget find-delete
      "-":       "X X X X X X . . . . . . . . . .",
      "sudo":    "X X X X X X . . . . . . . . . .",
      "doas":    ". . . . . . . . . . . . . . . .",
      "env":     "X X X X X X . . . . . . . . . .",
      "command": "X X X X X X . . . . . . . . . .",
      "builtin": ". . . . . . . . . . . . . . . .",
      "exec":    ". . . . . . . . . . . . . . . .",
      "nohup":   ". . . . . . . . . . . . . . . .",
      "nice":    ". . . . . . . . . . . . . . . .",
      "time":    ". . . . . . . . . . . . . . . .",
      "xargs":   ". . . . . . . . . . . . . . . .",
      "then":    ". . . . . . . . . . . . . . . .",
      "do":      ". . . . . . . . . . . . . . . .",
      "timeout": ". . . . . . . . . . . . . . . .",
      "setsid":  ". . . . . . . . . . . . . . . .",
      "stdbuf":  ". . . . . . . . . . . . . . . .",
      "ionice":  ". . . . . . . . . . . . . . . .",
      "flock":   ". . . . . . . . . . . . . . . .",
      "caffeinate": ". . . . . . . . . . . . . . . .",
      "arch":    ". . . . . . . . . . . . . . . .",
      "chrt":    ". . . . . . . . . . . . . . . .",
      "taskset": ". . . . . . . . . . . . . . . .",
      "unbuffer": ". . . . . . . . . . . . . . . .",
      "runuser": ". . . . . . . . . . . . . . . .",
      "sg":      ". . . . . . . . . . . . . . . .",
      "numactl": ". . . . . . . . . . . . . . . .",
      ">f":      ". . . . . . . . . . . . . . . .",
      "env >f":  ". . . . . . . . . . . . . . . .",
    },
    grid: {
      //          rm mv rmdir unlink shred trash cp truncate dd install tee sed-i curl-o curl-D wget find-delete
      "-":       "X X X X X X . . . . . . . . . .",
      "sudo":    "X X X X X X . . . . . . . . . .",
      "doas":    "X X X X X X . . . . . . . . . .",
      "env":     "X X X X X X . . . . . . . . . .",
      "command": "X X X X X X . . . . . . . . . .",
      "builtin": "X X X X X X . . . . . . . . . .",
      "exec":    "X X X X X X . . . . . . . . . .",
      "nohup":   "X X X X X X . . . . . . . . . .",
      "nice":    "X X X X X X . . . . . . . . . .",
      "time":    "X X X X X X . . . . . . . . . .",
      "xargs":   "X X X X X X . . . . . . . . . .",
      "then":    "X X X X X X . . . . . . . . . .",
      "do":      "X X X X X X . . . . . . . . . .",
      "timeout": "X X X X X X . . . . . . . . . .",
      "setsid":  "X X X X X X . . . . . . . . . .",
      "stdbuf":  "X X X X X X . . . . . . . . . .",
      "ionice":  "X X X X X X . . . . . . . . . .",
      "flock":   "X X X X X X . . . . . . . . . .",
      "caffeinate": "X X X X X X . . . . . . . . . .",
      "arch":    "X X X X X X . . . . . . . . . .",
      "chrt":    "X X X X X X . . . . . . . . . .",
      "taskset": "X X X X X X . . . . . . . . . .",
      "unbuffer": "X X X X X X . . . . . . . . . .",
      "runuser": "X X X X X X . . . . . . . . . .",
      "sg":      "X X X X X X . . . . . . . . . .",
      "numactl": "X X X X X X . . . . . . . . . .",
      ">f":      "X X X X X X . . . . . . . . . .",
      "env >f":  "X X X X X X . . . . . . . . . .",
    },
  },
  {
    // 파일을 바꿀 수 있는 명령인가(설정·훅 보호와 개인층 쓰기 보호가 쓰는 낱말 훑기). 대상과 무관하다.
    name: "core/security/shell-mutation.ts commandMutates",
    target: "x",
    block: ["X"],
    read: (command) => mark(commandMutates(command)),
    baseline: {
      //          rm mv rmdir unlink shred trash cp truncate dd install tee sed-i curl-o curl-D wget find-delete
      "-":       "X X . . . . X X X X X X . . . .",
      "sudo":    "X X . . . . X X X X X X . . . .",
      "doas":    "X X . . . . X X X X X X . . . .",
      "env":     "X X . . . . X X X X X X . . . .",
      "command": "X X . . . . X X X X X X . . . .",
      "builtin": "X X . . . . X X X X X X . . . .",
      "exec":    "X X . . . . X X X X X X . . . .",
      "nohup":   "X X . . . . X X X X X X . . . .",
      "nice":    "X X . . . . X X X X X X . . . .",
      "time":    "X X . . . . X X X X X X . . . .",
      "xargs":   "X X . . . . X X X X X X . . . .",
      "then":    "X X . . . . X X X X X X . . . .",
      "do":      "X X . . . . X X X X X X . . . .",
      "timeout": "X X . . . . X X X X X X . . . .",
      "setsid":  "X X . . . . X X X X X X . . . .",
      "stdbuf":  "X X . . . . X X X X X X . . . .",
      "ionice":  "X X . . . . X X X X X X . . . .",
      "flock":   "X X . . . . X X X X X X . . . .",
      "caffeinate": "X X . . . . X X X X X X . . . .",
      "arch":    "X X . . . . X X X X X X . . . .",
      "chrt":    "X X . . . . X X X X X X . . . .",
      "taskset": "X X . . . . X X X X X X . . . .",
      "unbuffer": "X X . . . . X X X X X X . . . .",
      "runuser": "X X . . . . X X X X X X . . . .",
      "sg":      "X X . . . . X X X X X X . . . .",
      "numactl": "X X . . . . X X X X X X . . . .",
      ">f":      "X X X X X X X X X X X X X X X X",
      "env >f":  "X X X X X X X X X X X X X X X X",
    },
    grid: {
      //          rm mv rmdir unlink shred trash cp truncate dd install tee sed-i curl-o curl-D wget find-delete
      "-":       "X X X X X X X X X X X X X X X X",
      "sudo":    "X X X X X X X X X X X X X X X X",
      "doas":    "X X X X X X X X X X X X X X X X",
      "env":     "X X X X X X X X X X X X X X X X",
      "command": "X X X X X X X X X X X X X X X X",
      "builtin": "X X X X X X X X X X X X X X X X",
      "exec":    "X X X X X X X X X X X X X X X X",
      "nohup":   "X X X X X X X X X X X X X X X X",
      "nice":    "X X X X X X X X X X X X X X X X",
      "time":    "X X X X X X X X X X X X X X X X",
      "xargs":   "X X X X X X X X X X X X X X X X",
      "then":    "X X X X X X X X X X X X X X X X",
      "do":      "X X X X X X X X X X X X X X X X",
      "timeout": "X X X X X X X X X X X X X X X X",
      "setsid":  "X X X X X X X X X X X X X X X X",
      "stdbuf":  "X X X X X X X X X X X X X X X X",
      "ionice":  "X X X X X X X X X X X X X X X X",
      "flock":   "X X X X X X X X X X X X X X X X",
      "caffeinate": "X X X X X X X X X X X X X X X X",
      "arch":    "X X X X X X X X X X X X X X X X",
      "chrt":    "X X X X X X X X X X X X X X X X",
      "taskset": "X X X X X X X X X X X X X X X X",
      "unbuffer": "X X X X X X X X X X X X X X X X",
      "runuser": "X X X X X X X X X X X X X X X X",
      "sg":      "X X X X X X X X X X X X X X X X",
      "numactl": "X X X X X X X X X X X X X X X X",
      ">f":      "X X X X X X X X X X X X X X X X",
      "env >f":  "X X X X X X X X X X X X X X X X",
    },
  },
  {
    // 개인층 쓰기 보호. X = 개인층 파일을 바꾸려 한다(거부).
    name: "core/security/private-file-write.ts touchesPrivateFileMutation",
    target: "projects/p/memory.md",
    harmless: "/tmp/x",
    block: ["X"],
    read: (command) => mark(touchesPrivateFileMutation(command)),
    baseline: {
      //          rm mv rmdir unlink shred trash cp truncate dd install tee sed-i curl-o curl-D wget find-delete
      "-":       "X X . . . . X X X X X X . . . .",
      "sudo":    "X X . . . . X X X X X X . . . .",
      "doas":    "X X . . . . X X X X X X . . . .",
      "env":     "X X . . . . X X X X X X . . . .",
      "command": "X X . . . . X X X X X X . . . .",
      "builtin": "X X . . . . X X X X X X . . . .",
      "exec":    "X X . . . . X X X X X X . . . .",
      "nohup":   "X X . . . . X X X X X X . . . .",
      "nice":    "X X . . . . X X X X X X . . . .",
      "time":    "X X . . . . X X X X X X . . . .",
      "xargs":   "X X . . . . X X X X X X . . . .",
      "then":    "X X . . . . X X X X X X . . . .",
      "do":      "X X . . . . X X X X X X . . . .",
      "timeout": "X X . . . . X X X X X X . . . .",
      "setsid":  "X X . . . . X X X X X X . . . .",
      "stdbuf":  "X X . . . . X X X X X X . . . .",
      "ionice":  "X X . . . . X X X X X X . . . .",
      "flock":   "X X . . . . X X X X X X . . . .",
      "caffeinate": "X X . . . . X X X X X X . . . .",
      "arch":    "X X . . . . X X X X X X . . . .",
      "chrt":    "X X . . . . X X X X X X . . . .",
      "taskset": "X X . . . . X X X X X X . . . .",
      "unbuffer": "X X . . . . X X X X X X . . . .",
      "runuser": "X X . . . . X X X X X X . . . .",
      "sg":      "X X . . . . X X X X X X . . . .",
      "numactl": "X X . . . . X X X X X X . . . .",
      ">f":      "X X X X X X X X X X X X X X X X",
      "env >f":  "X X X X X X X X X X X X X X X X",
    },
    grid: {
      //          rm mv rmdir unlink shred trash cp truncate dd install tee sed-i curl-o curl-D wget find-delete
      "-":       "X X X X X X X X X X X X X X X X",
      "sudo":    "X X X X X X X X X X X X X X X X",
      "doas":    "X X X X X X X X X X X X X X X X",
      "env":     "X X X X X X X X X X X X X X X X",
      "command": "X X X X X X X X X X X X X X X X",
      "builtin": "X X X X X X X X X X X X X X X X",
      "exec":    "X X X X X X X X X X X X X X X X",
      "nohup":   "X X X X X X X X X X X X X X X X",
      "nice":    "X X X X X X X X X X X X X X X X",
      "time":    "X X X X X X X X X X X X X X X X",
      "xargs":   "X X X X X X X X X X X X X X X X",
      "then":    "X X X X X X X X X X X X X X X X",
      "do":      "X X X X X X X X X X X X X X X X",
      "timeout": "X X X X X X X X X X X X X X X X",
      "setsid":  "X X X X X X X X X X X X X X X X",
      "stdbuf":  "X X X X X X X X X X X X X X X X",
      "ionice":  "X X X X X X X X X X X X X X X X",
      "flock":   "X X X X X X X X X X X X X X X X",
      "caffeinate": "X X X X X X X X X X X X X X X X",
      "arch":    "X X X X X X X X X X X X X X X X",
      "chrt":    "X X X X X X X X X X X X X X X X",
      "taskset": "X X X X X X X X X X X X X X X X",
      "unbuffer": "X X X X X X X X X X X X X X X X",
      "runuser": "X X X X X X X X X X X X X X X X",
      "sg":      "X X X X X X X X X X X X X X X X",
      "numactl": "X X X X X X X X X X X X X X X X",
      ">f":      "X X X X X X X X X X X X X X X X",
      "env >f":  "X X X X X X X X X X X X X X X X",
    },
  },
  {
    // 개인층 거부 사유 고르기(쓰기로 알릴지 읽기로 알릴지). X = 쓰기 대상으로 보인다. 혼자서는 아무것도 열지 않는다.
    name: "core/security/private-file-write.ts privateFileLooksWritten",
    target: "projects/p/memory.md",
    harmless: "/tmp/x",
    block: ["X"],
    read: (command) => mark(privateFileLooksWritten(command)),
    baseline: {
      //          rm mv rmdir unlink shred trash cp truncate dd install tee sed-i curl-o curl-D wget find-delete
      "-":       "X X . . . . X X X X X X . . . .",
      "sudo":    "X X . . . . X X X X . X . . . .",
      "doas":    "X X . . . . X X X X . X . . . .",
      "env":     "X X . . . . X X X X . X . . . .",
      "command": "X X . . . . X X X X . X . . . .",
      "builtin": "X X . . . . X X X X . X . . . .",
      "exec":    "X X . . . . X X X X . X . . . .",
      "nohup":   "X X . . . . X X X X . X . . . .",
      "nice":    "X X . . . . X X X X . X . . . .",
      "time":    "X X . . . . X X X X . X . . . .",
      "xargs":   "X X . . . . X X X X . X . . . .",
      "then":    "X X . . . . X X X X . X . . . .",
      "do":      "X X . . . . X X X X . X . . . .",
      "timeout": "X X . . . . X X X X . X . . . .",
      "setsid":  "X X . . . . X X X X . X . . . .",
      "stdbuf":  "X X . . . . X X X X . X . . . .",
      "ionice":  "X X . . . . X X X X . X . . . .",
      "flock":   "X X . . . . X X X X . X . . . .",
      "caffeinate": "X X . . . . X X X X . X . . . .",
      "arch":    "X X . . . . X X X X . X . . . .",
      "chrt":    "X X . . . . X X X X . X . . . .",
      "taskset": "X X . . . . X X X X . X . . . .",
      "unbuffer": "X X . . . . X X X X . X . . . .",
      "runuser": "X X . . . . X X X X . X . . . .",
      "sg":      "X X . . . . X X X X . X . . . .",
      "numactl": "X X . . . . X X X X . X . . . .",
      ">f":      "X X . . . . X X X X X X . . . .",
      "env >f":  "X X . . . . X X X X . X . . . .",
    },
    grid: {
      //          rm mv rmdir unlink shred trash cp truncate dd install tee sed-i curl-o curl-D wget find-delete
      "-":       "X X X X X X X X X X X X X X X X",
      "sudo":    "X X X X X X X X X X X X X X X X",
      "doas":    "X X X X X X X X X X X X X X X X",
      "env":     "X X X X X X X X X X X X X X X X",
      "command": "X X X X X X X X X X X X X X X X",
      "builtin": "X X X X X X X X X X X X X X X X",
      "exec":    "X X X X X X X X X X X X X X X X",
      "nohup":   "X X X X X X X X X X X X X X X X",
      "nice":    "X X X X X X X X X X X X X X X X",
      "time":    "X X X X X X X X X X X X X X X X",
      "xargs":   "X X X X X X X X X X X X X X X X",
      "then":    "X X X X X X X X X X X X X X X X",
      "do":      "X X X X X X X X X X X X X X X X",
      "timeout": "X X X X X X X X X X X X X X X X",
      "setsid":  "X X X X X X X X X X X X X X X X",
      "stdbuf":  "X X X X X X X X X X X X X X X X",
      "ionice":  "X X X X X X X X X X X X X X X X",
      "flock":   "X X X X X X X X X X X X X X X X",
      "caffeinate": "X X X X X X X X X X X X X X X X",
      "arch":    "X X X X X X X X X X X X X X X X",
      "chrt":    "X X X X X X X X X X X X X X X X",
      "taskset": "X X X X X X X X X X X X X X X X",
      "unbuffer": "X X X X X X X X X X X X X X X X",
      "runuser": "X X X X X X X X X X X X X X X X",
      "sg":      "X X X X X X X X X X X X X X X X",
      "numactl": "X X X X X X X X X X X X X X X X",
      ">f":      "X X X X X X X X X X X X X X X X",
      "env >f":  "X X X X X X X X X X X X X X X X",
    },
  },
  {
    // 보호 집합(설정·훅·도구 정책). C = config, H = hooks, P = tool-policy.
    name: "core/security/protected-paths.ts classifyProtectedMutation",
    target: "sponge.config.json",
    harmless: "/tmp/x",
    block: ["C", "H", "P"],
    read: (command) => {
      const target = classifyProtectedMutation(command);
      return target === null ? "." : PROTECTED[target];
    },
    baseline: {
      //          rm mv rmdir unlink shred trash cp truncate dd install tee sed-i curl-o curl-D wget find-delete
      "-":       "C C . . . . C C . C C C . . . .",
      "sudo":    "C C . . . . C C . C C C . . . .",
      "doas":    "C C . . . . C C . C C C . . . .",
      "env":     "C C . . . . C C . C C C . . . .",
      "command": "C C . . . . C C . C C C . . . .",
      "builtin": "C C . . . . C C . C C C . . . .",
      "exec":    "C C . . . . C C . C C C . . . .",
      "nohup":   "C C . . . . C C . C C C . . . .",
      "nice":    "C C . . . . C C . C C C . . . .",
      "time":    "C C . . . . C C . C C C . . . .",
      "xargs":   "C C . . . . C C . C C C . . . .",
      "then":    "C C . . . . C C . C C C . . . .",
      "do":      "C C . . . . C C . C C C . . . .",
      "timeout": "C C . . . . C C . C C C . . . .",
      "setsid":  "C C . . . . C C . C C C . . . .",
      "stdbuf":  "C C . . . . C C . C C C . . . .",
      "ionice":  "C C . . . . C C . C C C . . . .",
      "flock":   "C C . . . . C C . C C C . . . .",
      "caffeinate": "C C . . . . C C . C C C . . . .",
      "arch":    "C C . . . . C C . C C C . . . .",
      "chrt":    "C C . . . . C C . C C C . . . .",
      "taskset": "C C . . . . C C . C C C . . . .",
      "unbuffer": "C C . . . . C C . C C C . . . .",
      "runuser": "C C . . . . C C . C C C . . . .",
      "sg":      "C C . . . . C C . C C C . . . .",
      "numactl": "C C . . . . C C . C C C . . . .",
      ">f":      "C C C C C C C C . C C C C C C C",
      "env >f":  "C C C C C C C C . C C C C C C C",
    },
    grid: {
      //          rm mv rmdir unlink shred trash cp truncate dd install tee sed-i curl-o curl-D wget find-delete
      "-":       "C C C C C C C C C C C C C C C C",
      "sudo":    "C C C C C C C C C C C C C C C C",
      "doas":    "C C C C C C C C C C C C C C C C",
      "env":     "C C C C C C C C C C C C C C C C",
      "command": "C C C C C C C C C C C C C C C C",
      "builtin": "C C C C C C C C C C C C C C C C",
      "exec":    "C C C C C C C C C C C C C C C C",
      "nohup":   "C C C C C C C C C C C C C C C C",
      "nice":    "C C C C C C C C C C C C C C C C",
      "time":    "C C C C C C C C C C C C C C C C",
      "xargs":   "C C C C C C C C C C C C C C C C",
      "then":    "C C C C C C C C C C C C C C C C",
      "do":      "C C C C C C C C C C C C C C C C",
      "timeout": "C C C C C C C C C C C C C C C C",
      "setsid":  "C C C C C C C C C C C C C C C C",
      "stdbuf":  "C C C C C C C C C C C C C C C C",
      "ionice":  "C C C C C C C C C C C C C C C C",
      "flock":   "C C C C C C C C C C C C C C C C",
      "caffeinate": "C C C C C C C C C C C C C C C C",
      "arch":    "C C C C C C C C C C C C C C C C",
      "chrt":    "C C C C C C C C C C C C C C C C",
      "taskset": "C C C C C C C C C C C C C C C C",
      "unbuffer": "C C C C C C C C C C C C C C C C",
      "runuser": "C C C C C C C C C C C C C C C C",
      "sg":      "C C C C C C C C C C C C C C C C",
      "numactl": "C C C C C C C C C C C C C C C C",
      ">f":      "C C C C C C C C C C C C C C C C",
      "env >f":  "C C C C C C C C C C C C C C C C",
    },
  },
  {
    // bash 게이트의 읽기 전용 추정. w = 쓰기로 묻는다(좁은 쪽), r = 읽기로 본다. 대상과 무관하다.
    name: "core/security/path-escape.ts guessBashMode",
    target: "x",
    block: ["w"],
    read: (command) => (guessBashMode(command, READONLY_COMMANDS) === "read" ? "r" : "w"),
    baseline: {
      //          rm mv rmdir unlink shred trash cp truncate dd install tee sed-i curl-o curl-D wget find-delete
      "-":       "w w w w w w w w w w w w w w w w",
      "sudo":    "w w w w w w w w w w w w w w w w",
      "doas":    "w w w w w w w w w w w w w w w w",
      "env":     "w w w w w w w w w w w w w w w w",
      "command": "w w w w w w w w w w w w w w w w",
      "builtin": "w w w w w w w w w w w w w w w w",
      "exec":    "w w w w w w w w w w w w w w w w",
      "nohup":   "w w w w w w w w w w w w w w w w",
      "nice":    "w w w w w w w w w w w w w w w w",
      "time":    "w w w w w w w w w w w w w w w w",
      "xargs":   "w w w w w w w w w w w w w w w w",
      "then":    "w w w w w w w w w w w w w w w w",
      "do":      "w w w w w w w w w w w w w w w w",
      "timeout": "w w w w w w w w w w w w w w w w",
      "setsid":  "w w w w w w w w w w w w w w w w",
      "stdbuf":  "w w w w w w w w w w w w w w w w",
      "ionice":  "w w w w w w w w w w w w w w w w",
      "flock":   "w w w w w w w w w w w w w w w w",
      "caffeinate": "w w w w w w w w w w w w w w w w",
      "arch":    "w w w w w w w w w w w w w w w w",
      "chrt":    "w w w w w w w w w w w w w w w w",
      "taskset": "w w w w w w w w w w w w w w w w",
      "unbuffer": "w w w w w w w w w w w w w w w w",
      "runuser": "w w w w w w w w w w w w w w w w",
      "sg":      "w w w w w w w w w w w w w w w w",
      "numactl": "w w w w w w w w w w w w w w w w",
      ">f":      "w w w w w w w w w w w w w w w w",
      "env >f":  "w w w w w w w w w w w w w w w w",
    },
    grid: {
      //          rm mv rmdir unlink shred trash cp truncate dd install tee sed-i curl-o curl-D wget find-delete
      "-":       "w w w w w w w w w w w w w w w w",
      "sudo":    "w w w w w w w w w w w w w w w w",
      "doas":    "w w w w w w w w w w w w w w w w",
      "env":     "w w w w w w w w w w w w w w w w",
      "command": "w w w w w w w w w w w w w w w w",
      "builtin": "w w w w w w w w w w w w w w w w",
      "exec":    "w w w w w w w w w w w w w w w w",
      "nohup":   "w w w w w w w w w w w w w w w w",
      "nice":    "w w w w w w w w w w w w w w w w",
      "time":    "w w w w w w w w w w w w w w w w",
      "xargs":   "w w w w w w w w w w w w w w w w",
      "then":    "w w w w w w w w w w w w w w w w",
      "do":      "w w w w w w w w w w w w w w w w",
      "timeout": "w w w w w w w w w w w w w w w w",
      "setsid":  "w w w w w w w w w w w w w w w w",
      "stdbuf":  "w w w w w w w w w w w w w w w w",
      "ionice":  "w w w w w w w w w w w w w w w w",
      "flock":   "w w w w w w w w w w w w w w w w",
      "caffeinate": "w w w w w w w w w w w w w w w w",
      "arch":    "w w w w w w w w w w w w w w w w",
      "chrt":    "w w w w w w w w w w w w w w w w",
      "taskset": "w w w w w w w w w w w w w w w w",
      "unbuffer": "w w w w w w w w w w w w w w w w",
      "runuser": "w w w w w w w w w w w w w w w w",
      "sg":      "w w w w w w w w w w w w w w w w",
      "numactl": "w w w w w w w w w w w w w w w w",
      ">f":      "w w w w w w w w w w w w w w w w",
      "env >f":  "w w w w w w w w w w w w w w w w",
    },
  },
  {
    // 예약 작업 사전 점검의 셸 위치 추정(셸 위치 `/p`). X = 상대 대상이 쓰기 대상으로 나온다.
    name: "core/cron/probe-shell-position.ts followProbeShell",
    target: "out.txt",
    harmless: "/tmp/x",
    block: ["X"],
    read: (command) => mark(followProbeShell(command, "/p").writeTargets.includes("/p/out.txt")),
    baseline: {
      //          rm mv rmdir unlink shred trash cp truncate dd install tee sed-i curl-o curl-D wget find-delete
      "-":       ". . . . . . . . . . X . . . . .",
      "sudo":    ". . . . . . . . . . . . . . . .",
      "doas":    ". . . . . . . . . . . . . . . .",
      "env":     ". . . . . . . . . . . . . . . .",
      "command": ". . . . . . . . . . . . . . . .",
      "builtin": ". . . . . . . . . . . . . . . .",
      "exec":    ". . . . . . . . . . . . . . . .",
      "nohup":   ". . . . . . . . . . . . . . . .",
      "nice":    ". . . . . . . . . . . . . . . .",
      "time":    ". . . . . . . . . . . . . . . .",
      "xargs":   ". . . . . . . . . . . . . . . .",
      "then":    ". . . . . . . . . . . . . . . .",
      "do":      ". . . . . . . . . . . . . . . .",
      "timeout": ". . . . . . . . . . . . . . . .",
      "setsid":  ". . . . . . . . . . . . . . . .",
      "stdbuf":  ". . . . . . . . . . . . . . . .",
      "ionice":  ". . . . . . . . . . . . . . . .",
      "flock":   ". . . . . . . . . . . . . . . .",
      "caffeinate": ". . . . . . . . . . . . . . . .",
      "arch":    ". . . . . . . . . . . . . . . .",
      "chrt":    ". . . . . . . . . . . . . . . .",
      "taskset": ". . . . . . . . . . . . . . . .",
      "unbuffer": ". . . . . . . . . . . . . . . .",
      "runuser": ". . . . . . . . . . . . . . . .",
      "sg":      ". . . . . . . . . . . . . . . .",
      "numactl": ". . . . . . . . . . . . . . . .",
      ">f":      ". . . . . . . . . . X . . . . .",
      "env >f":  ". . . . . . . . . . . . . . . .",
    },
    grid: {
      //          rm mv rmdir unlink shred trash cp truncate dd install tee sed-i curl-o curl-D wget find-delete
      "-":       ". . . . . . . . . . X X X X X .",
      "sudo":    ". . . . . . . . . . X X X X X .",
      "doas":    ". . . . . . . . . . X X X X X .",
      "env":     ". . . . . . . . . . X X X X X .",
      "command": ". . . . . . . . . . X X X X X .",
      "builtin": ". . . . . . . . . . X X X X X .",
      "exec":    ". . . . . . . . . . X X X X X .",
      "nohup":   ". . . . . . . . . . X X X X X .",
      "nice":    ". . . . . . . . . . X X X X X .",
      "time":    ". . . . . . . . . . X X X X X .",
      "xargs":   ". . . . . . . . . . X X X X X .",
      "then":    ". . . . . . . . . . X X X X X .",
      "do":      ". . . . . . . . . . X X X X X .",
      "timeout": ". . . . . . . . . . X X X X X .",
      "setsid":  ". . . . . . . . . . X X X X X .",
      "stdbuf":  ". . . . . . . . . . X X X X X .",
      "ionice":  ". . . . . . . . . . X X X X X .",
      "flock":   ". . . . . . . . . . X X X X X .",
      "caffeinate": ". . . . . . . . . . X X X X X .",
      "arch":    ". . . . . . . . . . X X X X X .",
      "chrt":    ". . . . . . . . . . X X X X X .",
      "taskset": ". . . . . . . . . . X X X X X .",
      "unbuffer": ". . . . . . . . . . X X X X X .",
      "runuser": ". . . . . . . . . . X X X X X .",
      "sg":      ". . . . . . . . . . X X X X X .",
      "numactl": ". . . . . . . . . . X X X X X .",
      ">f":      ". . . . . . . . . . X X X X X .",
      "env >f":  ". . . . . . . . . . X X X X X .",
    },
  },
];

/** 판정기를 지금 불러 만든 격자 — 위 리터럴과 비교만 한다. */
function readGrid(judge: Judge, target: string): Record<string, string> {
  return Object.fromEntries(
    WRAPPERS.map(([wrapper, wrap]) => [wrapper, VERBS.map(([, verb]) => judge.read(wrap(verb(target)))).join(" ")]),
  );
}

describe("T-1583 셸 명령 판정기 판정표 — 명령 낱말 × 감싸는 낱말 × 판정기", () => {
  it.each(JUDGES.map((judge) => [judge.name, judge] as const))("%s — 지금 답이 표와 같다", (_name, judge) => {
    expect(readGrid(judge, judge.target)).toEqual(judge.grid);
  });

  it("G1 T-1584 — T-1583 에서 막던 칸은 여전히 막는다(풀린 칸 0)", () => {
    for (const judge of JUDGES) {
      const opened = cells(judge).filter(([, , before, after]) => before !== "." && after === ".");
      expect(opened, judge.name).toEqual([]);
    }
  });

  it("G2 T-1584 — 판정기별 바뀐 칸 수가 설계와 같고, 바뀐 칸은 모두 통과 → 막음", () => {
    for (const judge of JUDGES) {
      const changed = cells(judge).filter(([, , before, after]) => before !== after);
      expect(changed.length, judge.name).toBe(CHANGED[judge.name]);
      expect(changed.every(([, , before]) => before === "."), judge.name).toBe(true);
    }
  });

  it("GR-2 T-2327 — 리다이렉트가 앞에 온 줄은 맨 명령·env 줄과 답이 같다", () => {
    for (const judge of JUDGES) {
      expect(judge.grid[">f"], judge.name).toBe(judge.grid["-"]);
      expect(judge.grid["env >f"], judge.name).toBe(judge.grid["env"]);
    }
  });

  it("GR-3 T-2327 — 모든 칸에서 리다이렉트를 명령 앞에 쓴 답과 뒤에 쓴 답이 같다", () => {
    const wrappers = WRAPPERS.filter(([wrapper]) => !wrapper.endsWith(">f"));
    expect(wrappers).toHaveLength(26);
    for (const judge of JUDGES) {
      for (const [, wrap] of wrappers) {
        for (const [, verb] of VERBS) {
          const command = verb(judge.target);
          const leading = wrap(`${LEADING_REDIRECT} ${command}`);
          expect(judge.read(leading), `${judge.name}: ${leading}`).toBe(judge.read(wrap(`${command} ${LEADING_REDIRECT}`)));
        }
      }
    }
  });

  it("표의 모양 — 판정기마다 줄 28 × 명령 낱말 16칸, 막는 칸이 하나 이상", () => {
    for (const judge of JUDGES) {
      expect(Object.keys(judge.grid), judge.name).toEqual(WRAPPERS.map(([wrapper]) => wrapper));
      expect(Object.keys(judge.baseline), judge.name).toEqual(WRAPPERS.map(([wrapper]) => wrapper));
      const cells = Object.values(judge.grid).flatMap((row) => row.split(" "));
      expect(cells.length, judge.name).toBe(WRAPPERS.length * VERBS.length);
      expect(cells.every((cell) => cell === "." || judge.block.includes(cell)), judge.name).toBe(true);
      expect(cells.some((cell) => judge.block.includes(cell)), judge.name).toBe(true);
    }
  });

  it.each(JUDGES.filter((judge) => judge.harmless !== undefined).map((judge) => [judge.name, judge] as const))(
    "%s — 지키지 않는 경로의 맨 명령은 통과한다(대상이 칸을 정한다)",
    (_name, judge) => {
      for (const [, verb] of VERBS) expect(judge.read(verb(judge.harmless!)), verb(judge.harmless!)).toBe(".");
    },
  );

  it("project-path-command.ts touchesPrivateFile — 이름만 본다: 모든 칸이 같다(참)", () => {
    const answers = new Set(
      WRAPPERS.flatMap(([, wrap]) => VERBS.map(([, verb]) => touchesPrivateFile(wrap(verb("projects/p/memory.md"))))),
    );
    expect([...answers]).toEqual([true]);
  });
});

/**
 * run 20261207_t1909-awk-range §5 A-1·A-3 — T-1909 가 `awk` 를 어휘표에 올렸다(effect `unknown`, 프로그램 피연산자만 더함).
 * 판정기마다 awk 는 어휘 밖 이름(`zzz`)과 같은 답을 내야 한다 — 쓰기 판정이 한 칸도 바뀌지 않는다.
 */
describe("T-1909 어휘에 올린 awk 는 모든 판정기에서 어휘 밖 이름과 같다", () => {
  const AWK_SHAPES: readonly ((target: string) => string)[] = [
    (t) => `awk '/re/' ${t}`,
    (t) => `awk '/^## a/,/^## b/' ${t}`,
    (t) => `awk -F: '{print $1}' ${t}`,
    (t) => `awk '{print > "${t}"}' /tmp/in`,
    (t) => `awk -f /tmp/p.awk ${t}`,
  ];

  it.each(JUDGES.map((judge) => [judge.name, judge] as const))("T-1909 A-1 %s", (_name, judge) => {
    for (const [, wrap] of WRAPPERS) {
      for (const shape of AWK_SHAPES) {
        const awk = wrap(shape(judge.target));
        const unknown = wrap(shape(judge.target).replace(/^awk/, "zzz"));
        expect(judge.read(awk), awk).toBe(judge.read(unknown));
      }
    }
  });

  it("T-1909 A-3 awk 는 읽기 전용 조각이 아니다 — 쓰기 추정", () => {
    expect(guessBashMode("awk '/re/' f", READONLY_COMMANDS)).toBe("write");
    expect(guessBashMode("cat f | awk '/re/'", READONLY_COMMANDS)).toBe("write");
  });
});

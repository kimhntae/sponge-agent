/**
 * 셸 문자열 판정의 수용한 한계 (T-1735) — `src/core/security/shell-command-reading.ts` 머리 주석 `## Accepted limits` 의
 * 줄(L1…)마다 **지금 놓친다는 사실**을 고정한다.
 *
 * 줄마다 한 쌍이다: 한계 케이스(그 모양을 판정기가 놓친다)와 대조 케이스(같은 판정기가 같은 대상을 직접 적은 모양은
 * 잡는다). 대조가 있어야 판정기를 잘못 불러 저절로 통과하는 테스트가 되지 않는다.
 *
 * 한계 케이스가 실패하면(판정기가 그 모양을 읽게 됐다) 한계가 닫힌 것이다 — 이 표와 머리 주석의 줄을 같은 PR 에서 뺀다.
 * 새 모양을 판정에 더할지는 같은 머리 주석 `## What the string reading covers` 의 기준이 정한다. 그 밖은 줄을 더한다.
 *
 * 머리 주석의 L 번호와 이 표의 `id` 가 1:1 인지는 `test/tooling/app/security/shell-command-limits.test.ts` 가 본다
 * (소스 텍스트를 읽는 검사는 test/tooling 에 둔다 — T-1599).
 *
 * 뼈대 판정(`workspace-rules.ts`)의 한계(L9)를 받치는 것은 커널이 아니라 명령 뒤 확인(`skeleton-restore.ts`, T-1741)이다.
 */
import { describe, expect, it } from "vitest";
import { READONLY_COMMANDS } from "../../../src/adapters/tools/bash/permission-gate.js";
import { followProbeShell } from "../../../src/core/cron/probe-shell-position.js";
import { classifySkeletonRemoval } from "../../../src/core/projects/workspace-rules.js";
import { findCriticalRemoval } from "../../../src/core/security/critical-removal.js";
import { guessBashMode, listLiteralPaths } from "../../../src/core/security/path-escape.js";
import { classifyProtectedMutation } from "../../../src/core/security/protected-paths.js";
import { commandMutates } from "../../../src/core/security/shell-mutation.js";

const HOME = "/Users/u";
const critical = (command: string): boolean => findCriticalRemoval(command, HOME, (p) => p);
const readGuess = (command: string) => guessBashMode(command, READONLY_COMMANDS);
const skeleton = (command: string): boolean => classifySkeletonRemoval(command, `${HOME}/p`) !== null;
const literalPaths = (command: string): string[] => listLiteralPaths(command, { homeDir: HOME });
/** 갈래 낱말 하나가 512 낱말로 펼쳐진다 — 펼침 상한을 넘긴다. */
const PAST_BRACE_BOUND = `p${"{a,b}".repeat(9)}`;

type LimitRow = {
  readonly id: string;
  readonly shape: string;
  /** The shapes the judge misses — each must stay missed. */
  readonly missed: readonly string[];
  /** The same target written directly — the judge must catch it. */
  readonly caught: readonly string[];
  readonly misses: (command: string) => boolean;
  readonly catches: (command: string) => boolean;
};

const LIMITS: readonly LimitRow[] = [
  {
    id: "L1",
    shape: "해석기 안 프로그램 — 핵심 폴더 보호가 놓친다",
    missed: [`python3 -c "import shutil; shutil.rmtree('${HOME}/Documents')"`, "bash -c 'rm -rf ~/Documents'"],
    caught: ["rm -rf ~/Documents"],
    misses: (c) => !critical(c),
    catches: critical,
  },
  {
    id: "L2",
    shape: "cd 뒤 상대 경로 — 핵심 폴더 보호가 놓친다",
    missed: ["cd ~ && rm -rf Documents"],
    caught: ["cd ~ && rm -rf ~/Documents"],
    misses: (c) => !critical(c),
    catches: critical,
  },
  {
    id: "L3",
    shape: "변수·명령 치환으로 만든 대상 — 핵심 폴더 보호가 놓친다",
    missed: ["T=~/Documents; rm -rf $T", "rm -rf $(echo ~/Documents)"],
    caught: ["T=1; rm -rf ~/Documents"],
    misses: (c) => !critical(c),
    catches: critical,
  },
  {
    id: "L4",
    shape: "xargs 가 표준 입력으로 받는 경로 — 핵심 폴더 보호가 놓친다",
    missed: ["echo ~/Documents | xargs rm -rf"],
    caught: ["echo x | xargs rm -rf ~/Documents"],
    misses: (c) => !critical(c),
    catches: critical,
  },
  {
    id: "L5",
    shape: "글롭으로 시작하는 낱말(대시 파일로 펼쳐질 수 있음) — 읽기 추정은 read, 변경 신호 없음",
    missed: ["find . *"],
    caught: ["find . -delete"],
    misses: (c) => readGuess(c) === "read" && !commandMutates(c),
    catches: commandMutates,
  },
  {
    id: "L6",
    shape: "대상 낱말의 중괄호 — 보호 집합이 놓치고, 위치 추정은 낱말을 펼치지 않는다",
    missed: ["echo x > {sponge.config.json,y}"],
    caught: ["echo x > sponge.config.json"],
    misses: (c) =>
      classifyProtectedMutation(c) === null &&
      followProbeShell(c, "/p").writeTargets.includes("/p/{sponge.config.json,y}"),
    catches: (c) => classifyProtectedMutation(c) !== null,
  },
  {
    id: "L7",
    shape: "어휘표 밖 명령 — 변경 신호 없음, 읽기 추정은 write",
    missed: ["perl -i -pe 's/a/b/' f", "rsync a b"],
    caught: ["sed -i 's/a/b/' f"],
    misses: (c) => !commandMutates(c) && readGuess(c) === "write",
    catches: commandMutates,
  },
  {
    id: "L8",
    shape: "줄인 긴 옵션 이름 — 변경 신호 없음, 읽기 추정은 write",
    missed: ["curl --out f https://example.com"],
    caught: ["curl --output f https://example.com"],
    misses: (c) => !commandMutates(c) && readGuess(c) === "write",
    catches: commandMutates,
  },
  {
    id: "L9",
    shape: "펼침 상한을 넘은 명령의 갈래 안 뼈대 이름 — 뼈대 판정이 놓친다",
    missed: [`rm -rf ${PAST_BRACE_BOUND} {x,memory}`, `mv ${PAST_BRACE_BOUND} {x,memory} /tmp/elsewhere`],
    caught: ["rm -rf {x,memory}", `rm -rf ${PAST_BRACE_BOUND} memory`],
    misses: (c) => !skeleton(c),
    catches: skeleton,
  },
  {
    // T-1909: 놓침이 아니라 더 묻는 쪽 — 파일 피연산자를 상대 경로로 두어 패턴 낱말만 경로가 되게 한다.
    id: "L10",
    shape: "programOperand 가 없는 명령의 / 로 시작하는 패턴 — 경로 목록이 경로로 읽는다(awk 프로그램은 읽지 않는다)",
    missed: ["sed -n '/^## a/,/^## b/p' docs/x.md", "grep '/api/' x.md"],
    caught: ["awk '/^## a/,/^## b/' docs/x.md", "awk '/api/' x.md"],
    misses: (c) => literalPaths(c).length > 0,
    catches: (c) => literalPaths(c).length === 0,
  },
];

describe("T-1735 셸 문자열 판정의 수용한 한계 — 머리 주석의 줄마다 지금 놓친다", () => {
  it.each(LIMITS.map((row) => [`${row.id} ${row.shape}`, row] as const))("%s", (_name, row) => {
    for (const command of row.missed) expect(row.misses(command), command).toBe(true);
    for (const command of row.caught) expect(row.catches(command), command).toBe(true);
  });
});

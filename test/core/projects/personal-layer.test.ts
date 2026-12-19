/**
 * 개인층 단일 정의의 파생 검증.
 *
 * 이 파일의 핵심은 **조립 전 리터럴과 판정 결과 대조**다. 보안 정규식을 문자열 조립으로 만드는
 * 것은 그 자체로 위험하다 — 조립이 의미를 조용히 바꿔도 아무 오류가 나지 않는다.
 * 2026-09-18 단일 출처화 **이전의 리터럴**을 여기 박아 두고, 같은 경로 사례에서 판정 함수
 * (`touchesPrivateFilePath`)의 결과가 그 리터럴과 하나라도 다르면 실패시킨다. 정규식은 T-1281 부터
 * 모듈 비공개라 `.source` 를 볼 수 없다 — 글자가 아니라 판정을 본다.
 */
import { describe, expect, it } from "vitest";
import path from "node:path";
import {
  isPersonalFileName,
  PERSONAL_LAYER_ENTRIES,
  personalLayerAlternation,
  personalLayerPaths,
  personalLayerReadDenyPaths,
  personalReadAllowed,
} from "../../../src/core/projects/personal-layer.js";
import type { InputTrust, OutputReach, SessionTrust } from "../../../src/contracts/projects/context.js";
import { NARROWEST_TRUST } from "../../../src/contracts/projects/context.js";
import { touchesPrivateFilePath } from "../../../src/core/projects/write-guard.js";
import { ROOT_PROTECTED_ENTRIES } from "../../../src/core/security/delete-guard.js";

/**
 * 단일 출처화 **이전**의 `PRIVATE_FILE_RE` 리터럴. 변경 감지의 기준선이다.
 *
 * 접두는 2026-10-02에 `\.sponge[/\\][^\s"']*projects[/\\]`에서 `projects` 세그먼트 경계로 바뀌었다
 * (비-`.sponge` 데이터 디렉토리에서 가드가 꺼지던 F-1 수정). 이 기준선이 지키는 것은 **대안 조각(개인층 파일 목록)
 * 의 단일 출처화**이므로 접두만 새 값으로 갱신하고 나머지는 그대로 둔다.
 */
const PRIVATE_FILE_RE_BEFORE =
  /(?<![\w.-])projects[/\\][a-z0-9][a-z0-9_-]{0,63}[/\\](memory\.md|todo\.md|memory[/\\])/i;

const H = "/home/u/.sponge/projects";

/** 정식 표기 사례 — 개인층 엔트리(파일 2·디렉토리 1)마다 양성, 그리고 오탐 경계. */
const PRIVATE_CASES: ReadonlyArray<readonly [string, boolean]> = [
  [`${H}/alpha/memory.md`, true],
  [`${H}/alpha/todo.md`, true],
  [`${H}/alpha/memory/2026-07-06.md`, true],
  [`${H}/alpha/memory/logs/2026-07-06.md`, true],
  [`/srv/data/projects/a-1/todo.md`, true],
  [`projects\\alpha\\memory.md`, true],
  [`${H}/alpha/skills/memory/SKILL.md`, false],
  [`${H}/alpha/PROJECT.md`, false],
  [`${H}/alpha/notes/memory.md`, false],
  [`${H}/alpha/memory`, false],
  [`/home/u/myprojects/alpha/memory.md`, false],
  [`/home/u/foo.projects/alpha/memory.md`, false],
  [`/home/u/memory.md`, false],
  [`${H}/_alpha/memory.md`, false],
];

/** 대소문자 변형 — 옛 `flags === "i"` 단언의 대체. */
const PRIVATE_CASE_VARIANTS: ReadonlyArray<readonly [string, boolean]> = [
  [`${H}/alpha/MEMORY.md`, true],
  [`${H}/Alpha/Todo.MD`, true],
  [`${H}/alpha/MEMORY/x.md`, true],
  [`/home/u/.sponge/PROJECTS/alpha/memory.md`, true],
  [`${H}/alpha/SKILLS/MEMORY/SKILL.md`, false],
];

/** `projects//alpha`·`projects/./alpha` 표기 — 정규식을 직접 대면 놓치는 꼴이라 리터럴 대조에서 뺀다. */
const PRIVATE_SPELLING_CASES: ReadonlyArray<readonly [string, boolean]> = [
  [`${H}//alpha/memory.md`, true],
  [`${H}/./alpha/memory.md`, true],
  [`${H}/alpha//todo.md`, true],
  [`${H}/alpha/.//memory/x.md`, true],
  [`${H}//alpha/skills/memory/SKILL.md`, false],
  [`${H}/./alpha/PROJECT.md`, false],
];

/**
 * 단일 출처화 **이전**의 `ROOT_PROTECTED_ENTRIES` 집합 + `STRUCTURE.md`(2026-10-11 — 파일 계약에 더해져
 * 예약된 이름 목록을 따라 자동으로 들어온다. 명세 WM-03).
 */
const ROOT_PROTECTED_BEFORE = [
  ".git",
  "PROJECT.md",
  "STRUCTURE.md",
  "todo.md",
  "memory.md",
  "memory",
  "skills",
  // 구조 점검의 보관 폴더 (명세 WM-04, 2026-10-14) — 뼈대 목록에 더해졌다
  "archive",
  "CLAUDE.md",
  "AGENTS.md",
];

describe("personalLayerPaths — 경계용 절대경로", () => {
  it("프로젝트 디렉토리 기준 3경로를 낸다", () => {
    expect(personalLayerPaths(path.join("/p", "stocks"))).toEqual([
      path.join("/p", "stocks", "memory.md"),
      path.join("/p", "stocks", "todo.md"),
      path.join("/p", "stocks", "memory"),
    ]);
  });
});

describe("personalLayerAlternation — 정규식 대안 조각", () => {
  it("파일은 점을 이스케이프하고 디렉토리는 구분자까지 요구한다", () => {
    expect(personalLayerAlternation()).toBe("memory\\.md|todo\\.md|memory[/\\\\]");
  });
});

describe("단일 출처 파생이 기존 표현과 일치한다 (R9·R8)", () => {
  it.each(PRIVATE_CASES)("R9 개인층 판정이 조립 전 리터럴과 같은 판정이다: %s → %s", (p, expected) => {
    expect(touchesPrivateFilePath(p)).toBe(expected);
    expect(touchesPrivateFilePath(p)).toBe(PRIVATE_FILE_RE_BEFORE.test(p));
  });

  it.each(PRIVATE_CASE_VARIANTS)("R9 대소문자 변형도 같은 판정이다(i 플래그): %s → %s", (p, expected) => {
    expect(touchesPrivateFilePath(p)).toBe(expected);
    expect(touchesPrivateFilePath(p)).toBe(PRIVATE_FILE_RE_BEFORE.test(p));
  });

  it.each(PRIVATE_SPELLING_CASES)("T-1281 표기 변형 %s → %s (표기를 접은 뒤의 판정)", (p, expected) => {
    expect(touchesPrivateFilePath(p)).toBe(expected);
  });

  it("ROOT_PROTECTED_ENTRIES가 전개 전과 같은 집합이다", () => {
    expect([...ROOT_PROTECTED_ENTRIES].sort()).toEqual([...ROOT_PROTECTED_BEFORE].sort());
  });
});

describe("엔트리 정의 자체", () => {
  it("파일 2개 + 디렉토리 1개다", () => {
    expect(PERSONAL_LAYER_ENTRIES.filter((e) => e.kind === "file")).toHaveLength(2);
    expect(PERSONAL_LAYER_ENTRIES.filter((e) => e.kind === "dir")).toHaveLength(1);
  });
});

describe("isPersonalFileName — store 와 writer 를 가르는 이름 판정", () => {
  it("C1 개인층 파일은 memory.md·todo.md 뿐이다 (대소문자·디렉토리·하위 경로는 아니다)", () => {
    const names = ["memory.md", "todo.md", "PROJECT.md", "STRUCTURE.md", "memory", "memory/x.md", "Memory.md"];
    expect(names.filter((name) => isPersonalFileName(name))).toEqual(["memory.md", "todo.md"]);
  });

  it("C2 리터럴로 바꿔도 엔트리 이름과 순서는 그대로다", () => {
    expect(PERSONAL_LAYER_ENTRIES.map((e) => `${e.kind}:${e.name}`)).toEqual([
      "file:memory.md",
      "file:todo.md",
      "dir:memory",
    ]);
  });
});

const OWNER: SessionTrust = { reach: "owner-only", trust: "live-owner" };
const CRON: SessionTrust = { reach: "owner-only", trust: "deferred-owner" };
const THIRD: SessionTrust = { reach: "third-party", trust: "third-party" };

describe("PM-25 PM-15 personalReadAllowed — 개인 기억은 지금 말하는 소유자만 읽는다", () => {
  it("PM-25 PR-1 소유자 대화는 읽는다", () => {
    expect(personalReadAllowed(OWNER)).toBe(true);
  });

  it("PM-25 PR-2 예약 실행은 읽지 못한다 — 출력이 소유자에게만 가도 입력이 지금의 소유자가 아니다", () => {
    expect(personalReadAllowed(CRON)).toBe(false);
  });

  it("PM-15 PR-3 제3자와 NARROWEST_TRUST 는 읽지 못한다", () => {
    expect(personalReadAllowed(THIRD)).toBe(false);
    expect(personalReadAllowed(NARROWEST_TRUST)).toBe(false);
  });

  const reaches: OutputReach[] = ["owner-only", "third-party"];
  const trusts: InputTrust[] = ["live-owner", "deferred-owner", "third-party"];
  const combos = reaches.flatMap((reach) => trusts.map((trust) => ({ reach, trust })));

  it.each(combos)("PM-25 PR-4 읽기 허용 ⇔ owner-only × live-owner ($reach × $trust)", (session) => {
    expect(personalReadAllowed(session)).toBe(session.reach === "owner-only" && session.trust === "live-owner");
  });

  it("PM-25 PR-5 커널 읽기 거부 경로: live-owner 는 없고 그 밖은 개인층 3경로 전부", () => {
    const dir = path.join("/p", "stocks");
    expect(personalLayerReadDenyPaths(dir, "live-owner")).toEqual([]);
    for (const trust of ["deferred-owner", "third-party"] as const) {
      expect(personalLayerReadDenyPaths(dir, trust)).toEqual(personalLayerPaths(dir));
    }
  });
});

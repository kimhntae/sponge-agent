import { describe, it, expect } from "vitest";
import {
  isValidSkillName,
  renderSkillFile,
  skillDirIn,
  skillFileIn,
  tierDirIn,
  userSkillDirIn,
  userSkillFileIn,
  parseTrashEntryName,
  SKILL_PENDING_DIR,
  SKILL_TRASH_DIR,
  SKILL_DRAFT_TTL_MS,
} from "../../../src/core/skills/skill-paths.js";

describe("skill-paths — 티어별 경로 조합 (AC-1)", () => {
  it("활성 티어는 루트 바로 아래다", () => {
    expect(skillFileIn("/r", "active", "deploy")).toBe("/r/deploy/SKILL.md");
    expect(tierDirIn("/r", "active")).toBe("/r");
  });

  it("pending·trash는 점 접두 디렉토리 아래다", () => {
    expect(skillFileIn("/r", "pending", "deploy")).toBe("/r/.pending/deploy/SKILL.md");
    expect(skillFileIn("/r", "trash", "deploy")).toBe("/r/.trash/deploy/SKILL.md");
    expect(skillDirIn("/r", "pending", "deploy")).toBe("/r/.pending/deploy");
  });

  /** 점 접두가 곧 격리 수단이다 — 로더가 이 이름들을 스캔하지 않는다. */
  it("티어 디렉토리명은 점으로 시작한다", () => {
    expect(SKILL_PENDING_DIR.startsWith(".")).toBe(true);
    expect(SKILL_TRASH_DIR.startsWith(".")).toBe(true);
  });
});

describe("isValidSkillName — 경로 탈출 1선 (AC-1)", () => {
  it("정상 이름을 받는다", () => {
    for (const name of ["deploy-check", "a", "web_search", "x1", "a".repeat(64)]) {
      expect(isValidSkillName(name), name).toBe(true);
    }
  });

  /**
   * 이 검증이 뚫리면 skillDirIn의 결과가 skillsRoot 밖을 가리킬 수 있다.
   * `.pending`을 막는 것은 티어 디렉토리명 참칭도 함께 막는다.
   */
  it("경로 탈출·티어 참칭·대문자를 거부한다", () => {
    for (const name of [
      "../etc",
      "a/b",
      "a\\b",
      ".pending",
      ".trash",
      ".hidden",
      "",
      "A",
      "Deploy",
      "-leading",
      "_leading",
      "a".repeat(65),
      "a b",
      "a.b",
    ]) {
      expect(isValidSkillName(name), name).toBe(false);
    }
  });
});

describe("renderSkillFile — 툴과 선언자가 공유하는 본문 조립 (AC-1)", () => {
  it("frontmatter + 본문을 만든다", () => {
    const out = renderSkillFile({ name: "deploy", description: "배포 전 체크", body: "# 단계\n1. x" });
    expect(out).toBe("---\nname: deploy\ndescription: 배포 전 체크\n---\n\n# 단계\n1. x\n");
  });

  it("본문 끝 개행을 중복시키지 않는다", () => {
    const out = renderSkillFile({ name: "d", description: "x", body: "본문\n" });
    expect(out.endsWith("본문\n")).toBe(true);
    expect(out.endsWith("본문\n\n")).toBe(false);
  });
});

describe("userSkillDirIn / userSkillFileIn — user 티어는 flat 구조", () => {
  it("active/pending/trash 하위 없이 바로 이름 디렉토리", () => {
    expect(userSkillDirIn("/home/u/.sponge/skills", "deploy")).toBe("/home/u/.sponge/skills/deploy");
    expect(userSkillFileIn("/home/u/.sponge/skills", "deploy")).toBe(
      "/home/u/.sponge/skills/deploy/SKILL.md",
    );
  });
});

describe("SKILL_DRAFT_TTL_MS", () => {
  it("7일 — cron 미러 TTL과 같은 값", () => {
    expect(SKILL_DRAFT_TTL_MS).toBe(7 * 24 * 60 * 60 * 1000);
  });
});

describe("parseTrashEntryName — trash 디렉토리명에서 원래 스킬명 복원", () => {
  it("단순 이름을 복원한다", () => {
    expect(parseTrashEntryName("deploy-2026-08-22T10-30-00-000Z")).toEqual({ name: "deploy" });
  });

  it("이름 자체에 대시가 있어도 문자열 끝의 타임스탬프만 정확히 떼어낸다", () => {
    expect(parseTrashEntryName("my-cool-skill-2026-08-22T10-30-00-000Z")).toEqual({
      name: "my-cool-skill",
    });
  });

  it("타임스탬프 형식이 아니면 undefined", () => {
    expect(parseTrashEntryName("deploy")).toBeUndefined();
    expect(parseTrashEntryName("deploy-not-a-timestamp")).toBeUndefined();
  });

  it("복원된 이름이 스킬명 규칙을 어기면 undefined (방어적 재검증)", () => {
    expect(parseTrashEntryName("-2026-08-22T10-30-00-000Z")).toBeUndefined();
  });
});

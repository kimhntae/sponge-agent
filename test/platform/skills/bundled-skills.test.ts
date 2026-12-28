import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  parseFrontmatter,
  type ParsedFrontmatter,
} from "../../../src/platform/skills/frontmatter.js";
import { isEligible, getMissingEnvs } from "../../../src/platform/skills/gate.js";
import { scanUntrustedContent } from "../../../src/core/security/untrusted-content-scanner.js";
import {
  renderAvailableSkills,
  SKILL_LIST_WARN_CHARS,
  skillListChars,
} from "../../../src/core/skills/available-skills.js";
import { realPrompts } from "../../helpers/prompt-templates.js";

/**
 * 번들 스킬(`skills/`)의 실제 파일을 검사한다. 다른 스킬 테스트는 전부 인메모리
 * 픽스처를 쓰므로 배포되는 SKILL.md 자체는 어떤 테스트도 보지 않았다.
 *
 * 여기서 잡으려는 건 "조용한 실패" 3종이다 — 셋 다 런타임에서 예외 없이
 * 넘어가므로 사람 눈이나 타입 검사로는 걸리지 않는다:
 *   1. frontmatter 파싱 실패 → 스킬이 통째로 사라진다 (loader가 continue)
 *   2. metadata JSON 오타 → 이제는 파싱 자체가 실패한다(fail-closed). 예전에는
 *      parseMetadata가 {}로 삼켜 게이팅이 사라졌고, 자격증명을 요구하는 스킬이
 *      인증 없이 노출됐다. unwrap()이 그 실패를 테스트 실패로 드러낸다.
 *   3. 본문의 인젝션 시그니처 → loader가 스킬을 제외한다
 */
const SKILLS_DIR = fileURLToPath(new URL("../../../skills", import.meta.url));

function listSkillDirs(): string[] {
  return fs
    .readdirSync(SKILLS_DIR, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .filter((e) => fs.existsSync(path.join(SKILLS_DIR, e.name, "SKILL.md")))
    .map((e) => e.name);
}

const skillDirs = listSkillDirs();

/** 파싱 실패를 사유와 함께 테스트 실패로 드러낸다 — 조용히 넘어가면 이 파일의 존재 이유가 사라진다. */
function unwrap(content: string, label: string): ParsedFrontmatter {
  const result = parseFrontmatter(content);
  if (!result.ok) {
    throw new Error(`${label}: frontmatter 파싱 실패 — ${JSON.stringify(result.failure)}`);
  }
  return result.value;
}

describe("번들 스킬 (skills/)", () => {
  it("스킬 디렉토리가 하나 이상 존재한다", () => {
    expect(skillDirs.length).toBeGreaterThan(0);
  });

  describe.each(skillDirs)("%s", (dirName) => {
    const content = fs.readFileSync(path.join(SKILLS_DIR, dirName, "SKILL.md"), "utf-8");

    it("frontmatter가 파싱된다", () => {
      const parsed = unwrap(content, dirName);
      expect(parsed.name).toBeTruthy();
      expect(parsed.description).toBeTruthy();
    });

    it("metadata가 빈 객체로 무너지지 않는다 (게이팅 유실 방지)", () => {
      const parsed = unwrap(content, dirName);
      // metadata 줄이 있는데 파싱 결과가 {}면 JSON 오타이거나 여러 줄로 쓴 것이다.
      // parseKeyValueLines가 줄 단위로 첫 ':'만 분리하므로 단일 라인이어야 한다.
      const hasMetadataLine = /^metadata:/m.test(content);
      if (hasMetadataLine) {
        expect(Object.keys(parsed.metadata).length).toBeGreaterThan(0);
      }
    });

    it("본문·메타데이터에 인젝션 시그니처가 없다 (로더 제외 방지)", () => {
      const parsed = unwrap(content, dirName);
      const meta = scanUntrustedContent(`${parsed.name}\n${parsed.description}`);
      const body = scanUntrustedContent(parsed.body);
      expect(meta.detected ?? false).toBe(false);
      // 본문은 high만 제외 대상이지만, low도 [UNTRUSTED CONTENT] 래핑을 유발해
      // 에이전트가 자기 스킬 지침을 불신하게 되므로 함께 막는다.
      expect(body.detected ?? false).toBe(false);
    });

    it("requires.env를 선언했으면 해당 env 부재 시 게이트가 닫힌다", () => {
      const parsed = unwrap(content, dirName);
      const required = parsed.metadata.sponge?.requires?.env ?? [];
      if (required.length === 0) return;

      const saved: Record<string, string | undefined> = {};
      for (const key of required) {
        saved[key] = process.env[key];
        delete process.env[key];
      }
      try {
        expect(getMissingEnvs(parsed.metadata)).toEqual(required);
        expect(isEligible(parsed.metadata)).toBe(false);
      } finally {
        for (const key of required) {
          if (saved[key] !== undefined) process.env[key] = saved[key];
        }
      }
    });
  });
});

describe("calendar 스킬", () => {
  const parsed = unwrap(
    fs.readFileSync(path.join(SKILLS_DIR, "calendar", "SKILL.md"), "utf-8"),
    "calendar",
  );

  it("자격증명 3종을 전부 게이트 조건으로 선언한다", () => {
    expect(parsed.metadata.sponge?.requires?.env).toEqual([
      "GOOGLE_CALENDAR_CLIENT_ID",
      "GOOGLE_CALENDAR_CLIENT_SECRET",
      "GOOGLE_CALENDAR_REFRESH_TOKEN",
    ]);
  });

  it("curl·python3을 요구한다", () => {
    expect(parsed.metadata.sponge?.requires?.bins).toEqual(["curl", "python3"]);
  });

  it("액세스 토큰을 단독 출력하지 말라는 규칙이 본문에 있다", () => {
    // ISSUE-02: 토큰 발급을 별도 호출로 쪼개면 평문이 transcript에 남는다.
    // 본문은 영어다(T-103 — 모델이 읽는 문구는 영어 한 벌). 규칙 문장이 있는지만 본다.
    expect(parsed.body).toContain("Never print the access token on its own.");
  });

  it("RFC3339 조립에 date 명령을 쓰지 않는다", () => {
    // ISSUE-01: `date -Iseconds`는 GNU 전용이라 macOS에서 실패하고,
    // 이식 가능한 `date +%z`는 콜론 없는 오프셋을 주어 RFC3339를 위반한다.
    expect(parsed.body).not.toMatch(/\bdate\s+-I/);
    expect(parsed.body).not.toMatch(/\bdate\s+\+%/);
  });

  it("생성 전 조회를 의무화한다", () => {
    // WARN-02: 삭제가 지원 범위 밖이라 중복 등록을 되돌릴 수 없다.
    expect(parsed.body).toContain("Before creating an event, read the same date first.");
  });
});

// 목록은 매 턴 프롬프트에 실린다. 키·프로그램이 다 있어 모든 내장 스킬이 켜진 최악에서도 경고 선을 넘지 않아야
// 한다. 넘으면 설명부터 줄인다.
describe("내장 스킬 목록의 크기", () => {
  it("T-2239 B-W1 게이트 없이 모든 내장 스킬을 실어도 8,000자를 넘지 않는다", () => {
    const skills = skillDirs.map((dirName) => {
      const parsed = unwrap(fs.readFileSync(path.join(SKILLS_DIR, dirName, "SKILL.md"), "utf-8"), dirName);
      return { ...parsed, dirPath: path.join(SKILLS_DIR, dirName), source: "bundled" as const };
    });
    const block = renderAvailableSkills(skills, realPrompts().skillsUsage.body)!;
    expect(block.match(/<skill>/g)).toHaveLength(skillDirs.length);
    expect(skillListChars(block)).toBeLessThanOrEqual(SKILL_LIST_WARN_CHARS);
  });
});

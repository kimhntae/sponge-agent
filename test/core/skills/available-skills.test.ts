/**
 * `<available_skills>` 렌더 (T-124 — SkillLoader 메서드에서 core 순수 함수로 옮겼다).
 *
 * 옛 리터럴과의 바이트 비교(B-3·U-3)는 다른 블록과 함께 `test/platform/prompts/system-blocks.test.ts` 에 있다.
 * 여기는 디스크 없이 입력만으로 지키는 계약이다: 빈 목록, 지연 로드(본문 미포함), 크기, 순서, 이스케이프.
 */
import { describe, expect, it } from "vitest";
import type { SkillEntry } from "../../../src/contracts/skills/types.js";
import { renderAvailableSkills, SKILL_LIST_WARN_CHARS, skillListChars } from "../../../src/core/skills/available-skills.js";

const entry = (name: string, body = `# ${name}`, description = `desc of ${name}`): SkillEntry => ({
  name,
  description,
  body,
  dirPath: `/skills/${name}`,
  metadata: {},
  source: "bundled",
});

describe("renderAvailableSkills", () => {
  it("AS-1 빈 목록이면 undefined 다 — 빈 블록을 내지 않는다", () => {
    expect(renderAvailableSkills([], "USAGE")).toBeUndefined();
  });

  it("AS-2 usage 는 이스케이프하지 않고, 이름·설명은 이스케이프한다", () => {
    const block = renderAvailableSkills([entry("x&y", "", 'Use <tool> & "stuff"')], "a <b> & c")!;
    expect(block).toContain("  <usage>a <b> & c</usage>");
    expect(block).toContain("<name>x&amp;y</name>");
    expect(block).toContain("<description>Use &lt;tool&gt; &amp; &quot;stuff&quot;</description>");
  });

  it("AS-3 지연 로드 계약 — 본문은 블록에 들어가지 않는다", () => {
    const skills = [0, 1, 2].map((i) => entry(`skill${i}`, `BODY_MARKER_${i}\n${"본문 내용 ".repeat(2000)}`));
    const block = renderAvailableSkills(skills, "USAGE")!;
    for (let i = 0; i < 3; i += 1) {
      expect(block).not.toContain(`BODY_MARKER_${i}`);
      expect(block).toContain(`<name>skill${i}</name>`);
    }
    expect(block).not.toContain("본문 내용");
    expect(block).not.toContain("<instructions>");
  });

  it("AS-LOC-1 목록에 <location> 이 없다 — 스킬당 이름·설명만", () => {
    const block = renderAvailableSkills([entry("a"), entry("b")], "USAGE")!;
    expect(block.match(/<location>/g) ?? []).toHaveLength(0);
    expect(block).not.toContain("/skills/a");
    for (const n of ["a", "b"]) {
      expect(block).toContain(`<name>${n}</name>`);
      expect(block).toContain(`<description>desc of ${n}</description>`);
    }
  });

  it("AS-4 크기는 메타데이터에만 비례한다 — 본문 크기와 무관", () => {
    const small = renderAvailableSkills([entry("a", "x")], "USAGE")!;
    const big = renderAvailableSkills([entry("a", "x".repeat(50_000))], "USAGE")!;
    expect(big).toBe(small);
  });

  it("AS-5 입력 순서를 그대로 둔다 — 정렬하지 않는다", () => {
    const names = (block: string): string[] => [...block.matchAll(/<name>(.*?)<\/name>/g)].map((m) => m[1]!);
    expect(names(renderAvailableSkills([entry("b"), entry("a"), entry("c")], "U")!)).toEqual(["b", "a", "c"]);
    expect(names(renderAvailableSkills([entry("c"), entry("a"), entry("b")], "U")!)).toEqual(["c", "a", "b"]);
  });
});

describe("목록 크기 경고 선 (T-2239)", () => {
  it("T-2239 C-1 선은 8,000자다", () => {
    expect(SKILL_LIST_WARN_CHARS).toBe(8000);
  });

  it("T-2239 C-2 자리표시가 없으면 글자 수 그대로다", () => {
    const text = "<available_skills>설명 {{name}}</available_skills>";
    expect(skillListChars(text)).toBe(text.length);
  });

  it("T-2239 C-3 도구 자리표시는 가장 긴 호칭(mcp__sponge__)으로 채워 잰다 — 반복도 매번", () => {
    const raw = "{{tool:bash}} {{tool:skill_view}} {{tool:bash}}";
    expect(skillListChars(raw)).toBe("mcp__sponge__bash mcp__sponge__skill_view mcp__sponge__bash".length);
  });
});

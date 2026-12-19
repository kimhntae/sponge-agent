import { describe, expect, it } from "vitest";
import { describeSkillError } from "../../../src/core/skills/skill-error-text.js";

/**
 * 스킬 초안 실패 사유는 RPC(`skill.*`)와 Telegram `/skills` 가 같은 문장을 쓴다(T-067 D4).
 * 기대 문자열은 옮기기 전 `handler-text.ts` 의 문장 그대로다 — 옮기면서 한 글자도 바뀌지 않았다.
 */
describe("T-1616 approval_record_newer — 더 새 승인 기록 문장", () => {
  it.each(["ko", "en"] as const)("%s: 파일 작업 실패 머리가 없고, 지우라고 하지 않고, 새 버전을 말한다", (locale) => {
    const text = describeSkillError({ kind: "approval_record_newer" }, locale);
    expect(text).not.toBe(describeSkillError({ kind: "io", message: "" }, locale));
    expect(text).not.toMatch(/파일 작업에 실패|file operation failed/i);
    expect(text).not.toMatch(/삭제|지우|delete/i);
    expect(text).toMatch(locale === "ko" ? /더 새 sponge.*새 버전/s : /newer sponge.*newer version/s);
  });
});

describe("SKC-01 스킬 오류 문장은 옮기기 전과 같다", () => {
  it.each([
    [{ kind: "invalid_name" } as const, "스킬 이름이 올바르지 않습니다 (소문자·숫자·'-'·'_'만, 최대 64자)."],
    [{ kind: "not_found" } as const, "해당 이름의 초안이나 스킬을 찾을 수 없습니다."],
    [{ kind: "parse_failed" } as const, "초안의 frontmatter를 읽을 수 없습니다 (name·description 필요)."],
    [
      { kind: "malformed_metadata", reason: "invalid_json" } as const,
      "metadata 줄을 해석할 수 없어 활성화를 거부했습니다 (JSON 형식 오류). 이 줄이 스킬의 실행 요건(requires)을 정하므로, 깨진 채로 활성화하면 요건 검사 없이 노출됩니다.",
    ],
    [{ kind: "injection", signatureIds: ["S1", "S2"] } as const, "인젝션 시그니처가 감지되어 활성화를 거부했습니다: S1, S2"],
    [{ kind: "io", message: "EACCES" } as const, "파일 작업에 실패했습니다: EACCES"],
  ])("ko %o", (error, expected) => {
    expect(describeSkillError(error, "ko")).toBe(expected);
  });

  it.each([
    [{ kind: "not_found" } as const, "No draft or skill with that name was found."],
    [
      { kind: "malformed_metadata", reason: "foreign_gate" } as const,
      'Activation was refused because the metadata line could not be read (gate declarations (such as requires) must be under the "sponge" key). That line sets the skill\'s run requirements (requires), so activating it broken would expose the skill without the requirement check.',
    ],
    [{ kind: "injection", signatureIds: ["S1"] } as const, "Activation was refused because injection signatures were detected: S1"],
  ])("en %o", (error, expected) => {
    expect(describeSkillError(error, "en")).toBe(expected);
  });
});

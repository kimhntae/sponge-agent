/**
 * T-1179 D1·D6 — 프로젝트 스킬 승인 판정: 기록에 **폴더 이름** 항목이 있나 하나. 내용은 대조하지 않는다.
 */
import { describe, it, expect } from "vitest";
import { isSkillApproved, skillApprovalState } from "../../../src/core/skills/skill-approval.js";
import type { ApprovalManifest } from "../../../src/contracts/skills/approval.js";

function manifest(names: readonly string[] = ["crawl"]): ApprovalManifest {
  return Object.fromEntries(names.map((name) => [name, { approvedAt: "2026-11-09T00:00:00.000Z" }]));
}

describe("isSkillApproved — 폴더 이름 항목 하나로 판정 (T-1179 D1)", () => {
  it("SC-01 기록에 crawl 항목이 있으면 폴더 crawl 은 승인됨", () => {
    expect(isSkillApproved(manifest(), "crawl")).toBe(true);
  });

  it("SC-02 기록에 항목이 없으면 미승인 — 빈 기록·깨진 기록(undefined) 포함", () => {
    expect(isSkillApproved(manifest(), "other")).toBe(false);
    expect(isSkillApproved({}, "crawl")).toBe(false);
    expect(isSkillApproved(undefined, "crawl")).toBe(false);
  });

  it("SC-04 머리말 name 이 crawl 인 폴더 evil 은 미승인 — 키는 폴더 이름", () => {
    expect(isSkillApproved(manifest(), "evil")).toBe(false);
  });

  it("상속 속성 이름(toString 등)은 항목이 아니다", () => {
    expect(isSkillApproved({}, "toString")).toBe(false);
    expect(isSkillApproved({}, "constructor")).toBe(false);
  });
});

describe("skillApprovalState — 상태 넷 (T-1179 D6)", () => {
  it("활성+기록 → approved, 활성+기록 없음 → needs_approval, 초안만 → draft_pending, 아무것도 → none", () => {
    expect(skillApprovalState({ active: true, draft: false, approved: true })).toBe("approved");
    expect(skillApprovalState({ active: true, draft: true, approved: false })).toBe("needs_approval");
    expect(skillApprovalState({ active: false, draft: true, approved: false })).toBe("draft_pending");
    expect(skillApprovalState({ active: false, draft: false, approved: false })).toBe("none");
  });

  it("활성 폴더가 있으면 초안이 있어도 활성 기준 — 승인된 활성 + 초안은 approved", () => {
    expect(skillApprovalState({ active: true, draft: true, approved: true })).toBe("approved");
  });
});

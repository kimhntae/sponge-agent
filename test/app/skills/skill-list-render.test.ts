/**
 * `renderSkillList`·`approvedWithList` — Telegram `/skills list` 와 승인 뒤 목록의 문장(T-1172).
 * T-1616: 더 새 sponge 가 쓴 승인 기록이면 머리 줄로 이유를 말하고 승인 명령을 권하지 않는다.
 */
import { describe, expect, it } from "vitest";
import { approvedWithList, renderSkillList } from "../../../src/app/skills/skill-list-render.js";
import { ownerCommandText } from "../../../src/core/commands/owner-command-text.js";
import type { SkillDraftAdmin, SkillListing } from "../../../src/contracts/skills/draft-admin.js";

const notUsed = () => {
  throw new Error("not used");
};

function adminWith(listing: Partial<SkillListing>): SkillDraftAdmin {
  const value: SkillListing = {
    active: [],
    pending: [],
    entries: [],
    needsReapproval: [],
    approvalRecordNewer: false,
    ...listing,
  };
  return {
    list: () => ({ ok: true, value }),
    catalog: async () => ({ ok: true, value: [] }),
    listTrash: notUsed,
    restore: notUsed,
    show: notUsed,
    approve: notUsed,
    remove: notUsed,
    discard: notUsed,
  } as unknown as SkillDraftAdmin;
}

const KO = ownerCommandText("ko").skills;
const EN = ownerCommandText("en").skills;

describe("renderSkillList (T-1616)", () => {
  it("approvalRecordNewer:false — 지금 문장 그대로(승인 필요 줄에 /skills approve)", async () => {
    const rendered = await renderSkillList(adminWith({ active: ["a", "b"], needsReapproval: ["b"] }), "s", "ko");
    expect(rendered.ok && rendered.value.text).toBe([KO.listActive(2), "  ✓ a", KO.listNeedsApproval("b")].join("\n"));
    expect(KO.listNeedsApproval("b")).toContain("/skills approve b");
  });

  it.each([
    ["ko", KO],
    ["en", EN],
  ] as const)("%s approvalRecordNewer:true — 머리 줄 + 스킬마다 꺼짐, 승인 명령·삭제 권고 없음", async (locale, text) => {
    const admin = adminWith({ active: ["a", "b"], pending: ["d"], needsReapproval: ["a", "b"], approvalRecordNewer: true });
    const rendered = await renderSkillList(admin, "s", locale);
    if (!rendered.ok) throw new Error("render failed");
    expect(rendered.value.text.split("\n").slice(0, 4)).toEqual([
      text.listActive(2),
      text.listRecordNewer,
      text.listOffNewerRecord("a"),
      text.listOffNewerRecord("b"),
    ]);
    expect(rendered.value.text).not.toContain("/skills approve");
    expect(rendered.value.text).not.toMatch(/삭제|지우|delete/i);
    expect(text.listRecordNewer).toMatch(locale === "ko" ? /더 새 sponge.*새 버전/s : /newer sponge.*newer version/s);
  });

  it("승인 뒤 목록도 같은 두 경우를 그대로 붙인다", async () => {
    const newer = await approvedWithList(
      adminWith({ active: ["a"], needsReapproval: ["a"], approvalRecordNewer: true }),
      "s",
      "ko",
      "승인됨",
    );
    expect(newer).toContain(KO.listRecordNewer);
    expect(newer).not.toContain("/skills approve");
    const plain = await approvedWithList(adminWith({ active: ["a"] }), "s", "ko", "승인됨");
    expect(plain).toBe(`승인됨\n\n${KO.approvedNow}\n${[KO.listActive(1), "  ✓ a"].join("\n")}`);
  });
});

describe("renderSkillList — 폴더 이름 (T-2043)", () => {
  it("D4 폴더 하나가 한 줄이고 안 보이는 문자가 드러난다", async () => {
    const admin = adminWith({
      active: ["a\n  ✓ b", "deploy", "dep​loy", "​‮"],
      pending: ["p\nq"],
      needsReapproval: ["dep​loy"],
    });
    const rendered = await renderSkillList(admin, "s", "ko");
    expect(rendered.ok && rendered.value.text.split("\n")).toEqual([
      KO.listActive(4),
      "  ✓ a⟨U+000A⟩  ✓ b",
      "  ✓ deploy",
      KO.listNeedsApproval("dep⟨U+200B⟩loy"),
      "  ✓ ⟨U+200B⟩⟨U+202E⟩",
      "",
      KO.listPending(1),
      "  • p⟨U+000A⟩q",
    ]);
    expect(rendered.ok && rendered.value.listing.active).toContain("a\n  ✓ b");
  });
});

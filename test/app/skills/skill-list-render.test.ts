/**
 * `renderSkillList`·`approvedWithList` — Telegram `/skills list` 와 승인 뒤 목록의 문장(T-1172).
 * T-1616: 더 새 sponge 가 쓴 승인 기록이면 머리 줄로 이유를 말하고 승인 명령을 권하지 않는다.
 */
import { commandText } from "../../../src/entrypoints/cli/command-text.js";
import { formatSkillList } from "../../../src/entrypoints/cli/skill-command.js";
import { describe, expect, it } from "vitest";
import { approvedWithList, renderSkillList } from "../../../src/app/skills/skill-list-render.js";
import { ownerCommandText } from "../../../src/core/commands/owner-command-text.js";
import type { BuiltinSkillItem } from "../../../src/contracts/skills/builtin-admin.js";
import { readOnlySkills } from "../../../src/core/skills/read-only-skills.js";
import type { SkillDraftAdmin, SkillListing, UnmetSkill } from "../../../src/contracts/skills/draft-admin.js";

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
    unmet: async () => ({ ok: true, value: [] }),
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

describe("renderSkillList — 내장 스킬의 켜짐·꺼짐·조건 미충족 (T-2244)", () => {
  const item = (name: string, over: Partial<BuiltinSkillItem> = {}): BuiltinSkillItem => ({
    name, enabled: true, missingBins: [], missingEnvs: [], ...over,
  });
  const builtin = (...items: BuiltinSkillItem[]) => ({ list: async () => items });
  const withCatalog = (listing: Partial<SkillListing>, catalog: { name: string; source: "project" | "user" | "bundled" }[]) =>
    ({ ...adminWith(listing), catalog: async () => ({ ok: true, value: catalog }) }) as unknown as SkillDraftAdmin;
  const linesOf = async (admin: SkillDraftAdmin, locale: "ko" | "en", items?: ReturnType<typeof builtin>) => {
    const rendered = await renderSkillList(admin, "s", locale, items);
    if (!rendered.ok) throw new Error("render failed");
    return rendered.value.text.split("\n");
  };
  const NOT_IN_USE = [
    item("quiet", { enabled: false }),
    item("no-bin", { missingBins: ["gh"] }),
    item("no-env", { missingEnvs: ["KEY"] }),
  ];

  it("L1 쓰이는 내장은 켜짐이라고 말하고 꺼짐 줄이 없다", async () => {
    const admin = withCatalog({}, [{ name: "weather", source: "bundled" }]);
    expect(await linesOf(admin, "ko", builtin(item("weather")))).toEqual(["활성 스킬 (1):", "  · weather (내장 · 읽기 전용 · 켜짐)"]);
    expect((await linesOf(admin, "en", builtin(item("weather"))))[1]).toBe("  · weather (bundled · read-only · on)");
  });

  it("L2·L3 꺼짐·미충족은 사유와 함께 읽기 전용 줄 뒤, 초안 앞에 오고 활성 수에 들지 않는다", async () => {
    const admin = withCatalog({ active: ["mine"], pending: ["d"] }, [
      { name: "mine", source: "project" },
      { name: "weather", source: "bundled" },
    ]);
    expect(await linesOf(admin, "ko", builtin(item("weather"), ...NOT_IN_USE))).toEqual([
      KO.listActive(2),
      "  ✓ mine",
      KO.listBundled("weather"),
      "  ✗ quiet (내장 · 꺼짐)",
      "  ⚠ no-bin (내장 · 조건이 맞지 않아 쓰이지 않음) — 없는 실행 파일: gh",
      "  ⚠ no-env (내장 · 조건이 맞지 않아 쓰이지 않음) — 없는 환경 변수: KEY",
      "",
      KO.listPending(1),
      "  • d",
    ]);
  });

  it.each(["project", "user"] as const)("L4 꺼진 내장을 %s 스킬이 덮어도 덮은 스킬은 그대로 보인다", async (source) => {
    const admin = withCatalog(source === "project" ? { active: ["weather"] } : {}, [{ name: "weather", source }]);
    const lines = await linesOf(admin, "ko", builtin(item("weather", { enabled: false, shadowedBy: source })));
    expect(lines).toEqual([
      KO.listActive(1),
      source === "project" ? "  ✓ weather" : KO.listShared("weather"),
      KO.builtin.listBuiltinOff("weather"),
    ]);
  });

  it("T-2389 R5 조건이 안 맞는 스킬에 가려진 내장은 읽기 전용 줄 뒤, 초안 앞에 오고 CLI 의 줄과 글자가 같다", async () => {
    const shadowed = [
      item("weather", { shadowedBy: "user", shadowUnmet: { missingBins: [], missingEnvs: ["KEY"] } }),
      item("notion", { enabled: false, shadowedBy: "project", shadowUnmet: { missingBins: ["gh"], missingEnvs: [] } }),
    ];
    const catalog = [{ name: "github", source: "bundled" as const }];
    const lines = await linesOf(withCatalog({ pending: ["d"] }, catalog), "ko", builtin(item("github"), ...shadowed));
    expect(lines).toEqual([
      KO.listActive(1),
      KO.listBundled("github"),
      KO.builtin.listShadowUnmet(true, "weather", "없는 환경 변수: KEY"),
      KO.builtin.listBuiltinOff("notion"),
      KO.builtin.listShadowUnmet(false, "notion", "없는 실행 파일: gh"),
      "",
      KO.listPending(1),
      "  • d",
    ]);
    const cli = formatSkillList([], ["d"], commandText("ko").skills, [], catalog.map((s) => ({ ...s, description: "" })), false, shadowed);
    expect(cli.split("\n").slice(2, 5)).toEqual(lines.slice(2, 5));
  });

  it("L5 상태를 넘기지 않으면 그 줄 없이 그리고, 꺼진 내장만 있어도 그 줄은 남는다", async () => {
    expect(await linesOf(withCatalog({}, [{ name: "weather", source: "bundled" }]), "ko")).toEqual([KO.listActive(1), KO.listBundled("weather")]);
    expect(await linesOf(adminWith({}), "ko", builtin(NOT_IN_USE[0]!))).toEqual([KO.listNone, KO.builtin.listBuiltinOff("quiet")]);
  });
});

/** 같은 입력을 두 채널의 렌더러에 넣는다 — 한쪽만 바뀌면 아래 단언이 갈라진다. */
describe("조건을 못 채운 프로젝트·공용 스킬 — Telegram 과 CLI 목록 (T-2420)", () => {
  const item = (name: string, over: Partial<BuiltinSkillItem> = {}): BuiltinSkillItem => ({
    name, enabled: true, missingBins: [], missingEnvs: [], ...over,
  });
  const lacks = (source: UnmetSkill["source"], name: string, missingBins = ["gh"]): UnmetSkill => ({ name, source, missingBins, missingEnvs: [] });
  const PROJECT = (name: string) => `  ⚠ ${name} — 조건이 맞지 않아 쓰이지 않음 — 없는 실행 파일: gh`;
  const SHARED = (name: string) => `  ⚠ ${name} (공용 · 조건이 맞지 않아 쓰이지 않음) — 없는 실행 파일: gh`;
  type Input = {
    readonly listing?: Partial<SkillListing>;
    readonly catalog?: readonly { name: string; source: "project" | "user" | "bundled" }[];
    readonly unmet: readonly UnmetSkill[];
    readonly builtin?: readonly BuiltinSkillItem[];
  };
  const adminOf = ({ listing = {}, catalog = [], unmet }: Input): SkillDraftAdmin => ({
    ...adminWith(listing),
    catalog: async () => ({ ok: true, value: catalog }),
    unmet: async () => ({ ok: true, value: unmet }),
  });
  /** The lines both channels draw, minus the two wordings that already differ: a bundled skill in use ("켜짐") and the drafts header's placeholder. */
  async function linesOf(input: Input): Promise<string[]> {
    const { listing = {}, catalog = [], unmet, builtin } = input;
    const rendered = await renderSkillList(adminOf(input), "s", "ko", builtin && { list: async () => builtin });
    if (!rendered.ok) throw new Error("render failed");
    const telegram = rendered.value.text.split("\n").map((line) => line.replace(" · 켜짐)", ")").replace("<이름>", "<name>"));
    const cli = formatSkillList(
      listing.active ?? [], listing.pending ?? [], commandText("ko").skills, listing.needsReapproval, readOnlySkills(catalog),
      listing.approvalRecordNewer, builtin, unmet,
    ).split("\n");
    expect(cli).toEqual(telegram);
    return cli;
  }

  it("T-2420 L1 프로젝트 스킬은 ✓ 대신 사유 줄 하나이고 활성 수에 들지 않으며 순서는 그대로다", async () => {
    expect(await linesOf({ listing: { active: ["bad", "ok"] }, unmet: [lacks("project", "bad")] }))
      .toEqual(["활성 스킬 (1):", PROJECT("bad"), "  ✓ ok"]);
  });

  it("T-2420 L2 쓰이는 스킬이 없고 공용 하나가 조건을 못 채우면 활성 스킬 없음 뒤에 그 줄이 온다", async () => {
    expect(await linesOf({ unmet: [lacks("user", "s")] })).toEqual(["활성 스킬 없음", SHARED("s")]);
  });

  it("T-2420 L3 공용 줄은 읽기 전용 줄 뒤, 초안 앞이고 숫자는 쓰이는 것만 센다", async () => {
    const lines = await linesOf({
      listing: { pending: ["d"] },
      catalog: [{ name: "used", source: "user" }, { name: "weather", source: "bundled" }],
      unmet: [lacks("user", "s")],
      builtin: [item("weather")],
    });
    expect(lines).toEqual(["활성 스킬 (2):", KO.listShared("used"), "  · weather (내장 · 읽기 전용)", SHARED("s"), "", commandText("ko").skills.listPending(1), "  • d"]);
  });

  it("T-2420 L4 쓰이는 프로젝트 폴더와 이름이 같은 공용 스킬이 있어도 프로젝트 줄은 ✓ 다", async () => {
    expect(await linesOf({ listing: { active: ["x"] }, unmet: [lacks("user", "x")] })).toEqual(["활성 스킬 (1):", "  ✓ x", SHARED("x")]);
  });

  it.each([false, true])("T-2420 L5 승인 기록 때문에 꺼진 줄이 먼저이고 하나뿐이며 전처럼 센다 (더 새 기록 %s)", async (approvalRecordNewer) => {
    const lines = await linesOf({
      listing: { active: ["a", "b"], needsReapproval: approvalRecordNewer ? ["a", "b"] : ["a"], approvalRecordNewer },
      unmet: [lacks("project", "a"), lacks("project", "b")],
    });
    expect(lines).toEqual(approvalRecordNewer
      ? [KO.listActive(2), KO.listRecordNewer, KO.listOffNewerRecord("a"), KO.listOffNewerRecord("b")]
      : [KO.listActive(1), KO.listNeedsApproval("a"), PROJECT("b")]);
  });

  it.each([true, false])("T-2420 L6 내장을 가린 공용 스킬의 사유는 내장 줄이 한 번만 말한다 (내장 켜짐 %s)", async (enabled) => {
    const unmet = [lacks("user", "weather")];
    const lines = await linesOf({ unmet, builtin: [item("weather", { enabled, shadowedBy: "user", shadowUnmet: { missingBins: ["gh"], missingEnvs: [] } })] });
    expect(lines).toContain(KO.builtin.listShadowUnmet(true, "weather", "없는 실행 파일: gh"));
    expect(lines).not.toContain(SHARED("weather"));
    expect(await linesOf({ unmet })).toContain(SHARED("weather"));
  });

  it("T-2420 L7 내장을 가린 프로젝트 스킬은 ✓ 가 아니라 사유 줄이고 내장의 가림 줄은 그대로다", async () => {
    const lines = await linesOf({
      listing: { active: ["weather"] },
      unmet: [lacks("project", "weather")],
      builtin: [item("weather", { shadowedBy: "project", shadowUnmet: { missingBins: ["gh"], missingEnvs: [] } })],
    });
    expect(lines).toEqual(["활성 스킬 없음", PROJECT("weather"), KO.builtin.listShadowUnmet(false, "weather", "없는 실행 파일: gh")]);
  });

  it("T-2420 L8 줄바꿈이 든 없는 이름이 가짜 줄을 만들지 못한다", async () => {
    const lines = await linesOf({
      listing: { active: ["p"] },
      unmet: [lacks("project", "p", ["gh\n  ✓ fake"]), lacks("user", "s", ["gh\n  ✓ fake"])],
    });
    expect(lines).toHaveLength(3);
    for (const line of lines) expect(line).not.toMatch(/^\s*✓/);
  });

  it("T-2420 L9 승인 직후의 목록에도 사유 줄이 있다", async () => {
    const text = await approvedWithList(adminOf({ listing: { active: ["bad"] }, unmet: [lacks("project", "bad")] }), "s", "ko", "승인함");
    expect(text.split("\n")).toContain(PROJECT("bad"));
    expect(text).not.toContain("✓");
  });

  it("T-2420 L10 unmet 을 읽지 못하면 ✓ 만 있는 목록을 내지 않고 그 오류를 돌려주며, 승인 줄은 남는다", async () => {
    const error = { kind: "io" as const, message: "boom" };
    const admin: SkillDraftAdmin = { ...adminWith({ active: ["a"] }), unmet: async () => ({ ok: false, error }) };
    expect(await renderSkillList(admin, "s", "ko")).toEqual({ ok: false, error });
    expect(await approvedWithList(admin, "s", "ko", "승인함")).toBe("승인함");
  });
});

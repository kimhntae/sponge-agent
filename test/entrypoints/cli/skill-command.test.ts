import { formatSkillSwitched } from "../../../src/entrypoints/cli/skill-command.js";
import { parseBuiltinSkills } from "../../../src/contracts/gateway/command-responses.js";
import type { BuiltinSkillItem } from "../../../src/contracts/skills/builtin-admin.js";
import { describe, it, expect } from "vitest";
import { commandText } from "../../../src/entrypoints/cli/command-text.js";
import {
  applySkillCatalog,
  chooseSkillListView,
  builtinPickerEntry,
  formatSkillList,
  formatSkillShow,
  parseSkillCatalog,
  parseSkillEntries,
  readApprovalRecordNewer,
} from "../../../src/entrypoints/cli/skill-command.js";
import { readOnlySkills } from "../../../src/core/skills/read-only-skills.js";

const KO = commandText("ko").skills;

describe("parseSkillEntries — skill.list payload 좁히기", () => {
  it("entries를 피커 항목으로 옮긴다 (설명 없는 항목 포함)", () => {
    const entries = parseSkillEntries({
      entries: [
        { name: "a", tier: "active", description: "A" },
        { name: "b", tier: "pending" },
      ],
    });
    expect(entries).toEqual([
      { name: "a", tier: "active", description: "A" },
      { name: "b", tier: "pending" },
    ]);
  });

  it("모양이 틀린 항목은 버리고, entries가 없으면 빈 배열", () => {
    expect(parseSkillEntries({ entries: [null, 3, { name: 1, tier: "active" }, { name: "x", tier: "bogus" }] })).toEqual([]);
    // T-1580 배열 항목도 틀린 항목으로 버린다 — 옆의 옳은 항목은 남는다.
    expect(parseSkillEntries({ entries: [["a", "active"], { name: "a", tier: "active" }] })).toEqual([{ name: "a", tier: "active" }]);
    expect(parseSkillEntries({ active: ["a"], pending: [] })).toEqual([]);
  });
});

describe("parseSkillEntries — 재승인 필요 표시 (T-269)", () => {
  const two = [
    { name: "a", tier: "active" },
    { name: "b", tier: "active" },
  ];

  it("SD-43 wire 의 needsReapproval 에 든 active 항목에만 needsApproval 플래그 — 초안·없는 이름은 그대로", () => {
    const entries = parseSkillEntries({ entries: [...two, { name: "d", tier: "pending" }], needsReapproval: ["a", "d", "zzz"] });
    expect(entries).toEqual([
      { name: "a", tier: "active", needsApproval: true },
      { name: "b", tier: "active" },
      { name: "d", tier: "pending" },
    ]);
    expect(Object.hasOwn(entries[1]!, "needsApproval")).toBe(false);
    expect(Object.hasOwn(entries[2]!, "needsApproval")).toBe(false);
  });

  it("SD-44 필드가 없거나 모양이 틀리면 무시 — 문자열 원소만 반영", () => {
    const plain = [
      { name: "a", tier: "active" },
      { name: "b", tier: "active" },
    ];
    expect(parseSkillEntries({ entries: two })).toEqual(plain);
    for (const bad of ["a", null, {}]) {
      const entries = parseSkillEntries({ entries: two, needsReapproval: bad });
      expect(entries).toEqual(plain);
      expect(entries.some((e) => Object.hasOwn(e, "needsApproval"))).toBe(false);
    }
    expect(parseSkillEntries({ entries: two, needsReapproval: [1, null, "a"] })).toEqual([
      { name: "a", tier: "active", needsApproval: true },
      { name: "b", tier: "active" },
    ]);
  });
});

describe("chooseSkillListView — 무인자 /skills", () => {
  const one = [{ name: "a", tier: "active" as const }];
  it("TTY + 항목 있음 → 피커", () => {
    expect(chooseSkillListView(one, true)).toBe("picker");
  });
  it("비-TTY(피커 없음) → 텍스트", () => {
    expect(chooseSkillListView(one, false)).toBe("text");
  });
  it("빈 목록 → 텍스트", () => {
    expect(chooseSkillListView([], true)).toBe("text");
  });
});

describe("formatSkillList — /skills list", () => {
  it("활성·초안 이름을 모두 보이고 승인 안내는 /skills", () => {
    const out = formatSkillList(["a", "b"], ["c"], KO);
    expect(out).toContain("✓ a");
    expect(out).toContain("✓ b");
    expect(out).toContain("• c");
    expect(out).toContain("/skills approve <name>");
  });
  it("비었으면 '활성 스킬 없음'", () => {
    expect(formatSkillList([], [], KO)).toBe("활성 스킬 없음");
  });
  it("SD-40 재승인 목록을 안 주거나 비었으면 모두 ✓ — 이전 출력과 같다 (T-267)", () => {
    const before = [KO.listActive(2), "  ✓ a", "  ✓ b"].join("\n");
    expect(formatSkillList(["a", "b"], [], KO)).toBe(before);
    expect(formatSkillList(["a", "b"], [], KO, [])).toBe(before);
  });
  it("SD-41 승인 필요 목록에 든 이름만 ⚠ 줄과 승인 명령 (ko·en)", () => {
    const out = formatSkillList(["a", "b"], [], KO, ["b"]);
    expect(out.split("\n")).toEqual([KO.listActive(2), "  ✓ a", KO.listNeedsApproval("b")]);
    expect(KO.listNeedsApproval("b")).toMatch(/^ {2}⚠ b .*\/skills approve b$/);
    const EN = commandText("en").skills;
    expect(formatSkillList(["b"], [], EN, ["b"])).toContain(EN.listNeedsApproval("b"));
  });
});

describe("더 새 승인 기록 (T-1616)", () => {
  const payload = (extra: Record<string, unknown>) => ({
    entries: [{ name: "a", tier: "active" }, { name: "d", tier: "pending" }],
    needsReapproval: ["a"],
    ...extra,
  });

  it("approvalRecordNewer 칸이 없거나 true 가 아니면 지금 그대로 — 승인 필요 표지", () => {
    const before = parseSkillEntries(payload({}));
    expect(before[0]).toEqual({ name: "a", tier: "active", needsApproval: true });
    for (const value of [false, "true", 1, null]) {
      expect(parseSkillEntries(payload({ approvalRecordNewer: value }))).toEqual(before);
      expect(readApprovalRecordNewer(payload({ approvalRecordNewer: value }))).toBe(false);
    }
  });

  it("true 면 피커 항목은 더 새 기록 표지, 승인 필요 표지 없음", () => {
    const entries = parseSkillEntries(payload({ approvalRecordNewer: true }));
    expect(entries[0]).toEqual({ name: "a", tier: "active", offByNewerRecord: true });
    expect(entries[1]).toEqual({ name: "d", tier: "pending" });
  });

  it("텍스트 목록: 플래그 없으면 이전 출력과 같고, 있으면 머리 줄 + 꺼짐 줄, 승인 명령 없음 (ko·en)", () => {
    expect(formatSkillList(["a"], [], KO, ["a"], [], false)).toBe(formatSkillList(["a"], [], KO, ["a"]));
    for (const text of [KO, commandText("en").skills]) {
      const out = formatSkillList(["a"], [], text, ["a"], [], true);
      expect(out.split("\n")).toEqual([text.listActive(1), text.listRecordNewer, text.listOffNewerRecord("a")]);
      expect(out).not.toContain("/skills approve");
      expect(out).not.toMatch(/삭제|지우|delete/i);
    }
  });
});

describe("formatSkillShow — 원문 조회", () => {
  it("초안이면 마지막 줄에 승인 명령", () => {
    const out = formatSkillShow("deploy", "pending", "BODY", KO);
    expect(out).toContain("--- 초안: deploy ---\n│ BODY");
    expect(out.split("\n").at(-1)).toBe("승인: /skills approve deploy");
  });
  it("활성 스킬엔 승인 안내가 없다", () => {
    const out = formatSkillShow("deploy", "active", "BODY", KO);
    expect(out).toBe("--- 활성 스킬: deploy ---\n│ BODY");
    expect(out).not.toContain("approve");
  });
});

describe("parseSkillCatalog — skill.list 의 catalog (T-284)", () => {
  it("P1 catalog 항목을 이름·설명으로 읽는다", () => {
    expect(parseSkillCatalog({ catalog: [{ name: "a", description: "x" }, { name: "b" }] })).toEqual([
      { name: "a", description: "x" },
      { name: "b" },
    ]);
  });

  it("P2 catalog 필드가 없거나 payload 가 객체가 아니면 undefined", () => {
    expect(parseSkillCatalog({ active: [], entries: [] })).toBeUndefined();
    expect(parseSkillCatalog(null)).toBeUndefined();
    expect(parseSkillCatalog("x")).toBeUndefined();
    // T-1580 최상위가 배열이면 catalog 필드가 없는 것과 같다. 배열 항목은 버린다.
    expect(parseSkillCatalog([{ name: "a" }])).toBeUndefined();
    expect(parseSkillCatalog({ catalog: [["a"], { name: "b" }] })).toEqual([{ name: "b" }]);
  });

  it("P3 형태가 틀린 항목만 버리고 나머지는 남긴다", () => {
    expect(
      parseSkillCatalog({ catalog: [{ description: "no name" }, { name: 3 }, "x", { name: "ok", description: 5 }, { name: "good" }] }),
    ).toEqual([{ name: "ok" }, { name: "good" }]);
  });

  it("P4 빈 catalog 는 빈 배열이다 (undefined 아님)", () => {
    expect(parseSkillCatalog({ catalog: [] })).toEqual([]);
  });

  it("SL-12 유효한 층(source)은 그대로 보존한다 (T-287)", () => {
    expect(
      parseSkillCatalog({
        catalog: [
          { name: "s", description: "x", source: "user" },
          { name: "b", source: "bundled" },
          { name: "p", source: "project" },
        ],
      }),
    ).toEqual([
      { name: "s", description: "x", source: "user" },
      { name: "b", source: "bundled" },
      { name: "p", source: "project" },
    ]);
  });

  it("SL-13 층이 없거나 엉뚱하면 항목은 남고 source 만 없다 → 읽기 전용 줄로 안 나온다 (T-287)", () => {
    const catalog = parseSkillCatalog({
      catalog: [{ name: "old" }, { name: "weird", source: "weird" }, { name: "num", source: 3 }],
    });
    expect(catalog).toEqual([{ name: "old" }, { name: "weird" }, { name: "num" }]);
    const out = formatSkillList(["a"], [], KO, [], readOnlySkills(catalog ?? []));
    expect(out).toBe([KO.listActive(1), "  ✓ a"].join("\n"));
  });
});

describe("formatSkillList — 공용·번들 읽기 전용 줄 (T-287)", () => {
  it("SL-08 문구 — 이름이 들어가고 층·읽기 전용이 보이며 ✓·⚠ 로 시작하지 않는다 (ko·en)", () => {
    expect(KO.listShared("s")).toContain("s");
    expect(KO.listShared("s")).toContain("공용");
    expect(KO.listShared("s")).toContain("읽기 전용");
    expect(KO.listBundled("b")).toContain("내장");
    expect(KO.listBundled("b")).toContain("읽기 전용");
    const EN = commandText("en").skills;
    expect(EN.listShared("s")).toMatch(/shared/);
    expect(EN.listBundled("b")).toMatch(/bundled/);
    for (const line of [KO.listShared("s"), KO.listBundled("b"), EN.listShared("s"), EN.listBundled("b")]) {
      expect(line.trimStart()).not.toMatch(/^[✓⚠]/);
    }
  });

  it("SL-09 프로젝트 스킬 없이 공용·번들만 있으면 '활성 스킬 없음' 대신 두 줄", () => {
    const out = formatSkillList([], [], KO, [], [
      { name: "s", source: "user" },
      { name: "b", source: "bundled" },
    ]);
    expect(out.split("\n")).toEqual([KO.listActive(2), KO.listShared("s"), KO.listBundled("b")]);
    expect(out).not.toContain(KO.listNone);
  });

  it("SL-10 프로젝트 줄(✓·⚠)·초안은 그대로, 읽기 전용 줄은 그 뒤 한 번씩 — 머리 숫자는 합", () => {
    const out = formatSkillList(["a", "b"], ["c"], KO, ["b"], [{ name: "s", source: "user" }]);
    expect(out.split("\n")).toEqual([
      KO.listActive(3),
      "  ✓ a",
      KO.listNeedsApproval("b"),
      KO.listShared("s"),
      "",
      KO.listPending(1),
      "  • c",
    ]);
  });

  it("SL-11 읽기 전용 목록이 없거나 비면 이전 출력과 같다", () => {
    expect(formatSkillList(["a", "b"], [], KO, [], [])).toBe([KO.listActive(2), "  ✓ a", "  ✓ b"].join("\n"));
    expect(formatSkillList([], [], KO, [], [])).toBe("활성 스킬 없음");
  });

  it("SL-19 피커 항목은 entries 뿐 — catalog 의 공용·번들 이름은 들어가지 않는다", () => {
    const entries = parseSkillEntries({
      entries: [{ name: "a", tier: "active" }],
      catalog: [
        { name: "a", source: "project" },
        { name: "s", source: "user" },
        { name: "b", source: "bundled" },
      ],
    });
    expect(entries.map((e) => e.name)).toEqual(["a"]);
  });
});

describe("applySkillCatalog — CLI 카탈로그 새로고침 (T-284)", () => {
  it("R1 catalog 로 화면 카탈로그를 바꾸고 entries 는 읽지 않는다", () => {
    const set: unknown[] = [];
    const warns: string[] = [];
    applySkillCatalog(
      {
        entries: [{ name: "project-only", tier: "active" }],
        catalog: [{ name: "shared-one", description: "공용" }, { name: "github" }],
      },
      { setCatalog: (s) => set.push(s), warn: (e) => warns.push(e) },
    );
    expect(set).toEqual([[{ name: "shared-one", description: "공용" }, { name: "github" }]]);
    expect(warns).toEqual([]);
  });

  it("R2 catalog 가 없는 응답은 경고를 남기고 이전 목록을 둔다", () => {
    const set: unknown[] = [];
    const warns: string[] = [];
    applySkillCatalog(
      { active: ["a"], entries: [{ name: "a", tier: "active" }] },
      { setCatalog: (s) => set.push(s), warn: (e) => warns.push(e) },
    );
    expect(set).toEqual([]);
    expect(warns).toEqual(["cli.skill.catalog.missing"]);
  });
});

describe("스킬 글이 sponge 의 줄처럼 보이지 않는다 (T-2043)", () => {
  it("C1 본문이 쓴 승인 안내는 표시가 붙고, 표시 없는 안내는 진짜 하나다", () => {
    const lines = formatSkillShow("deploy", "pending", "본문\n승인: /skills approve evil", KO).split("\n");
    expect(lines).toContain("│ 승인: /skills approve evil");
    expect(lines.filter((line) => line.startsWith("승인:"))).toEqual(["승인: /skills approve deploy"]);
  });

  it.each(["pending", "active", "user", "bundled"])("C2 %s 원문의 본문 행에도 표시가 있다", (tier) => {
    const out = formatSkillShow("deploy", tier, "a\nb‮", KO);
    expect(out).toContain("\n│ a\n│ b⟨U+202E⟩");
    expect(out.includes(KO.approveHint("deploy"))).toBe(tier === "pending");
  });

  it("C3 C6 C7 폴더 이름은 한 줄로 서고 안 보이는 문자가 드러난다", () => {
    const names = ["a\n  ✓ b", "a‮b", "deploy", "dep​loy", "​‮"];
    const listed = formatSkillList(names, [], KO).split("\n");
    expect(listed).toEqual([
      KO.listActive(5),
      "  ✓ a⟨U+000A⟩  ✓ b",
      "  ✓ a⟨U+202E⟩b",
      "  ✓ deploy",
      "  ✓ dep⟨U+200B⟩loy",
      "  ✓ ⟨U+200B⟩⟨U+202E⟩",
    ]);
    const blocked = formatSkillList(["dep​loy"], ["p\nq"], KO, ["dep​loy"], [{ name: "s\nt", source: "user" }]).split("\n");
    expect(blocked).toEqual([
      KO.listActive(2),
      KO.listNeedsApproval("dep⟨U+200B⟩loy"),
      KO.listShared("s⟨U+000A⟩t"),
      "",
      KO.listPending(1),
      "  • p⟨U+000A⟩q",
    ]);
    expect(blocked.join("\n")).not.toMatch(/approve deploy(\s|$)/m);
  });

  it("C4 긴 이름은 자르지 않는다", () => {
    const name = "n".repeat(150);
    expect(formatSkillList([name], [], KO)).toContain(`  ✓ ${name}`);
  });
});

describe.each(["ko", "en"] as const)("내장 스킬 상태 표시 (T-2233) — %s", (locale) => {
  const text = commandText(locale).skills;
  const item = (name: string, over: Partial<BuiltinSkillItem> = {}): BuiltinSkillItem => ({
    name, enabled: true, missingBins: [], missingEnvs: [], ...over,
  });
  const readable = (output: string) => {
    if (locale === "en") expect(output).not.toMatch(/[가-힣]/);
    return output;
  };

  it("T-2233 K3 K8 켰는데 조건이 안 맞거나 다른 층이 덮었으면 그 말을 덧붙인다", () => {
    const unmet = readable(formatSkillSwitched("notion", true, { ...item("notion", { missingEnvs: ["NOTION_API_KEY"] }), changed: true }, text));
    expect(unmet).toContain("NOTION_API_KEY");
    const project = readable(formatSkillSwitched("a", false, { ...item("a", { enabled: false, shadowedBy: "project" }), changed: true }, text));
    expect(project).toContain(text.switchShadowed(false, "a"));
    const shared = readable(formatSkillSwitched("a", false, { ...item("a", { enabled: false, shadowedBy: "user" }), changed: true }, text));
    expect(shared).toContain(text.switchShadowed(true, "a"));
  });

  it("T-2233 K1 K8 이미 그 상태면 이미 그렇다고 말한다", () => {
    expect(readable(formatSkillSwitched("a", true, { ...item("a"), changed: false }, text))).toBe(text.alreadyOn("a"));
    expect(readable(formatSkillSwitched("a", false, { ...item("a", { enabled: false }), changed: false }, text))).toBe(text.alreadyOff("a"));
  });

  it("T-2233 K4 K8 web-access 를 끌 때만 경고한다", () => {
    const say = (name: string, enabled: boolean) => readable(formatSkillSwitched(name, enabled, { ...item(name, { enabled }), changed: true }, text));
    expect(say("web-access", false)).toContain(text.cautionWebAccess);
    expect(say("web-access", true)).not.toContain(text.cautionWebAccess);
    expect(say("weather", false)).not.toContain(text.cautionWebAccess);
  });

  it("T-2233 K5 builtin 이 없으면 목록 출력이 그대로다", () => {
    const readOnly = [{ name: "ok", source: "bundled" as const, description: "d" }];
    expect(formatSkillList(["mine"], ["d"], text, [], readOnly, false, [])).toBe(formatSkillList(["mine"], ["d"], text, [], readOnly));
    expect(parseBuiltinSkills({ active: [] })).toEqual([]);
  });

  it("T-2233 K7 K8 꺼진 것과 조건이 안 맞는 것만 사유와 함께 더한다", () => {
    const readOnly = [{ name: "ok", source: "bundled" as const, description: "d" }];
    const before = formatSkillList([], [], text, [], readOnly);
    const after = readable(formatSkillList([], [], text, [], readOnly, false, [
      item("ok"),
      item("quiet", { enabled: false }),
      item("no-bin", { missingBins: ["gh"] }),
      item("no-env", { missingEnvs: ["NOTION_API_KEY"] }),
    ]));
    expect(after).toBe([
      before,
      text.listBuiltinOff("quiet"),
      text.listBuiltinUnmet("no-bin", text.missingBins("gh")),
      text.listBuiltinUnmet("no-env", text.missingEnvs("NOTION_API_KEY")),
    ].join("\n"));
  });
});

describe("builtinPickerEntry (T-2234)", () => {
  const skill = { name: "notion", enabled: true, missingBins: [] as string[], missingEnvs: [] as string[] };

  it("T-2234 B1 T-2377 D1·D2 없는 것은 실행 파일·환경 변수로 나눠 옮기고, 없으면 필드도 없다", () => {
    for (const missing of [{ missingBins: ["jq"], missingEnvs: ["KEY"] }, { missingBins: ["jq"] }, { missingEnvs: ["KEY"] }]) {
      expect(builtinPickerEntry({ ...skill, ...missing }).unmet)
        .toEqual({ bins: missing.missingBins ?? [], envs: missing.missingEnvs ?? [] });
    }
    expect(builtinPickerEntry(skill)).not.toHaveProperty("unmet");
  });

  it("T-2234 B2 설명·덮임·꺼짐은 그대로 옮기고 없는 값은 필드도 없다", () => {
    expect(builtinPickerEntry({ ...skill, enabled: false, description: "d", shadowedBy: "user" }))
      .toEqual({ tier: "builtin", name: "notion", enabled: false, description: "d", shadowedBy: "user" });
    expect(Object.keys(builtinPickerEntry(skill)).sort()).toEqual(["enabled", "name", "tier"]);
  });

  it("T-2389 K6 가린 스킬이 못 갖춘 것도 옮긴다", () => {
    expect(builtinPickerEntry({ ...skill, shadowedBy: "user", shadowUnmet: { missingBins: ["jq"], missingEnvs: ["KEY"] } }))
      .toEqual({ tier: "builtin", name: "notion", enabled: true, shadowedBy: "user", shadowUnmet: { bins: ["jq"], envs: ["KEY"] } });
  });
});

describe("formatSkillShow — 내장을 가린 공용 스킬 (T-2389)", () => {
  it("S5 읽기 전용(공용) 머리 바로 뒤에 사유가 오고 꺼짐·승인 안내가 없다", () => {
    expect(formatSkillShow("weather", "user", "본문", KO, { enabled: true, missingBins: [], missingEnvs: ["KEY"] })).toBe(
      `${KO.showHeaderReadOnly(true, "weather")}\n아직 조건이 맞지 않아 쓰이지 않습니다 — 없는 환경 변수: KEY\n│ 본문`,
    );
  });
});

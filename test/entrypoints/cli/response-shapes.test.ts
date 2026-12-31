/**
 * T-1242 RD-0 — 응답 읽기를 contracts 리더로 옮기기 전후로 같은 화면이 나오는지 고정하는 특성 테스트.
 * 깨진 모양(필드 없음·틀린 타입·빈 문자열)의 응답을 호출부에 먹이고 화면 문구·전환·보낸 메시지를 본다.
 * 이 파일의 기대값은 리더 도입 커밋에서 바뀌지 않는다.
 */
import { describe, expect, it, vi } from "vitest";
import { createSessionCommandHandlers, type SessionCommandRequest } from "../../../src/entrypoints/cli/session-commands.js";
import { createOwnerCommandHandlers, type OwnerCommandRequest } from "../../../src/entrypoints/cli/owner-commands.js";
import { createSkillDraftApproval } from "../../../src/entrypoints/cli/skill-draft-approval.js";
import { commandText } from "../../../src/entrypoints/cli/command-text.js";
import { ownerCommandText } from "../../../src/core/commands/owner-command-text.js";
import type { ProjectPrompt } from "../../../src/adapters/channels/cli/components/repl-reducer.js";

const T = commandText("ko");
const O = ownerCommandText("ko");
const KEY = "project:alpha:cli:main";

function skills(reply: (method: string) => Record<string, unknown>) {
  const shown: string[] = [];
  const request = vi.fn<SessionCommandRequest>(async (method) => reply(method));
  const handlers = createSessionCommandHandlers({
    locale: "ko",
    request,
    show: (text) => shown.push(text),
    sessionKey: () => KEY,
    requestSkillNew: () => true,
    refreshSkillCatalog: () => {},
    resumeSession: async () => ({ ok: false, reason: "not_found" }),
  });
  return { handlers, shown };
}

function owner(reply: (method: string) => Record<string, unknown>) {
  const shown: string[] = [];
  const switched: Array<[string, string | undefined]> = [];
  const sent: Array<[string, string]> = [];
  const request = vi.fn<OwnerCommandRequest>(async (method) => reply(method));
  const handlers = createOwnerCommandHandlers({
    locale: "ko",
    request,
    show: (text) => shown.push(text),
    sessionKey: () => KEY,
    switchSession: async (key, notice) => {
      switched.push([key, notice]);
      return true;
    },
    sendMessage: (message, key) => {
      sent.push([message, key]);
      return true;
    },
    setBypass: () => {},
    bypassUnreadable: "UNREADABLE",
  });
  return { handlers, shown, switched, sent };
}

describe("RD-0 /skills show — tier·content 의 깨진 모양", () => {
  it.each<[string, Record<string, unknown>, string]>([
    ["tier 숫자 → 초안으로", { tier: 3, content: "body" }, `${T.skills.showHeader(true, "x")}\n│ body\n\n${T.skills.approveHint("x")}`],
    ["content 없음 → 빈 본문", { tier: "active" }, `${T.skills.showHeader(false, "x")}\n`],
    ["content 숫자 → 문자열로", { tier: "active", content: 5 }, `${T.skills.showHeader(false, "x")}\n│ 5`],
    ["content null → 빈 본문", { tier: "user", content: null }, `${T.skills.showHeaderReadOnly(true, "x")}\n`],
  ])("%s", async (_name, payload, expected) => {
    const t = skills(() => payload);
    await t.handlers.skills("show x");
    expect(t.shown).toEqual([expected]);
  });
});

describe("T-2388 /skills show — 쓰이지 않는 내장", () => {
  const notice = "지금 쓰이지 않습니다 — 꺼져 있습니다. 켜기: /skills on x";
  const header = T.skills.showHeaderReadOnly(false, "x");
  it.each<[string, unknown, string]>([
    ["C1 안내 줄", { enabled: false, missingBins: [], missingEnvs: [] }, `${header}\n${notice}\n│ b`],
    ["C3 깨진 unused → 종전 화면", { enabled: "no" }, `${header}\n│ b`],
  ])("%s", async (_name, unused, expected) => {
    const t = skills(() => ({ tier: "bundled", content: "b", unused }));
    await t.handlers.skills("show x");
    expect(t.shown).toEqual([expected]);
  });
});

describe("RD-0 /skills approve --user — userPromoted·userPromotionError 의 깨진 모양", () => {
  const listed = { active: [], pending: [] };
  it.each<[string, Record<string, unknown>, string]>([
    ["userPromoted 1 → 승격됨", { userPromoted: 1 }, T.skills.promotedToUser],
    ["userPromoted 0·오류 없음 → 대체 문구", { userPromoted: 0 }, T.skills.promotionFailed(T.skills.unknownError)],
    ["오류 숫자 → 문자열로", { userPromotionError: 42 }, T.skills.promotionFailed("42")],
    ["오류 문자열 그대로", { userPromotionError: "디스크" }, T.skills.promotionFailed("디스크")],
  ])("%s", async (_name, payload, expectedTail) => {
    const t = skills((method) => (method === "skill.approve" ? payload : listed));
    await t.handlers.skills("approve x --user");
    expect(t.shown).toHaveLength(1);
    expect(t.shown[0]!.startsWith(T.skills.activated("x") + expectedTail)).toBe(true);
  });
});

describe("RD-0 /skills restore — skillName 의 깨진 모양", () => {
  it.each<[string, Record<string, unknown>, string]>([
    ["이름 문자열", { skillName: "real" }, T.skills.restored("real")],
    ["이름 없음 → 입력한 이름", {}, T.skills.restored("x")],
    ["이름 null → 입력한 이름", { skillName: null }, T.skills.restored("x")],
  ])("%s", async (_name, payload, expected) => {
    const t = skills(() => payload);
    await t.handlers.skills("restore x");
    expect(t.shown).toEqual([expected]);
  });
});

describe("RD-0 /project use·new — sessionKey·kickoff·text 의 깨진 모양", () => {
  it("use: 빈 sessionKey → 전환 없이 text", async () => {
    const t = owner(() => ({ sessionKey: "", text: "안내" }));
    await t.handlers.project("use beta");
    expect(t.switched).toEqual([]);
    expect(t.shown).toEqual(["안내"]);
  });
  it("use: sessionKey 숫자·text 숫자 → 전환 없이 빈 줄", async () => {
    const t = owner(() => ({ sessionKey: 7, text: 3 }));
    await t.handlers.project("use beta");
    expect(t.switched).toEqual([]);
    expect(t.shown).toEqual([""]);
  });
  it("use: 정상 → 전환과 text", async () => {
    const t = owner(() => ({ sessionKey: "project:beta:cli:main", text: "옮김" }));
    await t.handlers.project("use beta");
    await Promise.resolve();
    expect(t.switched).toEqual([["project:beta:cli:main", "옮김"]]);
  });
  it("new: kickoff 숫자·text 없음 → 전환만, 첫 메시지 없음", async () => {
    const t = owner(() => ({ sessionKey: "project:gamma:cli:main", kickoff: 3 }));
    await t.handlers.project("new gamma");
    expect(t.switched).toEqual([["project:gamma:cli:main", ""]]);
    expect(t.sent).toEqual([]);
    expect(t.shown).toEqual([]);
  });
  it("new: 빈 kickoff → 첫 메시지 없음 / 정상 kickoff → 안내 뒤 전송", async () => {
    const empty = owner(() => ({ sessionKey: "project:gamma:cli:main", kickoff: "" }));
    await empty.handlers.project("new gamma");
    expect(empty.sent).toEqual([]);
    const ok = owner(() => ({ sessionKey: "project:gamma:cli:main", kickoff: "시작", text: "만듦" }));
    await ok.handlers.project("new gamma");
    expect(ok.shown).toEqual([O.project.drafting]);
    expect(ok.sent).toEqual([["시작", "project:gamma:cli:main"]]);
  });
  it("new: sessionKey 없음 → 전환 없이 text", async () => {
    const t = owner(() => ({ text: "만들었지만 전환 못 함" }));
    await t.handlers.project("new gamma");
    expect(t.switched).toEqual([]);
    expect(t.shown).toEqual(["만들었지만 전환 못 함"]);
  });
});

describe("RD-0 초안 승인 창 — skill.show 의 깨진 모양", () => {
  async function ask(payload: Record<string, unknown>): Promise<ProjectPrompt[]> {
    const prompts: ProjectPrompt[] = [];
    const approval = createSkillDraftApproval({
      request: async () => payload,
      sessionKey: () => KEY,
      showPrompt: (prompt) => prompts.push(prompt),
      approve: async () => {},
      show: () => {},
      text: T.skills,
    });
    await approval.runEnded(["d"]);
    return prompts;
  }
  it("tier 없음·숫자 → 묻지 않는다", async () => {
    expect(await ask({ content: "x" })).toEqual([]);
    expect(await ask({ tier: 1, content: "x" })).toEqual([]);
  });
  it("content 없음·숫자 → 빈 줄·문자열", async () => {
    const [none] = await ask({ tier: "pending" });
    expect(none?.kind === "skill-draft" ? none.question.lines : undefined).toEqual([""]);
    const [num] = await ask({ tier: "pending", content: 12 });
    expect(num?.kind === "skill-draft" ? num.question.lines : undefined).toEqual(["│ 12"]);
  });
});

describe("/skills show — 조건을 못 채운 스킬 (T-2420)", () => {
  it.each(["active", "user"] as const)("T-2420 C1·C2 머리 바로 뒤에 사유가 오고 원문이 흉내 낸 줄에는 표시가 붙는다 (%s)", async (tier) => {
    const notice = "아직 조건이 맞지 않아 쓰이지 않습니다 — 없는 실행 파일: gh";
    const t = skills(() => ({ tier, content: notice, unused: { enabled: true, missingBins: ["gh"], missingEnvs: [] } }));
    await t.handlers.skills("show s");
    const header = tier === "user" ? T.skills.showHeaderReadOnly(true, "s") : T.skills.showHeader(false, "s");
    expect(t.shown).toEqual([`${header}\n${notice}\n│ ${notice}`]);
  });
});

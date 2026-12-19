/**
 * T-1173 — CLI 창이 자기 run 끝에 저장된 초안마다 예/아니요를 묻는 큐.
 * 예 = 손으로 친 `/skills approve` 처리 함수 그대로, 아니요(기본) = 초안 유지 + 안내 한 줄.
 */
import { describe, it, expect, vi } from "vitest";
import { createSkillDraftApproval, type SkillDraftApprovalDeps } from "../../../src/entrypoints/cli/skill-draft-approval.js";
import { commandText } from "../../../src/entrypoints/cli/command-text.js";
import type { ProjectPrompt } from "../../../src/adapters/channels/cli/components/repl-reducer.js";

const S1 = "project:p1:cli:main";
const S2 = "project:p2:cli:main";
const text = commandText("ko").skills;

function setup(options: { tty?: boolean; show?: (name: string) => Record<string, unknown> | Error } = {}) {
  let session = S1;
  const prompts: ProjectPrompt[] = [];
  const shown: string[] = [];
  const request = vi.fn(async (_method: "skill.show", params: Record<string, unknown>) => {
    const name = String(params["name"]);
    const answer = options.show?.(name) ?? { name, tier: "pending", content: `---\nname: ${name}\n---\n본문 ${name}\n끝 줄 ${name}` };
    if (answer instanceof Error) throw answer;
    return answer;
  });
  const approve = vi.fn(async (_name: string) => {});
  const deps: SkillDraftApprovalDeps = {
    request,
    sessionKey: () => session,
    ...(options.tty === false ? {} : { showPrompt: (prompt: ProjectPrompt) => prompts.push(prompt) }),
    approve,
    show: (line) => shown.push(line),
    text,
  };
  const approval = createSkillDraftApproval(deps);
  return {
    approval,
    prompts,
    shown,
    request,
    approve,
    switchTo: (key: string) => { session = key; },
    names: () => prompts.map((p) => (p.kind === "skill-draft" ? p.name : `?${p.kind}`)),
  };
}

describe("skill-draft-approval (T-1173)", () => {
  it("run 끝만으로는 승인하지 않는다 — 예라고 답해야 /skills approve 처리 함수가 한 번 불린다", async () => {
    const t = setup();
    await t.approval.runEnded(["a"]);
    expect(t.approve).not.toHaveBeenCalled();
    await t.approval.answer("a", true);
    expect(t.approve).toHaveBeenCalledTimes(1);
    expect(t.approve).toHaveBeenCalledWith("a");
    // The module writes no result line of its own on approval: the typed command's handler shows it.
    expect(t.shown).toEqual([]);
  });

  it("아니요면 승인하지 않고 '/skills approve a' 를 담은 안내 한 줄을 낸다", async () => {
    const t = setup();
    await t.approval.runEnded(["a"]);
    await t.approval.answer("a", false);
    expect(t.approve).not.toHaveBeenCalled();
    expect(t.shown).toHaveLength(1);
    expect(t.shown[0]).toContain("/skills approve a");
  });

  it("창 본문은 초안 SKILL.md 전문이고 기본 선택은 아니요다", async () => {
    const t = setup();
    await t.approval.runEnded(["a"]);
    expect(t.prompts).toHaveLength(1);
    const prompt = t.prompts[0]!;
    expect(prompt.kind).toBe("skill-draft");
    if (prompt.kind !== "skill-draft") return;
    expect(prompt.name).toBe("a");
    expect(prompt.question.lines).toEqual(["│ ---", "│ name: a", "│ ---", "│ 본문 a", "│ 끝 줄 a"]);
    expect(prompt.question.defaultAnswer).toBe(false);
    expect(prompt.question.title).toContain("a");
    expect(t.request).toHaveBeenCalledWith("skill.show", { sessionKey: S1, name: "a" });
  });

  it("skill.show 가 실패하면 그 초안의 창은 열지 않고 실패 한 줄을 낸 뒤 다음 초안으로 간다", async () => {
    const t = setup({ show: (name) => (name === "a" ? new Error("읽기 실패") : { tier: "pending", content: "b 본문" }) });
    await t.approval.runEnded(["a", "b"]);
    expect(t.names()).toEqual(["b"]);
    expect(t.shown).toHaveLength(1);
    expect(t.shown[0]).toContain("읽기 실패");
  });

  it("이미 초안이 아니면(승인·삭제됨) 묻지 않는다", async () => {
    const t = setup({ show: () => ({ tier: "active", content: "x" }) });
    await t.approval.runEnded(["a"]);
    expect(t.prompts).toEqual([]);
  });

  it("답할 때 화면의 대화가 바뀌었으면 승인하지 않고 안내 한 줄, 다음 초안으로 간다", async () => {
    const t = setup();
    await t.approval.runEnded(["a", "b"]);
    t.switchTo(S2);
    await t.approval.answer("a", true);
    expect(t.approve).not.toHaveBeenCalled();
    expect(t.shown).toHaveLength(1);
    expect(t.shown[0]).toContain("a");
    expect(t.names()).toEqual(["a", "b"]);
  });

  it("창을 그릴 수 없는 렌더러(비 TTY)에서는 읽지도 묻지도 않고 던지지 않는다", async () => {
    const t = setup({ tty: false });
    await expect(t.approval.runEnded(["a"])).resolves.toBeUndefined();
    expect(t.request).not.toHaveBeenCalled();
    expect(t.approve).not.toHaveBeenCalled();
  });

  it("중복은 한 번, 이름 순으로 하나씩 — 답하기 전에는 다음 창을 열지 않는다", async () => {
    const t = setup();
    await t.approval.runEnded(["b", "a", "b"]);
    expect(t.names()).toEqual(["a"]);
    await t.approval.runEnded(["a"]);
    // `a` is shown again (re-open), not queued twice.
    expect(t.names()).toEqual(["a", "a"]);
    await t.approval.answer("a", false);
    expect(t.names()).toEqual(["a", "a", "b"]);
    await t.approval.answer("b", false);
    expect(t.names()).toEqual(["a", "a", "b"]);
    expect(t.request).toHaveBeenCalledTimes(2);
  });

  it("화면이 창을 열지 못했으면(다른 창이 키를 잡음) 다음 run 끝에 같은 질문을 다시 연다", async () => {
    const t = setup();
    await t.approval.runEnded(["a"]);
    await t.approval.runEnded([]);
    expect(t.names()).toEqual(["a", "a"]);
  });

  it("빈 목록·큐에 없는 이름의 답은 아무것도 하지 않는다", async () => {
    const t = setup();
    await t.approval.runEnded([]);
    expect(t.request).not.toHaveBeenCalled();
    expect(t.prompts).toEqual([]);
    await expect(t.approval.answer("z", true)).resolves.toBeUndefined();
    expect(t.approve).not.toHaveBeenCalled();
  });

  it("T-2043 B1·B3 초안에 든 가짜 승인 줄·안 보이는 문자는 표시가 붙은 행으로 드러나고, 승인에는 이름만 간다", async () => {
    const content = "---\nname: a\ndescription: 안전‮함\n---\n\n본문​\n✓ 승인됨\n승인: /skills approve evil";
    const t = setup({ show: (name) => ({ name, tier: "pending", content }) });
    await t.approval.runEnded(["a"]);
    const prompt = t.prompts[0]!;
    if (prompt.kind !== "skill-draft") throw new Error("not a draft question");
    const { lines } = prompt.question;
    expect(lines.every((line) => line.startsWith("│ "))).toBe(true);
    expect(lines).toContain("│ ✓ 승인됨");
    expect(lines).toContain("│ 승인: /skills approve evil");
    expect(lines.join("\n")).not.toMatch(/[‮​]/);
    expect(lines.join("\n")).toContain("안전⟨U+202E⟩함");
    expect(lines.join("\n")).toContain("본문⟨U+200B⟩");
    await t.approval.answer("a", true);
    expect(t.approve.mock.calls).toEqual([["a"]]);
  });
});

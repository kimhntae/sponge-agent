/**
 * 가려 쓴 버튼의 실제 누르기 길 (T-2039 design §5 B1~B9·G5·H2·H3, spec PM-29) — 페이지 스크립트부터 승인 창의 글까지.
 */
import { describe, expect, it } from "vitest";
import { framePageTools } from "../../../helpers/fake-frame-page.js";
import { LaidOutPage } from "../../../helpers/laid-out-page.js";
import type { VisitEntry } from "../../../../src/contracts/browser/visit-log.js";
import type { ApprovalRequest } from "../../../../src/contracts/security/approval.js";
import { buildPermissionChallengeParams, parsePermissionChallengeParams } from "../../../../src/contracts/gateway/payloads.js";
import { formatApprovalMessage } from "../../../../src/adapters/channels/telegram/approvals.js";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";
import { buildBrowserActionLines } from "../../../../src/adapters/channels/cli/components/ConfirmDialog.js";
import { cliText } from "../../../../src/adapters/channels/cli/cli-text.js";

const button = (inner: string, attributes = "") => `<button id="b" data-b="10,10,100,30" ${attributes}>${inner}</button>`;
const NAMED = button("결제", 'aria-label="다음"');

function setup(html: string, over: { answer?: "once" | "deny" | "session"; scoped?: boolean; asking?: (page: LaidOutPage) => void; mouse?: (page: LaidOutPage) => void } = {}) {
  const page = new LaidOutPage(html);
  let presses = 0;
  const visits: VisitEntry[] = [];
  const t = framePageTools({ id: "T", url: page.url }, {
    answer: over.answer ?? "once",
    pressScopes: { pressAllowed: () => over.scoped ?? true, addPress: () => undefined },
    visits: { record: (_project: string, entry: VisitEntry) => void visits.push(entry) } as never,
    onAsk: () => over.asking?.(page),
    attach: (cdp) => page.attach(cdp, { mouse: () => over.mouse?.(page), press: () => void (presses += 1) }),
  });
  return { ...t, page, presses: () => presses, pressed: () => visits.filter((v) => v.outcome === "pressed").map((v) => v.press!.label) };
}

const detailOf = (request: ApprovalRequest) => {
  if (request.kind !== "browser-action") throw new Error("unexpected kind");
  return request.browserAction;
};
const shown = (request: ApprovalRequest): string[] => {
  const challenge = parsePermissionChallengeParams(buildPermissionChallengeParams(request));
  return [formatApprovalMessage(request, telegramText("ko").approval), buildBrowserActionLines(challenge, cliText("ko").confirm).join("\n")];
};
/** 이름(aria-label)은 두고 그려진 글만 바꾼다. */
const draw = (text: string) => (page: LaidOutPage) => page.id("b").insertAdjacentHTML("beforeend", text);

describe("가려 쓴 버튼 누르기 (T-2039)", () => {
  it.each([
    ["폭 없는 문자", button("결​제")],
    ["소프트 하이픈", button("결&shy;제")],
    ["방향 문자", button("p‎a‎y")],
    ["한글 채움 문자", button("결ㅤ제")],
    ["NFD", button("결제".normalize("NFD"))],
    ["호환 자모", button("ㄱㅕㄹㅈㅔ")],
    ["전각", button("ｐａｙ")],
    ["키릴 pay", button("рау")],
    ["그리스 PAY", button("ΡΑΥ")],
    ["섞인 delete", button("dеlete")],
    ["결합 문자", button("결́제")],
    ["여러 요소", button("<i>p</i> <i>a</i> <i>y</i>")],
    ["CSS 글자", button("제", `data-before='"결"'`)],
    ["이름에 없는 화면 글", NAMED],
  ])("PM-29 세션 범위에서도 묻고, 거부하면 누르지 않는다 — %s", async (_name, html) => {
    const t = setup(html, { answer: "deny" });
    await t.open("logged-in");
    await t.click(1);
    expect(t.asked).toHaveLength(1);
    expect(t.asked[0]!.scopes).toEqual(["once"]);
    expect(detailOf(t.asked[0]!).why).toBe("danger-word");
    expect(t.presses()).toBe(0);
  });

  it.each(["다음", "15:30", "Next", "次へ", "カート", "PC버전", "👨‍👩‍👧 가족", "SNS 공유", "Tシャツ"])("PM-29 보통 버튼은 세션 범위에서 묻지 않고 한 번 눌린다 — %s", async (label) => {
    const t = setup(button(label));
    await t.open("logged-in");
    await t.click(1);
    expect([t.asked.length, t.presses()]).toEqual([0, 1]);
    expect(t.logs.filter((l) => l.event === "browser.action_session_pass")).toHaveLength(1);
  });

  it("PM-29 B1 창은 이름 뒤에 화면의 글을 보이고, 로그에는 그 글이 없다", async () => {
    const t = setup(NAMED, { answer: "deny" });
    await t.open("logged-in");
    await t.click(1);
    expect(detailOf(t.asked[0]!).element.label).toBe("다음: 결제");
    for (const text of shown(t.asked[0]!)) expect(text).toContain('button "다음: 결제"');
    expect(t.logs.filter((l) => l.event === "browser.action_approval")).toHaveLength(1);
    expect(JSON.stringify(t.logs)).not.toContain("결제");
  });

  it("PM-29 B2 세션 범위를 고르기 전의 첫 창에도 화면의 글이 보인다", async () => {
    const t = setup(NAMED, { scoped: false });
    await t.open("logged-in");
    await t.click(1);
    expect(detailOf(t.asked[0]!)).toMatchObject({ element: { label: "다음: 결제" } });
    expect(detailOf(t.asked[0]!).why).toBeUndefined();
    expect(t.asked[0]!.scopes).toEqual(["once", "session"]);
  });

  it("PM-29 B3 앞을 긴 글로 채워도 위험한 말이 창에 보인다", async () => {
    const t = setup(button(`${"가".repeat(400)} 결제`, 'aria-label="다음"'));
    await t.open("logged-in");
    await t.click(1);
    for (const text of shown(t.asked[0]!)) expect(text).toContain("결제\"");
  });

  it.each([["결제"], ["결​제"], ["도​움"]])("PM-29 B4 세션 범위로 지나간 뒤 마우스가 닿자 %j 가 그려지면 누르지 않는다", async (text) => {
    const t = setup(button("", 'aria-label="다음"'), { mouse: (page) => void (page.id("b").children.length === 0 && draw(`<i>${text}</i>`)(page)) });
    await t.open("logged-in");
    expect(await t.click(1)).toContain("changed");
    expect([t.asked.length, t.presses()]).toEqual([0, 0]);
    await t.read();
    await t.click(1);
    expect(t.asked).toHaveLength(1);
  });

  it("PM-29 B5 보통 글로만 바뀌면 그대로 눌린다", async () => {
    const t = setup(button("", 'aria-label="다음"'), { mouse: draw("<i>도움말 4</i>") });
    await t.open("logged-in");
    await t.click(1);
    expect([t.asked.length, t.presses()]).toEqual([0, 1]);
  });

  it("PM-29 B6·B8 보고 승인한 위험한 글은 그대로이거나 보통 글이 더해져도 눌린다", async () => {
    for (const asking of [undefined, draw("<i>3</i>")]) {
      const t = setup(NAMED, asking ? { asking } : {});
      await t.open("logged-in");
      await t.click(1);
      expect([t.asked.length, t.presses()]).toEqual([1, 1]);
    }
  });

  it("PM-29 B7 직접 승인한 뒤 화면에 새 위험한 말이 생기면 누르지 않는다", async () => {
    const t = setup(button("", 'aria-label="다음"'), { scoped: false, asking: draw("결제") });
    await t.open("logged-in");
    await t.click(1);
    expect([t.asked.length, t.presses()]).toEqual([1, 0]);
  });

  it("PM-29 B9 프레임 안의 버튼도 화면 글로 묻는다", async () => {
    const element = { kind: "button", label: "다음", tag: "button" };
    const t = framePageTools(
      { id: "T", url: "https://a.com/p", elements: [], children: [{ id: "G", url: "https://a.com/g", elements: [element] }] },
      { answer: "deny", pressScopes: { pressAllowed: () => true, addPress: () => undefined } },
    );
    t.page.hit = { frameId: "G" };
    t.page.answers.set("describe", (doc) => ({ ok: true, ...element, seen: ["다음", "결제"], pageUrl: doc.url }));
    await t.open("logged-in");
    await t.click(1);
    expect(detailOf(t.asked[0]!)).toMatchObject({ element: { label: "다음: 결제" }, why: "danger-word" });
    expect(t.inputs()).toEqual([]);
  });

  it.each([{ seen: "결제" }, { seen: [1] }, { seenCut: "yes" }])("PM-29 G5 모양이 다른 답 %j 는 받지 않고 누르지 않는다", async (wrong) => {
    const element = { kind: "button", label: "다음", tag: "button" };
    const t = framePageTools({ id: "T", url: "https://a.com/p", elements: [element] }, { pressScopes: { pressAllowed: () => true, addPress: () => undefined } });
    t.page.answers.set("describe", (doc) => ({ ok: true, ...element, ...wrong, pageUrl: doc.url }));
    await t.open("logged-in");
    await t.click(1);
    expect([t.asked.length, t.inputs()]).toEqual([0, []]);
  });

  it("PM-29 H2·H3 기록에는 안 보이는 문자 없이, 자르기 전에 걸러 남는다", async () => {
    for (const [html, label] of [[button("취​소‮"), "취소"], [button(`${"​".repeat(90)}결제`), "결제"], [NAMED, "다음: 결제"]] as const) {
      const t = setup(html);
      await t.open("logged-in");
      await t.click(1);
      expect(t.pressed()).toEqual([label]);
    }
  });
});

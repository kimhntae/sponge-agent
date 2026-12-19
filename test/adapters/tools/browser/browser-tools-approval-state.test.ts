/**
 * 승인 요청에 실리는 지금 상태 (T-2030, spec PM-29) — 누르기 전 비교에 쓰는 toggles 와 같은 값이고, 따로 읽지 않는다.
 */
import { describe, expect, it } from "vitest";
import { framePageTools } from "../../../helpers/fake-frame-page.js";
import type { ApprovalRequest } from "../../../../src/contracts/security/approval.js";

const URL_P = "https://a.com/p";
const SWITCH = { ok: true, tag: "input", kind: "input:checkbox", inputType: "checkbox", role: "switch", label: "알림 받기" };
const detailOf = (request: ApprovalRequest) => {
  if (request.kind !== "browser-action") throw new Error("unexpected kind");
  return request.browserAction;
};

function setup(description: Record<string, unknown>, inFrame = false) {
  const element = { kind: "input:checkbox", label: "알림 받기", tag: "input" };
  const t = framePageTools(
    { id: "T", url: URL_P, elements: inFrame ? [] : [element], ...(inFrame ? { children: [{ id: "G", url: "https://a.com/g", elements: [element] }] } : {}) },
    { persistent: [{ site: "a.com", window: "logged-in" as const }] },
  );
  if (inFrame) t.page.hit = { frameId: "G" };
  t.page.answers.set("describe", (doc) => ({ ...description, pageUrl: doc.url }));
  return t;
}

describe("행동 승인 요청의 지금 상태 (T-2030)", () => {
  it.each([
    ["unchecked", "off"],
    ["checked", "on"],
    ["checked-mixed", "mixed"],
  ])("PM-29 checkbox 의 toggles %s 는 상세에 %s 로 실린다", async (toggle, state) => {
    const t = setup({ ...SWITCH, toggles: [toggle] });
    await t.open("logged-in");
    await t.click(1);
    expect(detailOf(t.asked[0]!).state).toBe(state);
    expect(t.inputs()).toHaveLength(1);
  });

  it("PM-29 묻기 전에 설명을 한 번만 읽는다", async () => {
    let seen = -1;
    const t = framePageTools(
      { id: "T", url: URL_P, elements: [{ kind: "input:checkbox", label: "알림 받기", tag: "input" }] },
      { persistent: [{ site: "a.com", window: "logged-in" as const }], onAsk: () => (seen = t.page.count("describe")) },
    );
    t.page.answers.set("describe", (doc) => ({ ...SWITCH, pageUrl: doc.url, toggles: ["unchecked"] }));
    await t.open("logged-in");
    await t.click(1);
    expect(seen).toBe(1);
  });

  it("PM-29 상태가 갈리는 칸과 보통 버튼에는 state 키가 없다", async () => {
    for (const description of [
      { ...SWITCH, toggles: ["checked", "unchecked"] },
      { ok: true, tag: "button", kind: "button", label: "저장", toggles: ["checked"] },
    ]) {
      const t = setup(description);
      await t.open("logged-in");
      await t.click(1);
      expect("state" in detailOf(t.asked[0]!)).toBe(false);
    }
  });

  it("PM-29 치기·치고 제출에는 state 키가 없다", async () => {
    for (const submit of [false, true]) {
      const t = setup({ ok: true, tag: "input", kind: "input:text", inputType: "text", label: "검색" });
      await t.open("logged-in");
      await t.type(1, submit);
      expect("state" in detailOf(t.asked[0]!)).toBe(false);
    }
  });

  it("PM-29 프레임 안 checkbox 도 상태를 싣는다", async () => {
    const t = setup({ ...SWITCH, toggles: ["checked"] }, true);
    await t.open("logged-in");
    await t.click(1);
    expect(detailOf(t.asked[0]!).state).toBe("on");
  });

  it("PM-29 승인 창이 떠 있는 동안 뒤집히면, 창에 보인 값은 그대로이고 누르지 않는다", async () => {
    let now = "unchecked";
    const t = framePageTools(
      { id: "T", url: URL_P, elements: [{ kind: "input:checkbox", label: "알림 받기", tag: "input" }] },
      { persistent: [{ site: "a.com", window: "logged-in" as const }], onAsk: () => (now = "checked") },
    );
    t.page.answers.set("describe", (doc) => ({ ...SWITCH, pageUrl: doc.url, toggles: [now] }));
    await t.open("logged-in");
    await t.click(1);
    expect(detailOf(t.asked[0]!).state).toBe("off");
    expect(t.inputs()).toEqual([]);
  });
});

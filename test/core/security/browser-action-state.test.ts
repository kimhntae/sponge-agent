/**
 * 승인 창에 보일 지금 상태 (T-2030, spec PM-29). 누르기 전 비교에 쓰는 toggles 에서만 낸다 —
 * 라디오·체크박스·스위치·토글 버튼에만, 모두 같은 말을 할 때만.
 */
import { describe, expect, it } from "vitest";
import { shownToggleState, type BrowserElementFacts } from "../../../src/core/security/browser-action.js";
import type { ToggleState } from "../../../src/contracts/tools/browser.js";

const el = (over: Partial<BrowserElementFacts>): BrowserElementFacts => ({ tag: "div", label: "알림", ...over });
const checkbox = el({ tag: "input", inputType: "checkbox" });

describe("shownToggleState", () => {
  it.each<[string, BrowserElementFacts, ToggleState[], string]>([
    ["C1 체크박스 꺼짐", checkbox, ["unchecked"], "off"],
    ["C2 라디오 켜짐", el({ tag: "input", inputType: "radio" }), ["checked"], "on"],
    ["C3 스위치", el({ role: "switch" }), ["checked"], "on"],
    ["C4 메뉴 체크 섞임", el({ role: "menuitemcheckbox" }), ["checked-mixed"], "mixed"],
    ["C5 메뉴 라디오", el({ role: "menuitemradio" }), ["unchecked"], "off"],
    ["C6 label", el({ tag: "label" }), ["checked"], "on"],
    ["C8 토글 버튼", el({ tag: "button" }), ["pressed"], "on"],
    ["C9 role button 섞임", el({ role: "button" }), ["pressed-mixed"], "mixed"],
    ["C10 input button", el({ tag: "input", inputType: "button" }), ["unpressed"], "off"],
    ["원래 칸과 사본이 같은 말", checkbox, ["checked", "checked"], "on"],
  ])("PM-29 %s", (_name, element, toggles, expected) => {
    expect(shownToggleState(element, toggles)).toBe(expected);
  });

  it.each<[string, BrowserElementFacts, ToggleState[]]>([
    ["C7 label 이 품은 칸 둘이 다름", el({ tag: "label" }), ["checked", "unchecked"]],
    ["C11 칸을 품은 보통 버튼", el({ tag: "button" }), ["checked"]],
    ["C12 칸을 품은 링크", el({ tag: "a" }), ["checked"]],
    ["C13 상태 없음", checkbox, []],
    ["C14 원래 칸과 aria-checked 가 다름", checkbox, ["checked", "unchecked"]],
    ["켜짐과 섞임", checkbox, ["checked", "checked-mixed"]],
    ["C15 체크박스에 pressed", checkbox, ["pressed"]],
    ["두 계열", checkbox, ["checked", "pressed"]],
    ["C16 글자 칸", el({ tag: "input", inputType: "text" }), ["checked"]],
    ["행", el({ role: "row" }), ["checked"]],
    ["option", el({ role: "option" }), ["checked"]],
    ["tab", el({ role: "tab" }), ["checked"]],
    ["페이지가 지어낸 role", el({ role: "switch (지금 켜짐)" }), ["checked"]],
    ["role 이 링크인 button", el({ tag: "button", role: "link" }), ["pressed"]],
  ])("PM-29 보이지 않는다: %s", (_name, element, toggles) => {
    expect(shownToggleState(element, toggles)).toBeUndefined();
  });

  it("C17 입력을 바꾸지 않는다", () => {
    const toggles: ToggleState[] = ["checked", "unchecked"];
    shownToggleState(checkbox, toggles);
    shownToggleState(checkbox, toggles);
    expect(toggles).toEqual(["checked", "unchecked"]);
  });
});

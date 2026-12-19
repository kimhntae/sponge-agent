/**
 * 행동 가려내기 (spec PM-29, T-1471 design §5 R-1 케이스 A1–A12).
 */
import { describe, expect, it } from "vitest";
import {
  decideBrowserAction,
  elementKindLabel,
  type BrowserElementFacts,
  type BrowserOperation,
} from "../../../src/core/security/browser-action.js";
import type { BrowserWindowKind } from "../../../src/contracts/security/browser-grants.js";

const PAGE = "https://x.com/p";

function decide(
  element: Omit<BrowserElementFacts, "label"> & { label?: string },
  operation: BrowserOperation = "click",
  window: BrowserWindowKind = "logged-in",
) {
  return decideBrowserAction({ window, operation, element: { label: "L", ...element }, pageUrl: PAGE });
}

describe("decideBrowserAction", () => {
  it("PM-29 링크 이동·탭·읽기는 묻지 않는다 (A1·A4·A11)", () => {
    expect(decide({ tag: "a", href: "https://x.com/p2" })).toEqual({ asks: false });
    expect(decide({ tag: "a", href: "https://x.com/p" + "?q=1" })).toEqual({ asks: false });
    expect(decide({ tag: "a", href: "http://other.com/" })).toEqual({ asks: false });
    expect(decide({ tag: "a", role: "link", href: "https://y.com/" })).toEqual({ asks: false });
    expect(decide({ tag: "div", role: "tab" })).toEqual({ asks: false });
    expect(decide({ tag: "button", role: "tab" })).toEqual({ asks: false });
  });

  it("PM-29 같은 문서 안의 이동·javascript 링크는 묻는다 (A2·A3)", () => {
    expect(decide({ tag: "a", href: "https://x.com/p#top" })).toEqual({ asks: true, action: "click" });
    expect(decide({ tag: "a", href: "#top" })).toEqual({ asks: true, action: "click" });
    expect(decide({ tag: "a", href: "/p#sec" })).toEqual({ asks: true, action: "click" });
    expect(decide({ tag: "a", href: "javascript:void(0)" })).toEqual({ asks: true, action: "click" });
  });

  it("PM-29 버튼·제출·role=button 은 묻는다 (A5)", () => {
    expect(decide({ tag: "button" })).toEqual({ asks: true, action: "click" });
    expect(decide({ tag: "input", inputType: "submit" })).toEqual({ asks: true, action: "click" });
    expect(decide({ tag: "div", role: "button" })).toEqual({ asks: true, action: "click" });
  });

  it("PM-29 체크박스·onclick 요소는 묻는다 (A6)", () => {
    expect(decide({ tag: "input", inputType: "checkbox" })).toEqual({ asks: true, action: "click" });
    expect(decide({ tag: "div" })).toEqual({ asks: true, action: "click" });
  });

  it("PM-29 주소 없는 role=link 는 묻는다 (A7)", () => {
    expect(decide({ tag: "span", role: "link" })).toEqual({ asks: true, action: "click" });
    expect(decide({ tag: "a" })).toEqual({ asks: true, action: "click" });
  });

  it("PM-29 글자 치기는 요소와 무관하게 묻는다 (A8)", () => {
    expect(decide({ tag: "input", inputType: "search" }, "type")).toEqual({ asks: true, action: "type" });
    expect(decide({ tag: "a", href: "https://y.com/" }, "type")).toEqual({ asks: true, action: "type" });
  });

  it("PM-29 치고 제출하면 행동은 submit 이다 (A9)", () => {
    expect(decide({ tag: "input", inputType: "search" }, "submit")).toEqual({ asks: true, action: "submit" });
  });

  it("PM-29 익명 창에는 적용하지 않는다 (A10)", () => {
    expect(decide({ tag: "button" }, "click", "anonymous")).toEqual({ asks: false });
    expect(decide({ tag: "input", inputType: "search" }, "type", "anonymous")).toEqual({ asks: false });
    expect(decide({ tag: "input", inputType: "search" }, "submit", "anonymous")).toEqual({ asks: false });
  });

  it("PM-29 알 수 없는 요소 종류는 묻는다 (A12)", () => {
    expect(decide({ tag: "" })).toEqual({ asks: true, action: "click" });
    expect(decide({ tag: "custom-widget", role: "mystery" })).toEqual({ asks: true, action: "click" });
  });

  it.each(["combobox", "radio", "switch", "option"])("PM-29 직접 만든 %s 는 태그·주소와 무관하게 묻고, 익명 창에서는 묻지 않는다 (A13, T-2021)", (role) => {
    for (const element of [{ tag: "div" }, { tag: "button" }, { tag: "a", href: "https://y.com/" }]) {
      expect(decide({ ...element, role }), element.tag).toEqual({ asks: true, action: "click" });
      expect(decide({ ...element, role }, "click", "anonymous"), element.tag).toEqual({ asks: false });
    }
  });

  it.each(["radio", "checkbox"])("PM-29 원래 %s 칸은 묻고, 익명 창에서는 묻지 않는다 (A14, T-2026)", (inputType) => {
    expect(decide({ tag: "input", inputType })).toEqual({ asks: true, action: "click" });
    expect(decide({ tag: "input", inputType }, "click", "anonymous")).toEqual({ asks: false });
  });

  it("PM-29 풀 수 없는 주소의 링크는 묻는다", () => {
    expect(decide({ tag: "a", href: "http://" })).toEqual({ asks: true, action: "click" });
  });
});

describe("elementKindLabel", () => {
  it("role 이 있으면 role, 없으면 태그, 입력 종류는 tag:type", () => {
    expect(elementKindLabel({ tag: "DIV", role: " Button ", label: "" })).toBe("button");
    expect(elementKindLabel({ tag: "A", label: "" })).toBe("a");
    expect(elementKindLabel({ tag: "INPUT", inputType: "Submit", label: "" })).toBe("input:submit");
  });
});

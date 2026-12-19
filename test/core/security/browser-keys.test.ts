/**
 * 지금 키를 보내도 되는가 (T-2003 design §5 T3-12~T3-19, spec PM-29). 포커스가 어디 앉았는지 알아보는 페이지 안 규칙은
 * page-scripts.test.ts, 글자·Enter 를 실제로 보내지 않는 것은 browser-tools-type-focus.test.ts.
 */
import { describe, expect, it } from "vitest";
import type { FocusCheck } from "../../../src/contracts/tools/browser.js";
import { decideKeys } from "../../../src/core/security/browser-keys.js";

type Holder = NonNullable<Extract<FocusCheck, { ok: true }>["holder"]>;

const APPROVED = { tag: "input", inputType: "text", role: "combobox", fieldName: "검색" };
const BY = { tag: "button", label: "결제" };
const HOLDER: Holder = { place: "chosen", tag: "input", inputType: "text", role: "combobox", name: "검색", by: { tag: "input", label: "검색" } };
const held = (over: Partial<Holder> = {}): FocusCheck => ({ ok: true, holder: { ...HOLDER, ...over } });
const FRAME: FocusCheck = { ok: false, reason: "frame", by: { tag: "iframe", label: "" } };
const loggedIn = (focus: FocusCheck, approved: Parameters<typeof decideKeys>[0]["approved"] = APPROVED) => decideKeys({ window: "logged-in", focus, approved });

/** One fact changed at a time. */
const CHANGES: Array<[string, Partial<Holder>]> = [
  ["tag", { tag: "textarea" }],
  ["password", { inputType: "password" }],
  ["file", { inputType: "file" }],
  ["종류 없음", { inputType: undefined }],
  ["role", { role: "button" }],
  ["role 없음", { role: undefined }],
  ["이름", { name: "송금 금액" }],
  ["이름이 비게 됨", { name: "" }],
];

describe("decideKeys — 키를 보내도 되는가", () => {
  it("T3-12 PM-29 익명 창은 프레임만 막는다", () => {
    expect(decideKeys({ window: "anonymous", focus: { ok: true } })).toEqual({ verdict: "send" });
    expect(decideKeys({ window: "anonymous", focus: FRAME })).toEqual({ verdict: "frame", by: { tag: "iframe", label: "" } });
  });

  it("T3-13 PM-29 로그인한 창은 프레임과 다른 곳을 막고 무엇이 쥐었는지 싣는다 — 이름이 같아도", () => {
    expect(loggedIn(FRAME)).toEqual({ verdict: "frame", by: { tag: "iframe", label: "" } });
    expect(loggedIn(held({ place: "elsewhere", by: BY }))).toEqual({ verdict: "elsewhere", by: BY });
  });

  it("T3-14 고른 칸이 그대로면 보낸다", () => {
    expect(loggedIn(held())).toEqual({ verdict: "send" });
  });

  it("T3-15 이름·종류·role 이 없는 칸은 없음과 빈 이름을 같게 본다", () => {
    const bare = held({ tag: "div", inputType: undefined, role: undefined, name: "" });
    expect(loggedIn(bare, { tag: "div" })).toEqual({ verdict: "send" });
    expect(loggedIn(bare, { tag: "div", fieldName: "" })).toEqual({ verdict: "send" });
  });

  it("T3-16 PM-29 고른 칸이어도 종류·role·이름 중 하나가 바뀌면 막고 지금 모습을 싣는다", () => {
    for (const [name, change] of CHANGES) {
      const { tag, inputType, role, name: label } = { ...HOLDER, ...change };
      expect(loggedIn(held(change)), name).toEqual({
        verdict: "renamed",
        by: { tag: inputType === undefined ? tag : `${tag}:${inputType}`, ...(role === undefined ? {} : { role }), label },
      });
    }
  });

  it("T3-17 PM-29 다시 그려진 칸은 사실이 하나라도 다르면 다른 칸이다", () => {
    for (const [name, change] of CHANGES) {
      expect(loggedIn(held({ ...change, place: "redrawn" })), name).toMatchObject({ verdict: "elsewhere" });
    }
  });

  it("T3-18 PM-29 다시 그려진 칸은 사실이 모두 같고 이름이 있을 때만 보낸다", () => {
    expect(loggedIn(held({ place: "redrawn" }))).toEqual({ verdict: "send" });
    expect(loggedIn(held({ place: "redrawn", name: "" }), { ...APPROVED, fieldName: "" })).toMatchObject({ verdict: "elsewhere" });
  });

  it("T3-19 PM-29 로그인한 창에서 누가 쥐었는지나 승인한 칸을 모르면 보내지 않는다", () => {
    expect(loggedIn({ ok: true })).toEqual({ verdict: "unknown" });
    expect(decideKeys({ window: "logged-in", focus: held() })).toEqual({ verdict: "unknown" });
  });
});

describe("decideKeys — 프레임 안과 눌러서 치는 요소 (T-1983)", () => {
  const LEFT: FocusCheck = { ok: false, reason: "left", by: BY };
  it("PM-29 T-02 포커스가 프레임을 벗어났으면 두 창 모두 보내지 않는다", () => {
    for (const window of ["anonymous", "logged-in"] as const) expect(decideKeys({ window, focus: LEFT, approved: APPROVED })).toEqual({ verdict: "left", by: BY });
  });
  it("PM-29 T-05·T-06 눌러서 치는 요소는 받은 칸이 쥐었을 때만 보낸다 — 승인한 칸과 이름을 견주지 않는다", () => {
    for (const window of ["anonymous", "logged-in"] as const) {
      const decide = (focus: FocusCheck) => decideKeys({ window, focus, approved: APPROVED, pressed: true });
      expect(decide(held({ place: "receiver", name: "다른 이름" }))).toEqual({ verdict: "send" });
      for (const place of ["elsewhere", "chosen", "redrawn"] as const) expect(decide(held({ place, by: BY }))).toEqual({ verdict: "elsewhere", by: BY });
      expect(decide(FRAME)).toMatchObject({ verdict: "frame" });
      expect(decide({ ok: true })).toEqual({ verdict: "unknown" });
      expect(decide({ ok: true, into: "H" })).toEqual({ verdict: "unknown" });
    }
  });
  it("PM-29 T-06 누르지 않은 보통 칸에서는 받은 칸이라는 답을 믿지 않는다", () => {
    expect(loggedIn(held({ place: "receiver", by: BY }))).toEqual({ verdict: "elsewhere", by: BY });
  });
});

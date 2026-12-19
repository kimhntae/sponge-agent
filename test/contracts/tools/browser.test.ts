/**
 * 브라우저 도구 입력 계약 — 스크립트·셀렉터 칸이 없고 모르는 칸은 거부 (spec PM-27, T-046 design §5 R-11 ①).
 */
import { Value } from "@sinclair/typebox/value";
import { describe, expect, it } from "vitest";
import {
  BROWSER_INPUT_SCHEMAS,
  BROWSER_TOOL_NAMES,
  BrowserScreenshotInputSchema,
  ELEMENT_STATES,
  parseBrowserClickInput,
  parseBrowserOpenInput,
  parseBrowserReadInput,
  parseBrowserTypeInput,
  parseElementTarget,
  parseElementDescription,
  parseFocusCheck,
  parseFrameOwnerLook,
  parseImageCounts,
  parseImageLook,
  parseImagesStarted,
  parsePageSnapshot,
  parseScrollPosition,
  parseScreenView,
  parseSettleProbe,
  parseSheetDrawn,
  parseWatchStarted,
} from "../../../src/contracts/tools/browser.js";
import { MODEL_COPY } from "../../../src/contracts/model-copy/catalog.js";

describe("browser 도구 입력", () => {
  it("PM-27 어떤 도구에도 스크립트·셀렉터·쿠키·파일 칸이 없다", () => {
    for (const name of BROWSER_TOOL_NAMES) {
      const fields = Object.keys(BROWSER_INPUT_SCHEMAS[name].properties);
      expect(fields.filter((f) => /script|selector|expression|cookie|storage|file|path|js/i.test(f)), name).toEqual([]);
      expect(BROWSER_INPUT_SCHEMAS[name].additionalProperties, name).toBe(false);
    }
  });

  it("PM-27 모르는 칸은 거부 — 요소는 번호로만", () => {
    expect(parseBrowserClickInput({ element: 1, selector: "#pw" }).ok).toBe(false);
    expect(parseBrowserClickInput({ element: "#pw" }).ok).toBe(false);
    expect(parseBrowserOpenInput({ url: "https://a.com", script: "document.cookie" }).ok).toBe(false);
    expect(parseBrowserTypeInput({ element: 2, text: "x", submit: true }).ok).toBe(true);
  });

  it("PM-29 browser_type 글자는 2000자까지 받고 2001자는 거부한다", () => {
    expect(parseBrowserTypeInput({ element: 2, text: "a".repeat(2000) }).ok).toBe(true);
    expect(parseBrowserTypeInput({ element: 2, text: "a".repeat(2001) }).ok).toBe(false);
  });

  it("PM-29 browser_click 의 leavesTrace 는 생략하거나 불리언만 받고, browser_type 에는 없다 (T-1859 C29·C30)", () => {
    expect(parseBrowserClickInput({ element: 1 }).ok).toBe(true);
    expect(parseBrowserClickInput({ element: 1, leavesTrace: true }).ok).toBe(true);
    expect(parseBrowserClickInput({ element: 1, leavesTrace: false }).ok).toBe(true);
    expect(parseBrowserClickInput({ element: 1, leavesTrace: "yes" }).ok).toBe(false);
    expect(parseBrowserClickInput({ element: 1, extra: 1 }).ok).toBe(false);
    expect(parseBrowserTypeInput({ element: 2, text: "x", leavesTrace: true }).ok).toBe(false);
  });

  it("PM-29 browser_click 설명은 매번 묻는다고 하지 않고 세션 허용과 표시 인자를 말한다 (T-1859 C31)", () => {
    const description = MODEL_COPY.tools.browser_click;
    expect(description).not.toMatch(/every time/);
    expect(description).toContain("leavesTrace");
    expect(description).toContain("this session");
    expect(MODEL_COPY.fields.browser_click.leavesTrace).toMatch(/true/);
  });

  it("PM-26 browser_open 의 window 는 생략하거나 anonymous·logged-in 만 받는다", () => {
    expect(parseBrowserOpenInput({ url: "https://a.com" }).ok).toBe(true);
    expect(parseBrowserOpenInput({ url: "https://a.com", window: "anonymous" }).ok).toBe(true);
    expect(parseBrowserOpenInput({ url: "https://a.com", window: "logged-in" }).ok).toBe(true);
    expect(parseBrowserOpenInput({ url: "https://a.com", window: "incognito" }).ok).toBe(false);
    expect(parseBrowserOpenInput({ url: "https://a.com", window: 1 }).ok).toBe(false);
  });

  it("T-1971 B1·B2 browser_open 의 maxChars 는 500~50,000 정수만 받는다", () => {
    for (const n of [500, 12_000, 50_000]) expect(parseBrowserOpenInput({ url: "https://a.com", maxChars: n }).ok, String(n)).toBe(true);
    for (const n of [499, 50_001, 1.5, "8000"]) expect(parseBrowserOpenInput({ url: "https://a.com", maxChars: n }).ok, String(n)).toBe(false);
  });

  it("T-1971 B3 browser_read 의 maxChars 는 같은 판정이고 두 스키마의 maxChars 가 같다", () => {
    for (const n of [500, 12_000, 50_000]) expect(parseBrowserReadInput({ maxChars: n }).ok, String(n)).toBe(true);
    for (const n of [499, 50_001, 1.5, "8000"]) expect(parseBrowserReadInput({ maxChars: n }).ok, String(n)).toBe(false);
    const open = BROWSER_INPUT_SCHEMAS.browser_open.properties.maxChars;
    const read = BROWSER_INPUT_SCHEMAS.browser_read.properties.maxChars;
    expect(open).toEqual(read);
    expect(open.description).toBe(MODEL_COPY.fields.browser_read.maxChars);
  });

  it("T-1971 B4 maxChars 와 함께여도 모르는 칸은 거부, url 만·window 와 함께는 통과", () => {
    expect(parseBrowserOpenInput({ url: "https://a.com", maxChars: 8000, foo: 1 }).ok).toBe(false);
    expect(parseBrowserOpenInput({ url: "https://a.com", window: "anonymous", maxChars: 8000 }).ok).toBe(true);
    expect(parseBrowserOpenInput({ url: "https://a.com" }).ok).toBe(true);
  });

  it("T-1975 B5·B6 browser_click·browser_type 의 maxChars 도 500~50,000 정수만 받는다", () => {
    for (const n of [500, 50_000]) {
      expect(parseBrowserClickInput({ element: 1, maxChars: n }).ok, String(n)).toBe(true);
      expect(parseBrowserTypeInput({ element: 1, text: "a", submit: true, maxChars: n }).ok, String(n)).toBe(true);
    }
    for (const n of [499, 50_001, 1.5, "20000"]) {
      expect(parseBrowserClickInput({ element: 1, maxChars: n }).ok, String(n)).toBe(false);
      expect(parseBrowserTypeInput({ element: 1, text: "a", submit: true, maxChars: n }).ok, String(n)).toBe(false);
    }
  });

  it("T-1975 B7 네 도구의 maxChars 스키마가 같고, 선택 인자이며 모르는 칸은 여전히 거부한다", () => {
    const { browser_open, browser_read, browser_click, browser_type } = BROWSER_INPUT_SCHEMAS;
    for (const schema of [browser_read, browser_click, browser_type]) {
      expect(schema.properties.maxChars).toEqual(browser_open.properties.maxChars);
    }
    expect(parseBrowserClickInput({ element: 1 }).ok).toBe(true);
    expect(parseBrowserClickInput({ element: 1, maxChars: 8000, foo: 1 }).ok).toBe(false);
    expect(parseBrowserTypeInput({ element: 1, text: "a", maxChars: 8000, foo: 1 }).ok).toBe(false);
  });

  it("C1 browser_screenshot 의 keep 은 생략하거나 불리언만, 다른 칸은 거부 (T-1868)", () => {
    const schema = BROWSER_INPUT_SCHEMAS.browser_screenshot;
    for (const ok of [{}, { keep: true }, { keep: false }]) expect(Value.Check(schema, ok), JSON.stringify(ok)).toBe(true);
    for (const bad of [{ keep: "yes" }, { keep: 1 }, { path: "a.png" }, { keep: true, x: 1 }]) {
      expect(Value.Check(schema, bad), JSON.stringify(bad)).toBe(false);
    }
  });

  it("I1 browser_screenshot 의 screens 는 생략하거나 1~12 정수만 받는다 (T-1979)", () => {
    const schema = BROWSER_INPUT_SCHEMAS.browser_screenshot;
    for (const ok of [{}, { screens: 1 }, { screens: 12 }, { screens: 3, keep: true }]) expect(Value.Check(schema, ok), JSON.stringify(ok)).toBe(true);
    for (const bad of [0, 13, -1, 1.5, "3", null]) expect(Value.Check(schema, { screens: bad }), String(bad)).toBe(false);
    expect(Value.Check(schema, { screens: 3, from: 900 })).toBe(false);
  });

  it("I2 화면 측정 답은 일곱 칸이 다 숫자여야 받는다 (T-1979)", () => {
    const good = { y: 0, max: 4000, view: 1000, page: 5000, top: 0, bottom: 0, pending: 0 };
    expect(parseScreenView(good).ok).toBe(true);
    for (const key of Object.keys(good)) {
      const { [key as keyof typeof good]: _dropped, ...rest } = good;
      expect(parseScreenView(rest).ok, key).toBe(false);
      expect(parseScreenView({ ...good, [key]: "1" }).ok, key).toBe(false);
      expect(parseScreenView({ ...good, [key]: Number.NaN }).ok, key).toBe(false);
    }
    for (const bad of [null, undefined, 3, { ...good, cookie: "x" }]) expect(parseScreenView(bad).ok).toBe(false);
  });

  it("C3 keep 설명과 새 문구 둘 — 새 문구에 경로 자리가 없고, 그림을 못 만들면 browser_read 를 말한다 (T-1868)", () => {
    const copy = MODEL_COPY.results.browser;
    expect(MODEL_COPY.fields.browser_screenshot.keep.length).toBeGreaterThan(0);
    for (const text of [copy.screenshotShown, copy.screenshotNoPictureNotKept]) {
      expect(text.length).toBeGreaterThan(0);
      expect(text).not.toContain("{{path}}");
    }
    expect(copy.screenshotNoPictureNotKept).toContain("browser_read");
    expect(MODEL_COPY.tools.browser_screenshot).toContain("keep");
  });
});

describe("페이지 읽기 결과 — 요소 상태 칸 (T-1861)", () => {
  const page = (element: Record<string, unknown>) => ({ title: "t", url: "https://a.com/", text: "", elements: [{ n: 1, kind: "button", label: "A", ...element }], more: 0 });

  it("C1 states·current·title 칸을 그대로 받는다", () => {
    const parsed = parsePageSnapshot(page({ states: ["selected", "disabled"], current: "page", title: "선택됨" }));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value.elements[0]).toMatchObject({ states: ["selected", "disabled"], current: "page", title: "선택됨" });
  });

  it("C2 새 칸 없는 옛 모양도 받는다", () => {
    expect(parsePageSnapshot(page({ href: "https://a.com/x" })).ok).toBe(true);
    expect(parsePageSnapshot(page({})).ok).toBe(true);
  });

  it("T-2007 S1 HTTP 상태는 없어도 되고, 있으면 정수만 받는다", () => {
    expect(parsePageSnapshot(page({})).ok).toBe(true);
    expect(parsePageSnapshot({ ...page({}), status: 403 })).toMatchObject({ ok: true, value: { status: 403 } });
    for (const status of ["403", 403.5, null]) expect(parsePageSnapshot({ ...page({}), status }).ok, String(status)).toBe(false);
  });

  it("C3 목록 밖 상태 키는 거부한다", () => {
    expect(parsePageSnapshot(page({ states: ["active"] })).ok).toBe(false);
  });

  it.each([
    ["states 가 배열 아님", { states: "selected" }],
    ["current 가 숫자", { current: 1 }],
    ["title 이 null", { title: null }],
  ])("C4 틀린 타입은 거부한다 — %s", (_name, element) => {
    expect(parsePageSnapshot(page(element)).ok).toBe(false);
  });

  it("C5 닫힌 목록은 아홉 키이고 각각 받는다", () => {
    expect([...ELEMENT_STATES]).toEqual(["selected", "pressed", "pressed-mixed", "checked", "checked-mixed", "unchecked", "expanded", "disabled", "transparent"]);
    for (const state of ELEMENT_STATES) expect(parsePageSnapshot(page({ states: [state] })).ok, state).toBe(true);
  });

  it("K1 상태 낱말 표는 아홉 키를 모두 갖고, current·title 템플릿은 값 자리를 담는다", () => {
    const copy = MODEL_COPY.results.browser;
    expect(Object.keys(copy.elementState).sort()).toEqual([...ELEMENT_STATES].sort());
    for (const state of ELEMENT_STATES) expect(copy.elementState[state].trim(), state).not.toBe("");
    expect(copy.elementCurrent).toContain("{{value}}");
    expect(copy.elementTitle).toContain("{{text}}");
  });
});

describe("누른 뒤 잠잠함 물음 (T-1867)", () => {
  it("C1 parseSettleProbe 는 음이 아닌 유한한 숫자 셋만 받는다 — 나머지는 예외가 아니라 오류 결과", () => {
    expect(parseSettleProbe({ sinceStartMs: 500, sinceLastMs: 120, changes: 3 }).ok).toBe(true);
    for (const bad of [
      { sinceStartMs: 500, sinceLastMs: 120 },
      { sinceStartMs: "500", sinceLastMs: 120, changes: 3 },
      { sinceStartMs: 500, sinceLastMs: 120, changes: 3, extra: 1 },
      { sinceStartMs: Number.NaN, sinceLastMs: 120, changes: 3 },
      { sinceStartMs: -1, sinceLastMs: 120, changes: 3 },
      null,
    ]) {
      expect(() => parseSettleProbe(bad)).not.toThrow();
      expect(parseSettleProbe(bad).ok, JSON.stringify(bad)).toBe(false);
    }
  });

  it("T-1980 W10 눌림 칸은 없어도 되고, 있으면 참·거짓 둘이 모두 있어야 한다", () => {
    const base = { sinceStartMs: 500, sinceLastMs: 120, changes: 3 };
    expect(parseSettleProbe({ ...base, press: { arrived: false, same: true } }).ok).toBe(true);
    for (const press of [{}, { arrived: true }, { same: true }, { arrived: "true", same: true }, { arrived: true, same: 1 }, { arrived: true, same: true, label: "x" }, null]) {
      expect(parseSettleProbe({ ...base, press }).ok, JSON.stringify(press)).toBe(false);
    }
  });

  it("C2 parseWatchStarted 는 { ok: true } 만 받는다", () => {
    expect(parseWatchStarted({ ok: true }).ok).toBe(true);
    expect(parseWatchStarted({ ok: false }).ok).toBe(false);
    expect(parseWatchStarted(null).ok).toBe(false);
  });
});

describe("누르기 대상 — 덮인 요소 (T-1875)", () => {
  it("C1 covered 갈래는 role 이 있든 없든 통과한다", () => {
    expect(parseElementTarget({ ok: false, reason: "covered", by: { tag: "div", label: "x" } }).ok).toBe(true);
    expect(parseElementTarget({ ok: false, reason: "covered", by: { tag: "div", role: "dialog", label: "x" } }).ok).toBe(true);
  });

  it("C2 모양이 틀린 covered 는 거절한다", () => {
    expect(parseElementTarget({ ok: false, reason: "covered" }).ok).toBe(false);
    expect(parseElementTarget({ ok: false, reason: "covered", by: { tag: 1, label: "x" } }).ok).toBe(false);
    expect(parseElementTarget({ ok: false, reason: "covered", by: { tag: "div" } }).ok).toBe(false);
  });

  it("C3 기존 좌표 결과와 네 사유는 그대로 통과한다", () => {
    expect(parseElementTarget({ ok: true, x: 1, y: 2, kind: "button" }).ok).toBe(true);
    for (const reason of ["missing", "hidden", "secret", "not-typable"]) expect(parseElementTarget({ ok: false, reason }).ok).toBe(true);
  });

  it("M1 coveredElement 문구의 자리표는 n·by 뿐이고 browser_click 설명이 덮인 경우를 말한다", () => {
    const own = [...MODEL_COPY.results.browser.coveredElement.matchAll(/\{\{(?!tool:)([^}]+)\}\}/g)].map((m) => m[1]);
    expect(new Set(own)).toEqual(new Set(["n", "by"]));
    expect(MODEL_COPY.tools.browser_click).toContain("covers it");
  });
});

describe("누를 자리·포커스의 프레임 (T-1989)", () => {
  const by = { tag: "iframe", label: "" };

  it("F1 사유 frame 은 by 와 함께 그대로 나온다", () => {
    const raw = { ok: false, reason: "frame", by };
    expect(parseElementTarget(raw)).toEqual({ ok: true, value: raw });
  });

  it.each([[{ ok: false, reason: "frame" }], [{ ok: false, reason: "frame", by: "iframe" }], [{ ok: false, reason: "other", by }]])(
    "F2 by 가 없거나 모르는 사유면 거절 — %j",
    (raw) => {
      expect(parseElementTarget(raw).ok).toBe(false);
    },
  );

  it("F3 포커스 답은 통과와 프레임만 읽는다", () => {
    expect(parseFocusCheck({ ok: true }).ok).toBe(true);
    expect(parseFocusCheck({ ok: false, reason: "frame", by }).ok).toBe(true);
    for (const raw of [{}, null, undefined, { ok: false }, { ok: "true" }, { ok: false, reason: "other", by }]) {
      expect(parseFocusCheck(raw).ok, JSON.stringify(raw)).toBe(false);
    }
  });
});

describe("포커스를 쥔 칸 (T-2003)", () => {
  const holder = { place: "chosen", tag: "input", inputType: "text", role: "combobox", name: "검색", by: { tag: "input", label: "검색" } };

  it("T3-10 포커스를 쥔 칸의 모양이 어긋나면 거절한다 — 버리고 통과시키지 않는다", () => {
    for (const place of ["chosen", "redrawn", "elsewhere"]) expect(parseFocusCheck({ ok: true, holder: { ...holder, place } }).ok, place).toBe(true);
    const { tag: _tag, ...noTag } = holder;
    const { name: _name, ...noName } = holder;
    const { by: _by, ...noBy } = holder;
    for (const bad of [{ ...holder, place: "frame" }, noTag, noName, noBy, { ...holder, tag: 1 }, { ...holder, name: null }, { ...holder, by: "x" }, { ...holder, inputType: 3 }, null]) {
      expect(parseFocusCheck({ ok: true, holder: bad }).ok, JSON.stringify(bad)).toBe(false);
    }
  });

  it("T3-11 holder 와 fieldName 은 선택 칸이고, fieldName 이 글자가 아니면 거절한다", () => {
    const element = { ok: true, tag: "input", kind: "input:text", label: "검색", pageUrl: "https://a.com/" };
    expect(parseFocusCheck({ ok: true }).ok).toBe(true);
    expect(parseElementDescription(element).ok).toBe(true);
    expect(parseElementDescription({ ...element, fieldName: "" }).ok).toBe(true);
    expect(parseElementDescription({ ...element, fieldName: 3 }).ok).toBe(false);
  });
});

describe("큰 이미지 보기 (T-1987)", () => {
  const accepts = (images: unknown) => Value.Check(BrowserScreenshotInputSchema, { images });

  it("N1·N2 images 는 글 1~12개의 배열이다 — 없어도 된다", () => {
    expect(Value.Check(BrowserScreenshotInputSchema, {})).toBe(true);
    expect(accepts(["all"])).toBe(true);
    expect(accepts(Array.from({ length: 12 }, (_, i) => String(i + 1)))).toBe(true);
    for (const bad of [[], Array.from({ length: 13 }, () => "1"), "all", [13], null]) expect(accepts(bad), JSON.stringify(bad)).toBe(false);
  });

  it("N3 스크립트의 답은 모양이 다르면 거절한다", () => {
    const ok = { state: "shown", x: 0, y: 1, width: 2, height: 3, imageWidth: 2, imageHeight: 3, naturalWidth: 2, view: 900, pixelRatio: 2, steady: true };
    expect(parseImageLook(ok).ok).toBe(true);
    expect(parseImageLook({ state: "covered" }).ok).toBe(true);
    const { x: _x, ...missing } = ok;
    for (const bad of [missing, { ...ok, y: "1" }, { ...ok, width: null }, { ...ok, width: 0 }, { ...ok, src: "https://a.com" }, { state: "fine" }, null]) {
      expect(parseImageLook(bad).ok, JSON.stringify(bad)).toBe(false);
    }
    expect(parseImageCounts({ count: 1, small: 0, noRoom: 0 }).ok).toBe(true);
    for (const bad of [{ count: 1, small: 0 }, { count: "1", small: 0, noRoom: 0 }, { state: "none" }]) expect(parseImageCounts(bad).ok).toBe(false);
    expect(parseImagesStarted({ state: "ready" }).ok).toBe(true);
    expect(parseImagesStarted({ state: "maybe" }).ok).toBe(false);
    expect(parseSheetDrawn({ cells: 3 }).ok).toBe(true);
    for (const bad of [{}, { cells: "3" }, null]) expect(parseSheetDrawn(bad).ok).toBe(false);
  });
});

describe("프레임과 안쪽 스크롤 (T-1983·T-2010)", () => {
  it("C-02 새 칸이 없는 지금 답은 통과하고, 새 칸의 타입이 틀리면 거절한다", () => {
    const page = { title: "t", url: "https://a.com/", text: "", elements: [], more: 0 };
    expect(parsePageSnapshot(page).ok).toBe(true);
    expect(parsePageSnapshot({ ...page, origin: "https://a.com", frames: 2 }).ok).toBe(true);
    for (const bad of [{ frames: "2" }, { frames: -1 }, { origin: 1 }]) expect(parsePageSnapshot({ ...page, ...bad }).ok, JSON.stringify(bad)).toBe(false);
    expect(parseFocusCheck({ ok: true, into: "F" }).ok).toBe(true);
    expect(parseFocusCheck({ ok: false, reason: "left", by: { tag: "input", label: "" } }).ok).toBe(true);
    expect(parseFocusCheck({ ok: true, into: 3 }).ok).toBe(false);
    expect(parseScrollPosition({ y: 0, max: 0 }).ok).toBe(true);
    expect(parseScrollPosition({ y: 0, max: 0, inner: true }).ok).toBe(true);
    expect(parseScrollPosition({ y: 0, max: 0, inner: "yes" }).ok).toBe(false);
  });
});

describe("긴 목록과 label 의 답 (T-2031·T-2032 design §5 S)", () => {
  const page = (over: object) => ({ title: "", url: "https://a.com/p", text: "", textLength: 0, elements: [], more: 3, ...over });

  it("S1·S2 (T-2031) 남은 수는 없거나 세 수가 다 있어야 한다", () => {
    expect(parsePageSnapshot(page({})).ok).toBe(true);
    expect(parsePageSnapshot(page({ rest: { above: 1, below: 2, stuck: 0 }, moved: [1, 7] }))).toMatchObject({ ok: true, value: { rest: { above: 1 }, moved: [1, 7] } });
    for (const rest of [{ above: -1, below: 2, stuck: 0 }, { above: 1.5, below: 2, stuck: 0 }, { above: "1", below: 2, stuck: 0 }, { above: 1, below: 2 }, null]) {
      expect(parsePageSnapshot(page({ rest })).ok, JSON.stringify(rest)).toBe(false);
    }
    for (const moved of [[0], [1.5], ["1"], 1]) expect(parsePageSnapshot(page({ moved })).ok, JSON.stringify(moved)).toBe(false);
  });

  it("S3 (T-2031·T-2032) 프레임의 자리는 없어도 되고, 새 거절 이유를 안다", () => {
    expect(parseFrameOwnerLook({ shown: true, reachable: true }).ok).toBe(true);
    expect(parseFrameOwnerLook({ shown: true, reachable: true, at: { top: -3.5, window: 600, stuck: false } }).ok).toBe(true);
    for (const at of [{ top: "1", window: 600, stuck: false }, { top: 1, window: null, stuck: false }, { top: 1 }]) {
      expect(parseFrameOwnerLook({ shown: true, reachable: true, at }).ok, JSON.stringify(at)).toBe(false);
    }
    for (const parse of [parseElementTarget, parseElementDescription]) {
      expect(parse({ ok: false, reason: "rewired" }).ok).toBe(true);
      expect(parse({ ok: false, reason: "somewhere" }).ok).toBe(false);
    }
  });
});

describe("번호를 준 때와 지금의 사실 (T-2033)", () => {
  const element = (given?: unknown) => ({ title: "", url: "https://a.com", text: "", more: 0, elements: [{ n: 1, kind: "button", label: "담기" }], ...(given === undefined ? {} : { given: [given] }) });
  const target = (now?: unknown) => ({ ok: true, x: 1, y: 2, kind: "button", ...(now === undefined ? {} : { now }) });

  it("C1 (T-2033) 없으면 전처럼 통과하고, 모양이 틀리면 거부한다", () => {
    expect([undefined, { n: 1, id: 1 }, { n: 1, id: 2, name: "", to: "https://a.com/p", near: ["사과"], up: 1, twin: true }].map((one) => parsePageSnapshot(element(one)).ok)).toEqual([true, true, true]);
    expect([{ n: 1 }, { n: 1, id: "1" }, { n: 1, id: 1, near: [] }, { n: 1, id: 1, near: "사과" }].map((one) => parsePageSnapshot(element(one)).ok)).toEqual([false, false, false, false]);
    const now = { id: 1, gone: false, kind: "button", name: "담기" };
    expect([undefined, now, { ...now, kept: 2, content: "x" }].map((one) => parseElementTarget(target(one)).ok)).toEqual([true, true, true]);
    expect([{ ...now, gone: 1 }, { id: 1 }].map((one) => parseElementTarget(target(one)).ok)).toEqual([false, false]);
  });
});

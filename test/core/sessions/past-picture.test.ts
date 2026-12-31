/**
 * 지난 턴의 `browser_screenshot` 결과가 기록에 실릴 때의 글 (T-1951, run 20261224_past-picture-wording §5 P1~P8).
 * 그림은 그 턴에만 갔으므로 "뒤따른다"는 말을 지난 말로 바꾸고, 그림이 여기 없다는 안내를 끝에 붙인다.
 */
import { describe, expect, it } from "vitest";
import { MODEL_COPY } from "../../../src/contracts/model-copy/catalog.js";
import { pastPictureText } from "../../../src/core/sessions/past-picture.js";
import { fillTemplate, type TemplateValues } from "../../../src/core/text/template.js";

const SAID = MODEL_COPY.results.browser;
const PAST = MODEL_COPY.messages.pastPicture;
const TOOL = "browser_screenshot";
const same = (toolName: string, text: string): string => pastPictureText(toolName, text, text);

const FOLLOWING: [("screenshotShown" | "screens" | "imageSheets" | "imagesPicked"), TemplateValues][] = [
  ["screenshotShown", {}],
  ["screens", { count: 3, asked: 5, from: 0, to: 2700.5, height: 9120 }],
  ["imageSheets", { count: 2 }],
  ["imagesPicked", { labels: "3, 2.2" }],
];
const saved = fillTemplate(SAID.screenshot, { path: "/work/내 폴더 (1)/$&/a.png" });

describe("pastPictureText", () => {
  it.each(FOLLOWING)("P1 %s — 같은 값의 지난 문장과 안내로 바뀐다", (key, values) => {
    const text = same(TOOL, fillTemplate(SAID[key], values));
    expect(text).toBe(`${fillTemplate(PAST[key], values)} ${PAST.note}`);
    expect(text).not.toContain("{{");
  });

  it("P2 파일로 남긴 결과는 문장과 경로가 그대로이고 끝에 안내가 붙는다", () => {
    expect(same(TOOL, saved)).toBe(`${saved} ${PAST.note}`);
  });

  it("P3 그림이 딸렸는지는 저장된 결과로 정한다 — 실리는 글에 문장이 없거나 끊겼어도 안내가 붙는다", () => {
    for (const recorded of [...FOLLOWING.map(([key, values]) => fillTemplate(SAID[key], values)), saved]) {
      for (const shown of ["(1600 chars, left out)", recorded.slice(0, 20)]) {
        expect(pastPictureText(TOOL, recorded, shown)).toBe(`${shown} ${PAST.note}`);
      }
    }
  });

  it("P4 그림을 만들지 못한 결과는 그대로다", () => {
    const failed = `${saved} ${fillTemplate(SAID.screenshotNoPicture, { detail: "too large" })}`;
    const notKept = fillTemplate(SAID.screenshotNoPictureNotKept, { detail: "too large" });
    for (const text of [failed, notKept]) expect(same(TOOL, text)).toBe(text);
  });

  it("P5 그림 없이 끝난 다른 결과는 그대로다", () => {
    for (const text of [SAID.imageSheetsEmpty, SAID.imagesPickedNone, "Error: the page crashed", ""]) {
      expect(same(TOOL, text)).toBe(text);
    }
  });

  it("P6 다른 도구의 결과는 같은 문장이어도 그대로다", () => {
    const texts = [...FOLLOWING.map(([key, values]) => fillTemplate(SAID[key], values)), saved, "Picture x, sent today — it follows."];
    for (const tool of ["browser_read", "bash", "picture_view"]) {
      for (const text of texts) expect(same(tool, text)).toBe(text);
    }
  });

  it("P7 오류 글 한 줄 가운데에 섞인 문장에는 속지 않는다", () => {
    for (const [key, values] of FOLLOWING) {
      const text = `Error: the page said "${fillTemplate(SAID[key], values)}" and closed`;
      expect(same(TOOL, text)).toBe(text);
    }
  });

  it("P8 앞뒤에 다른 줄이 붙어도 문장만 바뀌고 안내는 맨 끝에 한 번이다", () => {
    const before = fillTemplate(SAID.dialog.untold, { count: 1 });
    const after = fillTemplate(SAID.imagesKept, { paths: "/work/a.png, /work/b.png" });
    for (const [key, values] of FOLLOWING) {
      expect(same(TOOL, [before, fillTemplate(SAID[key], values), after].join("\n"))).toBe(
        `${[before, fillTemplate(PAST[key], values), after].join("\n")} ${PAST.note}`,
      );
    }
    expect(same(TOOL, `${before}\n${saved}`)).toBe(`${before}\n${saved} ${PAST.note}`);
  });

  it("RH1 read_file 의 그림 문장은 지난 턴에도 참이라 그대로 간다 (T-2396)", () => {
    const text = fillTemplate(MODEL_COPY.results.readFile.picture, { kind: "PNG", bytes: 1234 });
    expect(same("read_file", text)).toBe(text);
  });
});

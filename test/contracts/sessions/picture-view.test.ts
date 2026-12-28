/** T-2231 PC — `picture_view` 의 입력은 id 하나뿐이다. */
import { describe, expect, it } from "vitest";
import { PICTURE_VIEW_TOOL } from "../../../src/adapters/tools/sessions/picture-view-tool.js";
import { PictureViewInputSchema } from "../../../src/contracts/sessions/picture-view.js";

describe("picture_view 입력 (T-2231)", () => {
  it("PC1 비어 있거나 id 글자 하나만 받고, 대화·프로젝트·경로를 받는 칸이 없다", () => {
    expect(PICTURE_VIEW_TOOL.parseInput({})).toEqual({ ok: true, value: {} });
    const id = "2026-12-24/03-04-05-678-0a1b2c3d.jpg";
    expect(PICTURE_VIEW_TOOL.parseInput({ id })).toEqual({ ok: true, value: { id } });
    expect(PICTURE_VIEW_TOOL.parseInput({ id: 3 }).ok).toBe(false);
    expect(PICTURE_VIEW_TOOL.parseInput({ id, sessionKey: "project:b:main" }).ok).toBe(false);
    expect(Object.keys(PictureViewInputSchema.properties)).toEqual(["id"]);
  });
});

/** T-2231 PL — 대화 기록에서 사용자가 보낸 사진을 찾는 규칙. */
import { describe, expect, it } from "vitest";
import type { TranscriptEntryShape } from "../../../src/contracts/runtime.js";
import { describeList } from "../../../src/adapters/tools/sessions/picture-view-tool.js";
import { findPictureMessage, pictureMessages, PICTURE_SAID_MAX_CHARS } from "../../../src/core/sessions/turn-picture-list.js";

const id = (n: number): string => `2026-12-2${String(n)}/20-04-05-678-0000000${String(n)}.jpg`;
const user = (runId: string, text: string, ids: string[], at?: string): TranscriptEntryShape => ({
  role: "user",
  runId,
  text,
  ...(ids.length > 0 ? { pictures: ids.map((one) => ({ id: one })) } : {}),
  ...(at !== undefined ? { at } : {}),
});
const answer = (runId: string, cutOff?: string): TranscriptEntryShape => ({ role: "assistant", runId, text: "답", ...(cutOff ? { cutOff } : {}) });
const NOW = Date.parse("2026-12-24T00:00:00.000Z");

describe("대화의 사진 목록 (T-2231)", () => {
  it("PL1 사진이 있는 사용자 줄만 새것부터, 앨범은 보낸 순서로 한 항목", () => {
    const messages = pictureMessages([
      user("a", "[사진 1장] 하나", [id(1)]),
      answer("a"),
      user("b", "글만", []),
      { role: "tool", runId: "b", toolName: "bash", input: {}, result: id(9) },
      answer("b"),
      user("c", "[사진 2장] 앨범", [id(2), id(3)]),
      user("d", "[사진 1장]", [id(4)]),
    ]);
    expect(messages.map((message) => message.pictures.map((picture) => picture.id))).toEqual([[id(4)], [id(2), id(3)], [id(1)]]);
  });

  it("PL2 글은 한 줄로 80자까지 — 80자는 그대로, 글자 짝을 가르지 않는다", () => {
    const said = (text: string) => pictureMessages([user("a", text, [id(1)])])[0]!.said;
    expect(said("첫 줄\n\n  둘째\t줄")).toBe("첫 줄 둘째 줄");
    const exact = "가".repeat(PICTURE_SAID_MAX_CHARS);
    expect(PICTURE_SAID_MAX_CHARS).toBe(80);
    expect(said(exact)).toBe(exact);
    expect(said(`${exact}나`)).toBe(`${exact}…`);
    expect(said(`${"가".repeat(79)}😀뒤`)).toBe(`${"가".repeat(79)}…`);
    expect(said("  \n ")).toBeUndefined();
  });

  it("PL3 때는 지역 날짜·요일·시각으로, UTC 차이는 머리에 한 번", () => {
    const list = describeList(
      pictureMessages([user("a", "하나", [id(1)], "2026-12-21T20:04:00.000Z"), user("b", "둘", [id(2)], "2026-12-22T20:05:00.000Z")]),
      NOW,
      "Asia/Seoul",
    );
    const [header, ...lines] = list.split("\n");
    expect(header).toContain("UTC+09:00");
    expect(list.split("+09:00")).toHaveLength(2);
    expect(lines).toEqual([
      `2026-12-23 (Wednesday) 05:05 with "둘": ${id(2)}`,
      `2026-12-22 (Tuesday) 05:04 with "하나": ${id(1)}`,
    ]);
  });

  it("PL4 거부로 끝난 run 의 글은 빠지고 id 는 남는다", () => {
    const list = describeList(
      pictureMessages([user("a", "거부된 글", [id(1)]), answer("a", "refusal"), user("b", "정상 글", [id(2)]), answer("b", "max_tokens")]),
      NOW,
      "UTC",
    );
    expect(list).not.toContain("거부된 글");
    expect(list).toContain(id(1));
    expect(list).toContain("정상 글");
  });

  it("PL5 사용자 줄의 pictures 만 근거다", () => {
    const messages = pictureMessages([
      user("a", `글에 적힌 ${id(5)}`, [id(1)]),
      { role: "assistant", runId: "a", text: id(6) },
      { role: "tool", runId: "a", toolName: "web_fetch", input: { id: id(7) }, result: id(7) },
    ]);
    expect(findPictureMessage(messages, id(1))).toBe(messages[0]);
    for (const other of [id(5), id(6), id(7), id(8), ""]) expect(findPictureMessage(messages, other)).toBeUndefined();
  });

  it("PL6 같은 입력에 같은 결과, 입력을 바꾸지 않는다", () => {
    const entries = Object.freeze([user("a", "하나", [id(1)]), user("b", "둘", [id(2)])]);
    const before = JSON.stringify(entries);
    expect(pictureMessages(entries)).toEqual(pictureMessages(entries));
    expect(JSON.stringify(entries)).toBe(before);
  });

  it("PL7 줄에 때가 없으면 id 의 보관 시각, 그것도 못 읽으면 때 없이", () => {
    const messages = pictureMessages([user("a", "하나", [id(1)]), user("b", "둘", ["../x"]), user("c", "셋", ["2026-13-40/99-99-99-999-00000000.jpg"])]);
    expect(messages.map((message) => message.atMs)).toEqual([undefined, undefined, Date.parse("2026-12-21T20:04:05.678Z")]);
    expect(describeList(messages, NOW, "UTC")).toContain('at an unknown time with "둘": ../x');
  });
});

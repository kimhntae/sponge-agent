/** T-2409 LS — 대화 기록에서 사용자가 보낸 파일을 찾는 규칙. 사진 목록(T-2231)과 같다. */
import { describe, expect, it } from "vitest";
import type { TranscriptEntryShape } from "../../../src/contracts/runtime.js";
import { fileMessages } from "../../../src/core/sessions/received-file-list.js";

const user = (runId: string, text: string, ids: string[] = []): TranscriptEntryShape => ({
  role: "user",
  runId,
  text,
  at: "2026-12-28T03:04:05.000Z",
  ...(ids.length > 0 ? { files: ids.map((id) => ({ id })) } : {}),
});
const answer = (runId: string, cutOff?: string): TranscriptEntryShape => ({ role: "assistant", runId, text: "답", ...(cutOff ? { cutOff } : {}) });
const idsOf = (entries: TranscriptEntryShape[]) => fileMessages(entries).map((message) => message.files.map((file) => file.id));

describe("대화의 파일 목록 (T-2409)", () => {
  it("LS1 파일이 있는 사용자 줄만 새것부터, 한 줄의 두 파일은 한 항목", () => {
    const tool: TranscriptEntryShape = { role: "tool", runId: "b", toolName: "bash", input: {}, result: "x" };
    expect(idsOf([user("a", "하나", ["1"]), answer("a"), user("b", "글만"), tool, answer("b"), user("c", "둘", ["2", "3"])])).toEqual([["2", "3"], ["1"]]);
    expect(fileMessages([user("a", "하나", ["1"])])[0]!.atMs).toBe(Date.parse("2026-12-28T03:04:05.000Z"));
  });

  it("LS2 거부로 끝난 run 은 글이 빠지고 id 는 남으며, 압축 뒤에도 있고, 긴 말은 80자에서 잘린다", () => {
    const seed: TranscriptEntryShape = { role: "user", runId: "compaction-seed-1", text: "요약" };
    const messages = fileMessages([user("a", "거부된 글", ["1"]), answer("a", "refusal"), seed, user("b", "가".repeat(200), ["2"])]);
    expect(messages.map((message) => message.files[0]!.id)).toEqual(["2", "1"]);
    expect(messages.map((message) => message.said)).toEqual([`${"가".repeat(80)}…`, undefined]);
  });
});

/** T-2410 — PDF 를 뺀 턴의 모양은 한 곳이 정한다. */
import { describe, expect, it, vi } from "vitest";
import { pdfStandIn, withoutTurnPdf, withPdfLeftToTool } from "../../../../src/adapters/providers/_common/turn-pdf.js";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { bareToolName } from "../../../../src/core/tools/tool-name-placeholder.js";
import { pdfLeftToToolNote, unseenPdfNote } from "../../../../src/core/sessions/turn-input.js";

const input = (over: Partial<AttemptInput> = {}): AttemptInput => ({
  runId: "r", sessionId: "s", attempt: 1, provider: "p", model: "m", history: [], turn: "요약해줘",
  sessionKey: normalizeStoreSessionKey("project:main:main"),
  abortSignal: new AbortController().signal,
  ...over,
});

describe("PDF 를 뺀 턴 (T-2410)", () => {
  it.each(["model-takes-none", "refused-this-time"] as const)("N1 %s — PDF 를 빼고 그 이유의 안내 하나를 붙이고 알린다", (reason) => {
    const unseen = vi.fn();
    const out = withoutTurnPdf(input({ pdf: { data: "QQ==", size: 1 }, onPdfUnseen: unseen }), reason);
    expect(out).not.toHaveProperty("pdf");
    expect(out.turn).toBe(`요약해줘\n\n${unseenPdfNote(reason)}`);
    expect(unseen.mock.calls).toEqual([[reason]]);
  });

  it("N1 세 안내는 서로 다르고 모두 지어내지 말라고 한다", () => {
    const notes = [unseenPdfNote("model-takes-none"), unseenPdfNote("refused-this-time"), unseenPdfNote("unreadable")];
    expect(new Set(notes).size).toBe(3);
    for (const note of notes) expect(note).toContain("do not guess");
  });

  it("N2 PDF 가 없으면 그대로다", () => {
    const unseen = vi.fn();
    const given = input({ onPdfUnseen: unseen });
    expect(withoutTurnPdf(given, "refused-this-time")).toBe(given);
    expect(unseen).not.toHaveBeenCalled();
  });

  it("N3 도구로 열 수 있으면 PDF 와 id 를 빼고 여는 법을 붙이고 알린다. 받은 입력은 그대로다 (T-2415)", () => {
    const unseen = vi.fn();
    const given = input({ pdf: { data: "QQ==", size: 1 }, pdfFileId: "F1", onPdfUnseen: unseen });
    const before = { ...given };
    const out = withPdfLeftToTool(given, "F1", bareToolName);
    expect(out).not.toHaveProperty("pdf");
    expect(out).not.toHaveProperty("pdfFileId");
    expect(out.turn).toBe(`요약해줘\n\n${pdfLeftToToolNote("F1")}`);
    expect(unseen.mock.calls).toEqual([["left-to-tool"]]);
    expect(given).toEqual(before);
  });

  it("N5 도구로 열라는 안내는 다른 셋과 다르다 (T-2415)", () => {
    const others = [unseenPdfNote("model-takes-none"), unseenPdfNote("refused-this-time"), unseenPdfNote("unreadable")];
    expect(others).not.toContain(pdfLeftToToolNote("F1"));
  });

  it("디버그 기록에는 종류와 크기만 적는다", () => {
    expect(pdfStandIn(Buffer.alloc(77).toString("base64"))).toBe("[application/pdf file, 77 bytes]");
  });
});

/** T-2410 — 사용자의 PDF 가 inlineData 로 글 앞에 실리고, 거절되면 빠지며, 디버그 기록에 바이트가 남지 않는다. */
import { describe, expect, it, vi } from "vitest";
import { GeminiAttemptExecutor } from "../../../../src/adapters/providers/gemini/executor.js";
import type { AttemptInput, SentPrompt } from "../../../../src/contracts/execution.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { unseenPdfNote } from "../../../../src/core/sessions/turn-input.js";
import { geminiChunk, geminiStream } from "../../../fixtures/mock-gemini-stream.js";
import { allowAllPolicy } from "../../../helpers/allow-all-policy.js";
import { httpError } from "../../../helpers/picture-refusal-errors.js";

const mockGenerate = vi.fn();
vi.mock("@google/genai", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@google/genai")>()),
  GoogleGenAI: vi.fn().mockImplementation(function () {
    return { models: { generateContentStream: mockGenerate } };
  }),
}));

const DATA = Buffer.from("%PDF-1.7 본문").toString("base64");
const PDF = { data: DATA, size: Buffer.byteLength(DATA, "base64") };

async function run(over: Partial<AttemptInput>, refusal?: Error) {
  const contents: unknown[] = [];
  const sent: SentPrompt[] = [];
  mockGenerate.mockReset();
  mockGenerate.mockImplementation(async (request: { contents: unknown }) => {
    contents.push(structuredClone(request.contents));
    if (refusal !== undefined && contents.length === 1) throw refusal;
    return geminiStream(geminiChunk([{ text: "ok" }], "STOP", { promptTokenCount: 1, candidatesTokenCount: 1 }));
  });
  const output = await new GeminiAttemptExecutor({ apiKey: "k", model: "gemini-x", toolPolicy: allowAllPolicy() }).execute({
    runId: "r1", sessionId: "s1", attempt: 1, provider: "gemini", model: "gemini-x", history: [], turn: "요약해줘",
    sessionKey: normalizeStoreSessionKey("project:main:test"),
    abortSignal: new AbortController().signal,
    onPromptSent: (value) => sent.push(value),
    ...over,
  });
  return { output, contents, sent };
}

describe("gemini — 사용자의 PDF (T-2410)", () => {
  it("G1 inlineData 가 글 앞에 가고, PDF 없는 턴은 글뿐이다", async () => {
    const withPdf = await run({ pdf: PDF });
    expect(withPdf.contents[0]).toEqual([{ role: "user", parts: [{ inlineData: { mimeType: "application/pdf", data: DATA } }, { text: "요약해줘" }] }]);
    expect((await run({})).contents[0]).toEqual([{ role: "user", parts: [{ text: "요약해줘" }] }]);
  });

  it("G2·G3 400 이면 빼고 다시 불러 답하고, 기록에는 크기만 한 번 남는다", async () => {
    const t = await run({ pdf: PDF }, httpError(400, "Unable to process input: the file or media data is empty, corrupted, or malformed."));
    expect(t.output.assistantText).toBe("ok");
    expect(t.contents).toHaveLength(2);
    expect(t.contents[1]).toEqual([{ role: "user", parts: [{ text: `요약해줘\n\n${unseenPdfNote("refused-this-time")}` }] }]);
    expect(JSON.stringify(t.sent).split(`[application/pdf file, ${PDF.size} bytes]`)).toHaveLength(2);
    expect(JSON.stringify(t.sent)).not.toContain(DATA);
  });
});

/** T-2410 — 사용자의 PDF 는 원본을 읽는 것이 실측된 업체에, 그 업체의 한도까지만 간다. 케이스 ID 는 run 20261228_file-inputs 의 design §5. */
import { describe, expect, it, vi } from "vitest";
import { ProviderRouter } from "../../../src/adapters/providers/router.js";
import type { AttemptInput, AttemptOutput } from "../../../src/contracts/execution.js";
import type { ToolDefinition, ToolRegistry } from "../../../src/contracts/tools/registry.js";
import { PROVIDER_DESCRIPTORS } from "../../../src/contracts/providers/descriptor.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { toolNamingFor } from "../../../src/core/mcp/tool-name.js";
import { pdfLeftToToolNote, unseenPdfNote } from "../../../src/core/sessions/turn-input.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";

const LIMITS: Record<string, number> = { claudecode: 18_000_000, anthropic: 20_971_520, google: 20_971_520 };
const DATA = "JVBERi0xLjc=";

async function route(provider: string, size?: number, over: Partial<AttemptInput> = {}) {
  const got: AttemptInput[] = [];
  const logger = new InMemoryStructuredLogger();
  const router = new ProviderRouter(
    PROVIDER_DESCRIPTORS.map((d) => ({
      provider: d.id,
      executor: async (input) => {
        got.push(input);
        return {} as AttemptOutput;
      },
      ...(d.turnPdf ? { turnPdf: d.turnPdf } : {}),
    })),
    logger,
  );
  const unseen = vi.fn();
  const input: AttemptInput = {
    runId: "r", sessionId: "s", attempt: 1, provider, model: "m", history: [], turn: "요약해줘",
    sessionKey: normalizeStoreSessionKey("project:main:main"),
    abortSignal: new AbortController().signal,
    onPdfUnseen: unseen,
    ...(size !== undefined ? { pdf: { data: DATA, size } } : {}),
    ...over,
  };
  await router.execute(input);
  return { got: got[0]!, unseen: unseen.mock.calls, logs: logger.snapshot() };
}

describe("라우터 — 사용자의 PDF (T-2410)", () => {
  it.each(PROVIDER_DESCRIPTORS.map((d) => d.id).filter((id) => !(id in LIMITS)))("T2 %s 에는 PDF 를 빼고 능력을 말하는 안내를 붙인다", async (id) => {
    const t = await route(id, 100);
    expect(t.got).not.toHaveProperty("pdf");
    expect(t.got.turn).toBe(`요약해줘\n\n${unseenPdfNote("model-takes-none")}`);
    expect(t.unseen).toEqual([["model-takes-none"]]);
    expect(t.logs).toMatchObject([{ event: "provider.pdf_left_out", provider: id, model: "m", reason: "model-takes-none", size: 100 }]);
    expect(JSON.stringify(t.logs)).not.toContain(DATA);
  });

  it.each(Object.entries(LIMITS))("T3 %s 은 %i 바이트까지 보내고, 넘으면 이번 파일 탓으로 뺀다", async (id, max) => {
    const fits = await route(id, max);
    expect(fits.got).toMatchObject({ turn: "요약해줘", pdf: { data: DATA, size: max } });
    expect([fits.unseen, fits.logs]).toEqual([[], []]);
    const over = await route(id, max + 1);
    expect(over.got).not.toHaveProperty("pdf");
    expect(over.got.turn).toBe(`요약해줘\n\n${unseenPdfNote("refused-this-time")}`);
    expect(over.unseen).toEqual([["refused-this-time"]]);
    expect(over.logs).toMatchObject([{ event: "provider.pdf_left_out", reason: "refused-this-time", size: max + 1 }]);
  });

  it("T4 PDF 없는 턴은 모든 업체에 그대로 간다", async () => {
    for (const { id } of PROVIDER_DESCRIPTORS) {
      const t = await route(id);
      expect([t.got.turn, t.unseen, t.logs]).toEqual(["요약해줘", [], []]);
    }
  });
});

describe("라우터 — 받은 파일을 도구로 열 수 있는 시도의 PDF (T-2415)", () => {
  const ID = "2026-12-28-0123456789abcdef";
  const TAKES_NONE = PROVIDER_DESCRIPTORS.map((d) => d.id).filter((id) => !(id in LIMITS));
  function tools(...names: string[]) {
    const listTools = vi.fn(async () => names.map((name) => ({ name, description: "", inputSchema: {} }) as unknown as ToolDefinition));
    return { listTools, registry: { listTools, executeTool: async () => "" } satisfies ToolRegistry };
  }

  it.each(TAKES_NONE)("L1 %s 에는 PDF 를 빼고 여는 법과 id 를 알린다", async (id) => {
    const t = await route(id, 100, { pdfFileId: ID, toolRegistry: tools("bash", "received_file").registry });
    expect(t.got).not.toHaveProperty("pdf");
    expect(t.got.turn).toBe(`요약해줘\n\n${pdfLeftToToolNote(ID, toolNamingFor(id))}`);
    expect(t.unseen).toEqual([["left-to-tool"]]);
    expect(t.logs).toMatchObject([{ event: "provider.pdf_left_out", provider: id, model: "m", reason: "left-to-tool", size: 100 }]);
    expect(t.logs).toHaveLength(1);
    expect(JSON.stringify(t.logs)).not.toContain(DATA);
  });

  it.each([
    ["도구를 끈 시도", { pdfFileId: ID, toolRegistry: tools("received_file").registry, toolsDisabled: true }],
    ["그 도구가 없는 대화", { pdfFileId: ID, toolRegistry: tools("bash").registry }],
    ["도구 목록이 없는 시도", { pdfFileId: ID }],
    ["파일 id 를 모르는 시도", { toolRegistry: tools("received_file").registry }],
  ] satisfies [string, Partial<AttemptInput>][])("L2 %s 에는 지금 안내 그대로다", async (_name, over) => {
    const t = await route(TAKES_NONE[0]!, 100, over);
    expect(t.got.turn).toBe(`요약해줘\n\n${unseenPdfNote("model-takes-none")}`);
    expect(t.got.turn).not.toContain("received_file");
    expect(t.unseen).toEqual([["model-takes-none"]]);
    expect(t.logs).toMatchObject([{ reason: "model-takes-none" }]);
  });

  it("L3 PDF 를 받는 업체와 PDF 없는 턴은 그대로이고 도구 목록을 읽지 않는다", async () => {
    const { listTools, registry } = tools("received_file");
    const over = { pdfFileId: ID, toolRegistry: registry };
    for (const [id, max] of Object.entries(LIMITS)) {
      const fits = await route(id, max, over);
      expect(fits.got).toMatchObject({ turn: "요약해줘", pdf: { data: DATA, size: max } });
      expect([fits.unseen, fits.logs]).toEqual([[], []]);
      const large = await route(id, max + 1, over);
      expect(large.got.turn).toBe(`요약해줘\n\n${unseenPdfNote("refused-this-time")}`);
      expect(large.unseen).toEqual([["refused-this-time"]]);
    }
    const none = await route(TAKES_NONE[0]!, undefined, { toolRegistry: registry });
    expect([none.got.turn, none.unseen, none.logs]).toEqual(["요약해줘", [], []]);
    expect(listTools).not.toHaveBeenCalled();
  });

  it("L4 도구 목록을 읽지 못하면 그 오류로 끝나고 모델을 부르지 않는다", async () => {
    const executor = vi.fn();
    const unseen = vi.fn();
    const router = new ProviderRouter([{ provider: "openai", executor }]);
    const failing: ToolRegistry = { listTools: () => Promise.reject(new Error("목록 오류")), executeTool: async () => "" };
    await expect(
      router.execute({
        runId: "r", sessionId: "s", attempt: 1, provider: "openai", model: "m", history: [], turn: "요약해줘",
        sessionKey: normalizeStoreSessionKey("project:main:main"), abortSignal: new AbortController().signal,
        pdf: { data: DATA, size: 1 }, pdfFileId: ID, toolRegistry: failing, onPdfUnseen: unseen,
      }),
    ).rejects.toThrow("목록 오류");
    expect(executor).not.toHaveBeenCalled();
    expect(unseen).not.toHaveBeenCalled();
  });
});

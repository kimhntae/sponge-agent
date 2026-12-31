/**
 * T-2410 — 런타임이 턴의 PDF 를 한 번 읽어 모든 시도에 넘기고, 못 읽은 것은 답한 시도가 못 읽었을 때만 한 번 알린다.
 * 시도는 진짜 `ProviderRouter` 를 지난다 — `anthropic:…` 은 PDF 를 받고(100 바이트까지) `openai:…` 는 받지 않는다.
 */
import { describe, expect, it, vi } from "vitest";
import { ProviderRouter } from "../../../src/adapters/providers/router.js";
import { SpongeAgentRuntime } from "../../../src/app/agent/runtime.js";
import { runtimeText } from "../../../src/app/agent/runtime-text.js";
import { CompactionManager } from "../../../src/app/compaction/compaction-manager.js";
import type { AttemptInput, AttemptOutput, PdfUnseenReason } from "../../../src/contracts/execution.js";
import type { RuntimeEvent } from "../../../src/contracts/runtime-events.js";
import type { ReceivedFileStore } from "../../../src/contracts/sessions/received-file.js";
import type { ToolDefinition, ToolRegistry } from "../../../src/contracts/tools/registry.js";
import { pdfLeftToToolNote, unseenPdfNote } from "../../../src/core/sessions/turn-input.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { InMemorySessionStore } from "../../helpers/in-memory-session-store.js";

const KEY = "project:main:pdf";
const REF = { day: "2026-12-28", name: "비밀-계약서.pdf" };
const BYTES = Buffer.from("%PDF-1.7 본문");
const DATA = BYTES.toString("base64");
const TEXT = runtimeText("ko");
const REASONS: PdfUnseenReason[] = ["model-takes-none", "refused-this-time"];

type Answer = (input: AttemptInput) => AttemptOutput | Promise<AttemptOutput>;
const ok: Answer = () => ({ assistantText: "답" });
const failing = (message: string): Answer => () => {
  throw new Error(message);
};
const overloaded = failing("provider overloaded");
const refusedThen = (then: Answer, reason: PdfUnseenReason = "refused-this-time"): Answer => (input) => {
  input.onPdfUnseen?.(reason);
  return then(input);
};

function setup(answers: Answer[], read: ReceivedFileStore["read"] | null = async () => BYTES, extra: Partial<ConstructorParameters<typeof SpongeAgentRuntime>[0]> = {}) {
  const reads = vi.fn(read ?? undefined);
  const logger = new InMemoryStructuredLogger();
  const sessionStore = new InMemorySessionStore();
  const runtime = new SpongeAgentRuntime({
    sessionStore,
    locale: "ko",
    logger,
    ...(read === null ? {} : { receivedFiles: { read: reads as ReceivedFileStore["read"] } }),
    ...extra,
  });
  const seen: AttemptInput[] = [];
  const executor = async (input: AttemptInput) => {
    seen.push(input);
    return answers.shift()!(input);
  };
  const router = new ProviderRouter([
    { provider: "anthropic", executor, turnPdf: { maxBytes: 100 } },
    { provider: "openai", executor },
  ]);
  const events: RuntimeEvent[] = [];
  runtime.onEvent((event) => events.push(event));
  const run = async (models: string[], { message = "[파일 1개] 요약해줘", pdf = true } = {}) => {
    const { runId } = runtime.run({
      sessionKey: KEY,
      message,
      models,
      maxAttempts: models.length,
      runAttempt: router.execute,
      receivedFile: { id: "2026-12-28-0123456789abcdef", name: REF.name, type: "application/pdf", size: BYTES.length, shownAsPicture: false, ...(pdf ? { pdf: REF } : {}) },
    });
    return (await runtime.wait(runId)).status;
  };
  const notices = () => events.flatMap((e) => (e.stream === "notice" && e.data.kind.startsWith("pdf.") ? [[e.data.kind, e.data.message]] : []));
  return { reads, logger, seen, events, run, notices, sessionStore };
}

describe("런타임 — 턴의 PDF (T-2410)", () => {
  it("R8 읽은 바이트가 시도에 가고 알림은 없다", async () => {
    const t = setup([ok]);
    expect(await t.run(["anthropic:a"])).toBe("complete");
    expect(t.seen[0]!.pdf).toEqual({ data: DATA, size: BYTES.length });
    expect(t.reads.mock.calls).toEqual([[KEY, REF]]);
    expect(t.notices()).toEqual([]);
  });

  it("R1 다음 후보로 넘어가도 같은 PDF 가 가고 한 번만 읽는다", async () => {
    const t = setup([overloaded, ok]);
    await t.run(["anthropic:a", "anthropic:b"]);
    expect(t.seen.map((i) => i.pdf?.data)).toEqual([DATA, DATA]);
    expect(t.reads).toHaveBeenCalledTimes(1);
  });

  it("R2·R5 PDF 를 못 읽는 모델이 답하면 답 뒤에 한 번 알리고, 모델 안내도 한 번이다", async () => {
    const t = setup([overloaded, ok]);
    await t.run(["openai:a", "openai:b"]);
    expect(t.notices()).toEqual([["pdf.unseen", TEXT.pdfUnseen("openai:b")]]);
    expect(t.seen.map((i) => i.turn.split(unseenPdfNote("model-takes-none")).length - 1)).toEqual([1, 1]);
    expect(t.events.findIndex((e) => e.stream === "notice" && e.data.kind === "pdf.unseen")).toBeGreaterThan(t.events.findIndex((e) => e.stream === "assistant"));
  });

  it("R2 한도를 넘거나 거절된 PDF 는 이번 파일 탓으로 알린다", async () => {
    const large = setup([ok], async () => Buffer.alloc(101));
    await large.run(["anthropic:a"]);
    const refused = setup([refusedThen(ok)]);
    await refused.run(["anthropic:a"]);
    for (const t of [large, refused]) expect(t.notices()).toEqual([["pdf.unseen", TEXT.pdfNotRead("anthropic:a")]]);
  });

  it("R3 못 읽은 후보가 실패하고 읽은 후보가 답하면 알리지 않는다", async () => {
    for (const [first, then] of [["openai:a", overloaded], ["anthropic:a", refusedThen(overloaded)]] as const) {
      const t = setup([then, ok]);
      await t.run([first, "anthropic:b"]);
      expect(t.seen[1]!.pdf?.data).toBe(DATA);
      for (const reason of REASONS) expect(t.seen[1]!.turn).not.toContain(unseenPdfNote(reason));
      expect(t.notices()).toEqual([]);
    }
  });

  it("R4 받은 모델이 다른 이유로 실패하고 못 받는 모델이 답하면 답한 모델의 이유로 한 번 알린다", async () => {
    const t = setup([overloaded, ok]);
    await t.run(["anthropic:a", "openai:b"]);
    expect(t.notices()).toEqual([["pdf.unseen", TEXT.pdfUnseen("openai:b")]]);
  });

  it("R5 거절이 시도마다 되풀이돼도 알림은 한 번이다", async () => {
    const t = setup([refusedThen(overloaded), refusedThen(ok)]);
    await t.run(["anthropic:a", "anthropic:b"]);
    expect(t.notices()).toEqual([["pdf.unseen", TEXT.pdfNotRead("anthropic:b")]]);
  });

  it("R7 실패하거나 중단된 run 에는 알리지 않는다", async () => {
    const aborted = refusedThen(() => {
      throw new DOMException("Run aborted", "AbortError");
    });
    for (const answer of [refusedThen(overloaded), aborted]) {
      const t = setup([answer]);
      expect(await t.run(["anthropic:a"])).not.toBe("complete");
      expect(t.notices()).toEqual([]);
    }
  });

  it.each([
    ["없어진 파일", async () => undefined, "not_found"],
    [
      "읽기 오류",
      async () => {
        throw Object.assign(new Error("비밀-계약서.pdf"), { code: "EACCES" });
      },
      "EACCES",
    ],
    ["저장소 없음", null, "not_found"],
  ] satisfies [string, ReceivedFileStore["read"] | null, string][])("R6 %s — 글만으로 답하고 사용자와 모델에 한 번씩 알린다", async (_name, read, reason) => {
    const t = setup([ok], read);
    expect(await t.run(["openai:a"])).toBe("complete");
    expect(t.seen[0]).not.toHaveProperty("pdf");
    expect(t.seen[0]!.turn.endsWith(unseenPdfNote("unreadable"))).toBe(true);
    expect(t.seen[0]!.turn).not.toContain(unseenPdfNote("model-takes-none"));
    expect(t.notices()).toEqual([["pdf.unreadable", TEXT.pdfUnreadable]]);
    const logs = t.logger.snapshot().filter((r) => r.event === "agent.run.pdf_unreadable");
    expect(logs).toMatchObject([{ level: "warn", reason }]);
    expect(JSON.stringify(t.logger.snapshot())).not.toContain(REF.name);
  });

  it("R9·R10 기록과 다음 턴에는 바이트도 안내도 없고, PDF 아닌 파일은 읽지 않는다", async () => {
    const t = setup([ok, ok]);
    await t.run(["openai:a"]);
    await t.run(["anthropic:a"], { message: "이어서", pdf: false });
    expect(t.reads).toHaveBeenCalledTimes(1);
    expect(t.seen[1]).not.toHaveProperty("pdf");
    const history = JSON.stringify(t.seen[1]!.history);
    expect(history).toContain("[파일 1개] 요약해줘");
    for (const gone of [DATA, REF.name, "System note"]) expect(history).not.toContain(gone);
  });

  it.each(REASONS)("R1 넘쳐서 압축한 뒤의 재시도에도 PDF 가 있고, 알림은 재시도의 이유다 (첫 호출 %s)", async (reason) => {
    for (const [retry, expected] of [[ok, []], [refusedThen(ok), [["pdf.unseen", TEXT.pdfNotRead("anthropic:m")]]]] as const) {
      const summarise = vi.fn(async () => [{ role: "assistant" as const, content: "요약" }]);
      const t = setup([ok, refusedThen(failing("context length exceeded"), reason), retry], undefined, {
        compactionManager: new CompactionManager({ strategy: { summarise } }),
      });
      await t.run(["anthropic:m"], { message: `이전 말 ${"가".repeat(4000)}`, pdf: false });
      expect(await t.run(["anthropic:m"])).toBe("complete");
      expect(summarise).toHaveBeenCalled();
      expect(t.seen.slice(1).map((i) => i.pdf?.data)).toEqual([DATA, DATA]);
      expect(t.notices()).toEqual(expected);
    }
  });

  it("두 이유의 문구는 다르고, 모두 답한 모델을 말한다", () => {
    for (const locale of ["ko", "en"] as const) {
      const text = runtimeText(locale);
      expect(text.pdfUnseen("m")).not.toBe(text.pdfNotRead("m"));
      for (const line of [text.pdfUnseen("m"), text.pdfNotRead("m")]) expect(line).toContain("m");
    }
  });
});

describe("런타임 — 받은 파일을 도구로 열 수 있는 대화의 PDF (T-2415)", () => {
  const ID = "2026-12-28-0123456789abcdef";
  const NOTE = pdfLeftToToolNote(ID);
  const toolRegistry: ToolRegistry = {
    listTools: async () => [{ name: "received_file", description: "", inputSchema: {} } as unknown as ToolDefinition],
    executeTool: async () => "",
  };
  const withTool = (answers: Answer[], read?: ReceivedFileStore["read"], extra: Parameters<typeof setup>[2] = {}) =>
    setup(answers, read, { ...extra, baseToolRegistry: toolRegistry });
  const notes = (input: AttemptInput) => input.turn.split(NOTE).length - 1;

  it("P1 여는 법과 id 를 모델에 한 번 알리고, 답 뒤에 사용자에게 한 번 알린다", async () => {
    const t = withTool([ok]);
    await t.run(["openai:a"]);
    expect(notes(t.seen[0]!)).toBe(1);
    expect(t.seen[0]!.turn).not.toContain(unseenPdfNote("model-takes-none"));
    expect(t.notices()).toEqual([["pdf.unseen", TEXT.pdfLeftToTool("openai:a")]]);
    expect(t.events.findIndex((e) => e.stream === "notice" && e.data.kind === "pdf.unseen")).toBeGreaterThan(t.events.findIndex((e) => e.stream === "assistant"));
  });

  it.each(["openai:a", "anthropic:a"])("P2 %s 가 실패해도 답한 다음 후보에 같은 안내가 한 번 간다", async (first) => {
    const t = withTool([overloaded, ok]);
    await t.run([first, "openai:b"]);
    expect(notes(t.seen[1]!)).toBe(1);
    expect(t.notices()).toEqual([["pdf.unseen", TEXT.pdfLeftToTool("openai:b")]]);
  });

  it("P3 넘쳐서 압축한 뒤의 재시도에도 같은 안내가 한 번 간다", async () => {
    const summarise = vi.fn(async () => [{ role: "assistant" as const, content: "요약" }]);
    const t = withTool([ok, failing("context length exceeded"), ok], undefined, { compactionManager: new CompactionManager({ strategy: { summarise } }) });
    await t.run(["openai:m"], { message: `이전 말 ${"가".repeat(4000)}`, pdf: false });
    expect(await t.run(["openai:m"])).toBe("complete");
    expect(summarise).toHaveBeenCalled();
    expect(t.seen.slice(1).map(notes)).toEqual([1, 1]);
    expect(t.notices()).toEqual([["pdf.unseen", TEXT.pdfLeftToTool("openai:m")]]);
  });

  it("P4 원본을 받는 다음 후보가 답하면 안내도 알림도 없다", async () => {
    const t = withTool([overloaded, ok]);
    await t.run(["openai:a", "anthropic:b"]);
    expect(t.seen[1]!.pdf?.data).toBe(DATA);
    expect(notes(t.seen[1]!)).toBe(0);
    expect(t.notices()).toEqual([]);
  });

  it("P5 답 없이 끝나면 알리지 않고, 보관한 파일을 못 읽었으면 열라고 하지 않는다", async () => {
    const failed = withTool([overloaded]);
    expect(await failed.run(["openai:a"])).not.toBe("complete");
    expect(failed.notices()).toEqual([]);
    const unreadable = withTool([ok], async () => undefined);
    await unreadable.run(["openai:a"]);
    expect(unreadable.seen[0]!.turn.endsWith(unseenPdfNote("unreadable"))).toBe(true);
    expect(notes(unreadable.seen[0]!)).toBe(0);
    expect(unreadable.notices()).toEqual([["pdf.unreadable", TEXT.pdfUnreadable]]);
  });

  it("P6 사용자 문구는 보내지 못한 것과 알린 것만 말한다", () => {
    expect(runtimeText("ko").pdfLeftToTool("m")).toBe(
      "지금 답한 모델(m)에는 PDF 원본을 보낼 수 없습니다 — 파일은 보관했고, 도구로 열어 읽는 방법을 모델에 알렸습니다",
    );
    expect(runtimeText("en").pdfLeftToTool("m")).toBe(
      "The PDF itself cannot be sent to the model that answered (m) — the file is kept, and the model was told how to open it with a tool",
    );
  });
});

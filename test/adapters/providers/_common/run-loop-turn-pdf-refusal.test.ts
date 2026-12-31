/** T-2410 — 사용자의 PDF 를 실은 첫 요청이 거절되면 루프가 PDF 를 뺀 턴으로 한 번 더 부른다. 거절은 그 파일 탓이라 기억하지 않는다. */
import { describe, expect, it, vi } from "vitest";
import { PictureRefusalMemory } from "../../../../src/adapters/providers/_common/picture-refusal.js";
import { runToolLoop, type ToolLoopTurn } from "../../../../src/adapters/providers/_common/run-loop.js";
import { ContextOverflowError } from "../../../../src/contracts/compaction/context-overflow.js";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import { PictureToolResult } from "../../../../src/contracts/tools/tool-picture.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { unseenPdfNote } from "../../../../src/core/sessions/turn-input.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { allowAllPolicy } from "../../../helpers/allow-all-policy.js";
import { listKnownTools } from "../../../helpers/listed-tools.js";
import { httpError, NO_PICTURES_MESSAGES } from "../../../helpers/picture-refusal-errors.js";

const DATA = "JVBERi0xLjctVU5JUVVF";
const PROTECTED = "The PDF specified is password protected.";
const REPLACED = `요약해줘\n\n${unseenPdfNote("refused-this-time")}`;
const final: ToolLoopTurn = { text: "done", wire: "end_turn", end: { kind: "final" } };
const shot: ToolLoopTurn = { text: "", wire: "tool_use", end: { kind: "tools", calls: [{ id: "t1", name: "bash", input: {} }] } };

async function run(script: (ToolLoopTurn | Error)[], options: { pdf?: false; memory?: PictureRefusalMemory; onReplace?: () => void; signal?: AbortSignal } = {}) {
  const memory = options.memory ?? new PictureRefusalMemory();
  const logger = new InMemoryStructuredLogger();
  const events: string[] = [];
  const replaced: string[] = [];
  const unseen = vi.fn();
  const input: AttemptInput = {
    runId: "r1", sessionId: "s1", attempt: 1, provider: "anthropic", model: "m", history: [], turn: "요약해줘",
    sessionKey: normalizeStoreSessionKey("project:main:test"),
    abortSignal: options.signal ?? new AbortController().signal,
    onPdfUnseen: unseen,
    ...(options.pdf === false ? {} : { pdf: { data: DATA, size: 15 } }),
  };
  const outcome = await runToolLoop({
    input,
    deps: {
      model: "m",
      toolPolicy: allowAllPolicy(),
      toolRegistry: {
        listTools: listKnownTools,
        executeTool: async () => new PictureToolResult("Saved", [{ mimeType: "image/png", data: "QQ==" }], async () => "PAGE-AS-TEXT"),
      },
    },
    model: "m",
    providerName: "anthropic",
    logger,
    pictureRefusals: memory,
    callModel: async () => {
      events.push("call");
      const step = script.shift();
      if (step === undefined) throw new Error("script ran out");
      if (step instanceof Error) throw step;
      return step;
    },
    submitToolResults: () => void events.push("submit"),
    withdrawToolResults: () => void events.push("withdraw"),
    replaceTurn: (turn) => {
      events.push("replaceTurn");
      replaced.push(turn);
      options.onReplace?.();
    },
  }).then(
    (output) => ({ output, error: undefined }),
    (error: unknown) => ({ output: undefined, error }),
  );
  return { ...outcome, events, replaced, unseen, logs: logger.snapshot().filter((r) => r.event !== "provider.turn_end"), memory };
}

describe("runToolLoop — 사용자 PDF 의 거절 (T-2410)", () => {
  it.each([
    ["L1 400", httpError(400, PROTECTED)],
    ["L1 413", httpError(413, "request too large")],
    ["L2 컨텍스트 초과", new ContextOverflowError("prompt is too long")],
  ])("%s 이면 PDF 를 뺀 턴으로 한 번 더 불러 답한다", async (_name, refusal) => {
    const t = await run([refusal, final]);
    expect(t.output?.assistantText).toBe("done");
    expect(t.events).toEqual(["call", "replaceTurn", "call"]);
    expect(t.replaced).toEqual([REPLACED]);
    expect(t.unseen.mock.calls).toEqual([["refused-this-time"]]);
    expect(t.logs.map((r) => [r.level, r.event])).toEqual([["warn", "provider.pdf_refused"]]);
    expect(t.logs[0]).toMatchObject({ provider: "anthropic", model: "m", error: expect.stringContaining(refusal.message) });
    expect(JSON.stringify(t.logs)).not.toContain(DATA);
  });

  it.each([401, 404, 429, 500])("L3 첫 요청의 %i 은 PDF 탓이 아니다", async (status) => {
    const error = httpError(status, "no");
    const t = await run([error, final]);
    expect(t.error).toBe(error);
    expect([t.events, t.unseen.mock.calls, t.logs]).toEqual([["call"], [], []]);
  });

  it("L3 번호 없는 연결 오류도 그대로 나간다", async () => {
    const error = new Error("fetch failed");
    expect(await run([error, final])).toMatchObject({ error, events: ["call"] });
  });

  it("L4·L8 PDF 를 받은 뒤의 400 은 도구 그림의 거절로만 다룬다", async () => {
    const t = await run([shot, httpError(400, "bad"), final]);
    expect(t.output?.assistantText).toBe("done");
    expect(t.events).toEqual(["call", "submit", "call", "withdraw", "submit", "call"]);
    expect(t.unseen).not.toHaveBeenCalled();
    expect(t.logs.map((r) => r.event)).toEqual(["provider.pictures_retry_as_text", "provider.pictures_refused"]);
  });

  it.each([400, 413])("L5 빼고도 %i 이면 첫 오류를 던지고 멈춘다", async (status) => {
    const first = httpError(400, PROTECTED);
    const t = await run([first, httpError(status, "again"), final]);
    expect(t.error).toBe(first);
    expect([t.events, t.unseen.mock.calls, t.logs]).toEqual([["call", "replaceTurn", "call"], [], []]);
  });

  it.each([["500", httpError(500, "down")], ["컨텍스트 초과", new ContextOverflowError("prompt is too long")]])("L6 빼고 부른 것이 %s 이면 그 오류를 던진다", async (_name, second) => {
    expect((await run([httpError(400, PROTECTED), second])).error).toBe(second);
  });

  it("L7 거절은 기억되지 않는다 — 다음 PDF 도 먼저 실어 보내고, 사진 거부로도 남지 않는다", async () => {
    // 사진을 못 받는다는 문구여도 같다: 이번 요청에 사진은 없었다.
    const { memory } = await run([httpError(400, NO_PICTURES_MESSAGES.gemini), final]);
    expect(memory.refuses("anthropic", "m")).toBe(false);
    expect((await run([final], { memory })).events).toEqual(["call"]);
  });

  it("L9 PDF 없는 턴의 400 은 그대로 나간다", async () => {
    const error = httpError(400, "bad");
    expect(await run([error, final], { pdf: false })).toMatchObject({ error, events: ["call"], replaced: [] });
  });

  it("다시 부르기 전에 중단되면 부르지 않는다", async () => {
    const ac = new AbortController();
    const t = await run([httpError(400, PROTECTED), final], { signal: ac.signal, onReplace: () => ac.abort() });
    expect((t.error as Error).name).toBe("AbortError");
    expect(t.events).toEqual(["call", "replaceTurn"]);
  });
});

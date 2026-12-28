/**
 * T-2230 — 사용자 사진을 실은 첫 요청이 거부되면 루프가 턴을 글로 바꿔 한 번 더 부른다. 도구 그림의 거부(T-1870)와 기억은 같고,
 * 거부로 읽는 번호는 400 과 404, 그리고 거부 문구가 든 500 이다(T-2254). 모델은 첫 오류가 거부 문구일 때만 기억한다.
 * 케이스 ID: B·Q·F 는 run 20261224_image-input-providers, U·S 는 run 20261224_picture-refusal-wording 의 design §5.
 */
import { describe, expect, it, vi } from "vitest";
import { PictureRefusalMemory } from "../../../../src/adapters/providers/_common/picture-refusal.js";
import { runToolLoop, type ToolLoopExecutedResult, type ToolLoopTurn } from "../../../../src/adapters/providers/_common/run-loop.js";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import { PictureToolResult } from "../../../../src/contracts/tools/tool-picture.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { maskCredentials } from "../../../../src/core/security/credential-patterns.js";
import { unseenPicturesNote } from "../../../../src/core/sessions/turn-input.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { allowAllPolicy } from "../../../helpers/allow-all-policy.js";
import { listKnownTools } from "../../../helpers/listed-tools.js";
import { GEMINI_REFUSAL_BODY, httpError, NO_PICTURES_MESSAGES, TOO_MANY_PICTURES } from "../../../helpers/picture-refusal-errors.js";

const PROVIDER = "openrouter";
const MODEL = "text-only";
const BYTES = "VVNFUi1QSUNUVVJF";
const PICTURES: AttemptInput["pictures"] = [{ mimeType: "image/jpeg", data: BYTES, ref: { id: "a" } }];

/** 아는 거부 문구가 든 오류. */
const http = (status: number) => httpError(status, NO_PICTURES_MESSAGES.openrouter);
/** 사진에 대한 말이 없는 오류. */
const plain = (status: number) => httpError(status, "internal error");
const tool = (name: string): ToolLoopTurn => ({ text: "", wire: "tool_use", end: { kind: "tools", calls: [{ id: `${name}-1`, name, input: {} }] } });
const final: ToolLoopTurn = { text: "done", wire: "end_turn", end: { kind: "final" } };
const SHOT = "bash";
const TEXT = "read_file";

type Step = ToolLoopTurn | (() => never);
const fail = (error: unknown): Step => () => {
  throw error;
};

/** 대본대로 답하는 루프. `events` 는 부른 순서다. */
async function run(script: Step[], options: { pictures?: AttemptInput["pictures"]; memory?: PictureRefusalMemory | null; signal?: AbortSignal; onReplace?: () => void } = {}) {
  const memory = options.memory === null ? undefined : (options.memory ?? new PictureRefusalMemory());
  const logger = new InMemoryStructuredLogger();
  const events: string[] = [];
  const submitted: ToolLoopExecutedResult[][] = [];
  const replaced: string[] = [];
  const unseen = vi.fn();
  let calls = 0;
  const pictures = "pictures" in options ? options.pictures : PICTURES;
  const input: AttemptInput = {
    runId: "r1", sessionId: "s1", attempt: 1, provider: PROVIDER, model: MODEL, history: [], turn: "뭐야?",
    sessionKey: normalizeStoreSessionKey("project:main:test"),
    abortSignal: options.signal ?? new AbortController().signal,
    onPicturesUnseen: unseen,
    ...(pictures ? { pictures } : {}),
  };
  const outcome = await runToolLoop({
    input,
    deps: {
      model: MODEL,
      toolPolicy: allowAllPolicy(),
      toolRegistry: {
        listTools: listKnownTools,
        executeTool: async (name) =>
          name === SHOT ? new PictureToolResult("Saved", [{ mimeType: "image/png", data: "QQ==" }], async () => "PAGE-AS-TEXT") : "plain",
      },
    },
    model: MODEL,
    providerName: PROVIDER,
    logger,
    pictureRefusals: memory,
    callModel: async () => {
      events.push("call");
      const step = script[calls++];
      if (step === undefined) throw new Error("script ran out");
      return typeof step === "function" ? step() : step;
    },
    submitToolResults: (executed) => {
      events.push("submit");
      submitted.push(executed);
    },
    withdrawToolResults: () => {
      events.push("withdraw");
      submitted.pop();
    },
    replaceTurn: (turn) => {
      events.push("replaceTurn");
      replaced.push(turn);
      options.onReplace?.();
    },
  }).then(
    (output) => ({ output, error: undefined }),
    (error: unknown) => ({ output: undefined, error }),
  );
  const logs = (event: string) => logger.snapshot().filter((r) => r.event === event);
  return { ...outcome, events, submitted, replaced, unseen, logs, logger, remembered: memory?.refuses(PROVIDER, MODEL) ?? false };
}

describe("runToolLoop — 사용자 사진의 거부 (T-2230)", () => {
  it.each([400, 404])("B1·B2 첫 요청이 %i 이면 글로 바꿔 한 번 더 부르고, 통하면 기억하고 알린다", async (status) => {
    const t = await run([fail(http(status)), final]);
    expect(t.output?.assistantText).toBe("done");
    expect(t.events).toEqual(["call", "replaceTurn", "call"]);
    expect(t.replaced).toEqual([`뭐야?\n\n${unseenPicturesNote(1)}`]);
    expect(t.unseen.mock.calls).toEqual([["model-takes-none"]]);
    expect(t.remembered).toBe(true);
    expect(t.logs("provider.pictures_retry_as_text").map((r) => r.level)).toEqual(["info"]);
    expect(t.logs("provider.pictures_refused")).toMatchObject([{ level: "warn", provider: PROVIDER, model: MODEL, remembered: true }]);
    expect(JSON.stringify(t.logger.snapshot())).not.toContain(BYTES);
  });

  it.each([[400, 400], [400, 404], [404, 404]])("B3 %i 뒤 다시 %i 이면 첫 오류 그대로 · 기억·알림 없음", async (one, two) => {
    const first = http(one);
    const t = await run([fail(first), fail(http(two)), final]);
    expect(t.error).toBe(first);
    expect(t.events.filter((e) => e === "call")).toHaveLength(2);
    expect(t.remembered).toBe(false);
    expect(t.unseen).not.toHaveBeenCalled();
    expect(t.logs("provider.pictures_refused")).toEqual([]);
  });

  it("B4 다시 부른 것이 다른 이유로 실패하면 그 오류 · 기억·알림 없음", async () => {
    const second = plain(500);
    const t = await run([fail(http(400)), fail(second)]);
    expect(t.error).toBe(second);
    expect(t.remembered).toBe(false);
    expect(t.unseen).not.toHaveBeenCalled();
  });

  it("B5 거부로 읽지 않는 오류는 다시 부르지 않는다", async () => {
    const errors = [...[401, 403, 413, 429].map(http), plain(500), new Error("no images"), Object.assign(new Error("x"), { status: "404" })];
    for (const error of errors) {
      const t = await run([fail(error), final]);
      expect(t.error).toBe(error);
      expect(t.events).toEqual(["call"]);
      expect(t.remembered).toBe(false);
    }
  });

  it.each([400, 404])("B6 사진이 없는 턴의 %i 는 그대로 나간다", async (status) => {
    for (const pictures of [undefined, []]) {
      const error = http(status);
      const t = await run([fail(error), final], { pictures });
      expect(t.error).toBe(error);
      expect(t.events).toEqual(["call"]);
      expect(t.remembered).toBe(false);
    }
  });

  it.each([400, 404])("B7 첫 요청이 통한 뒤의 %i 는 사진 탓이 아니다", async (status) => {
    const error = http(status);
    const t = await run([tool(TEXT), fail(error), final]);
    expect(t.error).toBe(error);
    expect(t.events).toEqual(["call", "submit", "call"]);
    expect(t.remembered).toBe(false);
  });

  it("B8 기억은 거부한 provider·모델 쌍만", async () => {
    const memory = new PictureRefusalMemory();
    await run([fail(http(400)), final], { memory });
    expect(memory.refuses(PROVIDER, "other")).toBe(false);
    expect(memory.refuses("openai", MODEL)).toBe(false);
  });

  it("B9 사용자 사진을 받은 모델이 도구 그림을 거부하면 이 run 안에서만 글로 바꾼다", async () => {
    const t = await run([tool(SHOT), fail(http(400)), tool(SHOT), final]);
    expect(t.output?.assistantText).toBe("done");
    expect(t.events).toEqual(["call", "submit", "call", "withdraw", "submit", "call", "submit", "call"]);
    expect(t.submitted.map((step) => step[0]!.pictures.length)).toEqual([0, 0]);
    expect(t.remembered).toBe(false);
    expect(t.unseen).not.toHaveBeenCalled();
    expect(t.logs("provider.pictures_refused")).toMatchObject([{ remembered: false }]);
  });

  it("B10 사용자 사진이 없으면 도구 그림의 거부를 지금처럼 기억한다", async () => {
    const t = await run([tool(SHOT), fail(http(400)), final], { pictures: undefined });
    expect(t.remembered).toBe(true);
    expect(t.logs("provider.pictures_refused")).toMatchObject([{ remembered: true }]);
  });

  it("B11 도구 그림 뒤의 404 는 거부로 읽지 않는다", async () => {
    for (const pictures of [undefined, PICTURES]) {
      const error = http(404);
      const t = await run([tool(SHOT), fail(error), final], { pictures });
      expect(t.error).toBe(error);
      expect(t.events).not.toContain("withdraw");
    }
  });

  it("B12 거부된 run 의 도구 그림은 처음부터 글이고 알림은 한 번이다", async () => {
    for (const memory of [new PictureRefusalMemory(), null]) {
      const t = await run([fail(http(404)), tool(SHOT), final], { memory });
      expect(t.events).toEqual(["call", "replaceTurn", "call", "submit", "call"]);
      expect(t.submitted[0]![0]!.pictures).toEqual([]);
      expect(t.submitted[0]![0]!.content).toContain("PAGE-AS-TEXT");
      expect(t.unseen.mock.calls).toEqual([["model-takes-none"]]);
    }
  });

  it.each([400, 404])("U1 모르는 문구의 %i 는 이 run 만 글로 답하고 기억하지 않는다", async (status) => {
    const t = await run([fail(httpError(status, TOO_MANY_PICTURES)), final]);
    expect(t.output?.assistantText).toBe("done");
    expect(t.events).toEqual(["call", "replaceTurn", "call"]);
    expect(t.unseen.mock.calls).toEqual([["refused-this-time"]]);
    expect(t.remembered).toBe(false);
    expect(t.logs("provider.pictures_refused")).toMatchObject([{ level: "warn", remembered: false }]);
  });

  it("U2 거부 문구가 든 500 은 글로 바꿔 한 번 더 부르고 기억한다", async () => {
    const t = await run([fail(http(500)), final]);
    expect(t.output?.assistantText).toBe("done");
    expect(t.events).toEqual(["call", "replaceTurn", "call"]);
    expect(t.unseen.mock.calls).toEqual([["model-takes-none"]]);
    expect(t.remembered).toBe(true);
    expect(t.logs("provider.pictures_refused")).toMatchObject([{ remembered: true }]);
  });

  it.each([400, 404])("U3 거부 문구가 든 500 뒤 다시 %i 이면 첫 오류 그대로 · 기억·알림 없음", async (status) => {
    const first = http(500);
    const t = await run([fail(first), fail(http(status)), final]);
    expect(t.error).toBe(first);
    expect(t.events.filter((e) => e === "call")).toHaveLength(2);
    expect(t.remembered).toBe(false);
    expect(t.unseen).not.toHaveBeenCalled();
    expect(t.logs("provider.pictures_refused")).toEqual([]);
  });

  it("U4 거부 문구가 든 500 뒤 문구 없는 500 이면 둘째 오류 · 기억·알림 없음", async () => {
    const second = plain(500);
    const t = await run([fail(http(500)), fail(second)]);
    expect(t.error).toBe(second);
    expect(t.remembered).toBe(false);
    expect(t.unseen).not.toHaveBeenCalled();
  });

  it("U5 사진이 없는 턴의 500 은 거부 문구가 있어도 그대로 나간다", async () => {
    for (const pictures of [undefined, []]) {
      const error = http(500);
      const t = await run([fail(error), final], { pictures });
      expect(t.error).toBe(error);
      expect(t.events).toEqual(["call"]);
    }
  });

  it("U6 첫 요청이 통한 뒤의 500 은 거부 문구가 있어도 사진 탓이 아니다", async () => {
    const error = http(500);
    const t = await run([tool(TEXT), fail(error), final]);
    expect(t.error).toBe(error);
    expect(t.events).toEqual(["call", "submit", "call"]);
    expect(t.remembered).toBe(false);
  });

  it("U7 모르는 문구로 거부된 run 의 도구 그림은 처음부터 글이다", async () => {
    const t = await run([fail(httpError(400, TOO_MANY_PICTURES)), tool(SHOT), final]);
    expect(t.events).toEqual(["call", "replaceTurn", "call", "submit", "call"]);
    expect(t.submitted[0]![0]!.pictures).toEqual([]);
    expect(t.submitted[0]![0]!.content).toContain("PAGE-AS-TEXT");
    expect(t.unseen.mock.calls).toEqual([["refused-this-time"]]);
    expect(t.remembered).toBe(false);
  });

  it.each([400, 500])("S5 사용자 사진을 받은 모델이 도구 그림을 거부 문구의 %i 로 거부해도 기억하지 않는다", async (status) => {
    const t = await run([tool(SHOT), fail(http(status)), final]);
    expect(t.output?.assistantText).toBe("done");
    expect(t.events).toEqual(["call", "submit", "call", "withdraw", "submit", "call"]);
    expect(t.submitted[0]![0]!.pictures).toEqual([]);
    expect(t.remembered).toBe(false);
    expect(t.logs("provider.pictures_refused")).toMatchObject([{ remembered: false }]);
  });

  it("Q4 다시 부르기 전에 중단되면 둘째 요청을 보내지 않는다", async () => {
    const controller = new AbortController();
    const t = await run([fail(http(400)), final], { signal: controller.signal, onReplace: () => controller.abort() });
    expect((t.error as Error).name).toBe("AbortError");
    expect(t.events).toEqual(["call", "replaceTurn"]);
    expect(t.remembered).toBe(false);
  });
});

// 케이스 ID 는 run 20261224_t2257-refused-picture-log 의 design §5.
describe("provider.pictures_refused 가 남기는 칸 (T-2257)", () => {
  const WHERE = { provider: PROVIDER, model: MODEL, sessionKey: normalizeStoreSessionKey("project:main:test") };
  /** 기록 봉투(at·level·event)를 뺀 칸. `toStrictEqual` 로 비교하면 값이 `undefined` 인 칸도 잡힌다. */
  const refusedFields = (t: Awaited<ReturnType<typeof run>>) =>
    t.logs("provider.pictures_refused").map(({ at: _at, level: _level, event: _event, ...fields }) => fields);

  it("G1 실측된 Gemini 거부: 아는 문구라 기억하면 글이 남지 않고, 기억하지 않는 갈래에서는 본문이 남는다", async () => {
    const gemini = () => Object.assign(new Error(GEMINI_REFUSAL_BODY), { status: 400 });

    const remembered = await run([fail(gemini()), final]);
    expect(refusedFields(remembered)).toStrictEqual([{ ...WHERE, remembered: true }]);

    // 사용자 사진을 받은 뒤 도구 그림을 거부하면 아는 문구여도 기억하지 않는다(S5).
    const notRemembered = await run([tool(SHOT), fail(gemini()), final]);
    expect(refusedFields(notRemembered)).toStrictEqual([{ ...WHERE, remembered: false, status: 400, error: GEMINI_REFUSAL_BODY }]);
    expect(GEMINI_REFUSAL_BODY).toContain("INVALID_ARGUMENT");
  });

  it("G2 도구 그림을 아는 문구로 거부하면 칸이 늘지 않는다", async () => {
    const t = await run([tool(SHOT), fail(http(400)), final], { pictures: undefined });
    expect(refusedFields(t)).toStrictEqual([{ ...WHERE, remembered: true }]);
  });

  it("G3 사용자 사진을 모르는 문구로 거부하면 첫 오류를 가려서 남긴다", async () => {
    const body = "Ab3".repeat(14).slice(0, 40);
    const first = httpError(400, `${TOO_MANY_PICTURES} ${"sk" + "-" + body}`);
    const t = await run([fail(first), final]);
    expect(refusedFields(t)).toStrictEqual([{ ...WHERE, remembered: false, status: 400, error: maskCredentials(first.message).masked }]);
    const everything = JSON.stringify(t.logger.snapshot());
    expect(everything).not.toContain(body);
    expect(everything).not.toContain(BYTES);
  });

  it("G4 도구 그림을 모르는 문구로 거부해도 같은 칸이 남는다", async () => {
    const t = await run([tool(SHOT), fail(httpError(400, TOO_MANY_PICTURES)), final], { pictures: undefined });
    expect(refusedFields(t)).toStrictEqual([{ ...WHERE, remembered: false, status: 400, error: `400 ${TOO_MANY_PICTURES}` }]);
  });

  it("G5 메시지가 없는 거부에도 답은 그대로 나간다", async () => {
    const t = await run([fail({ status: 400 }), final]);
    expect(t.output?.assistantText).toBe("done");
    expect(refusedFields(t)).toMatchObject([{ remembered: false, status: 400 }]);
  });
});

type Hooks = Parameters<typeof runToolLoop>[0];

it("F3 사진을 되돌리는 훅은 빠뜨릴 수 없다 (typecheck:test 가 본다)", () => {
  const { replaceTurn: _replaceTurn, ...without } = {} as Hooks;
  // @ts-expect-error — `replaceTurn` 은 필수다
  const hooks: Hooks = without;
  void hooks;
});

it("T-2258 K1 콜백은 이유 없이 부를 수 없다 (typecheck:test 가 본다)", () => {
  const notify: NonNullable<AttemptInput["onPicturesUnseen"]> = () => {};
  // @ts-expect-error — 이유는 필수다
  const call = () => notify();
  void call;
});

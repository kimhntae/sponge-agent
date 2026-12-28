import { describe, expect, it } from "vitest";
import { runToolLoop } from "../../../../src/adapters/providers/_common/run-loop.js";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import { PictureToolResult } from "../../../../src/contracts/tools/tool-picture.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { allowAllPolicy } from "../../../helpers/allow-all-policy.js";
import { listKnownTools } from "../../../helpers/listed-tools.js";
import { LAST_TEXT_CASES } from "../../../helpers/last-text-cases.js";
import { turnOf, type TurnSpec } from "../../../helpers/tool-loop-turn.js";

// T-1995 — 공용 루프가 턴 사이의 글을 나눈다. 화면에 흘린 조각을 이은 글과 돌려주는 글은 늘 같다.

const MAX_TURNS = 40;
/** 한 턴: 흘리는 조각들과 끝난 모양. */
type Turn = { deltas: string[]; tool?: boolean; cutOff?: TurnSpec["cutOff"] };

async function run(script: (index: number) => Turn | Error, options: { picture?: boolean } = {}) {
  const chunks: string[] = [];
  let calls = 0;
  const input: AttemptInput = {
    runId: "r1", sessionId: "s1", attempt: 1, provider: "fake", model: "m1", history: [], turn: "hi",
    sessionKey: normalizeStoreSessionKey("project:main:test"), abortSignal: new AbortController().signal, workingDir: "/tmp",
  };
  const output = await runToolLoop({
    input,
    deps: {
      model: "m1",
      toolPolicy: allowAllPolicy(),
      toolRegistry: {
        listTools: listKnownTools,
        executeTool: async () =>
          options.picture ? new PictureToolResult("Saved", [{ mimeType: "image/jpeg", data: "QQ==" }], async () => "TEXT") : "ok",
      },
    },
    model: "m1",
    providerName: "fake",
    onChunk: (text) => chunks.push(text),
    callModel: async (_turn, _wrapUp, onText) => {
      const step = script(calls++);
      if (step instanceof Error) throw step;
      for (const delta of step.deltas) onText(delta);
      return turnOf({
        text: step.deltas.join(""),
        toolCalls: step.tool ? [{ id: `c${String(calls)}`, name: "bash", input: {} }] : [],
        ...(step.cutOff ? { cutOff: step.cutOff } : {}),
      });
    },
    submitToolResults: () => undefined,
    replaceTurn: () => undefined,
    withdrawToolResults: () => undefined,
  });
  expect(chunks.join("")).toBe(output.assistantText);
  return { output, chunks, calls };
}

const list = (...turns: Array<Turn | Error>) => (index: number) => turns[index] ?? new Error("script ran out");

describe("runToolLoop — 턴 사이의 글 (T-1995)", () => {
  it("도구 턴이 바뀌는 자리에만 빈 줄이 든다 — 한 턴 안의 조각 사이에는 없다", async () => {
    const r = await run(list({ deltas: ["계속 ", "내려", "보겠습니다."], tool: true }, { deltas: ["21", "페이지", "입니다."] }));
    expect(r.output.assistantText).toBe("계속 내려보겠습니다.\n\n21페이지입니다.");
    expect(r.chunks).toEqual(["계속 ", "내려", "보겠습니다.", "\n\n21", "페이지", "입니다."]);
  });

  it("글 없는 턴은 구분을 더하지 않고, 그 앞뒤의 글은 한 번만 나뉜다", async () => {
    const r = await run(
      list({ deltas: [], tool: true }, { deltas: ["A"], tool: true }, { deltas: [], tool: true }, { deltas: [" "], tool: true }, { deltas: ["B"], tool: true }, { deltas: ["C"] }),
    );
    expect(r.output.assistantText).toBe("A\n\nB\n\nC");
  });

  it("마지막 턴에 글이 없으면 끝에 빈 줄이 남지 않는다", async () => {
    const r = await run(list({ deltas: ["A"], tool: true }, { deltas: [] }));
    expect(r.output).toMatchObject({ assistantText: "A", cutOff: "empty" });
  });

  it("턴 상한의 마무리 글도 나뉜다", async () => {
    const r = await run((i) => (i < MAX_TURNS ? { deltas: i === 0 ? ["A"] : [], tool: true } : { deltas: ["본 ", "값"] }));
    expect(r.calls).toBe(MAX_TURNS + 1);
    expect(r.output).toMatchObject({ assistantText: "A\n\n본 값", cutOff: "turn-limit" });
  });

  it("출력 한도로 잘린 턴: 앞 턴과만 나뉘고 잘린 글 끝에는 아무것도 붙지 않는다", async () => {
    const r = await run(list({ deltas: ["A"], tool: true }, { deltas: ["문장 중", "간에서"], cutOff: "output-limit" }));
    expect(r.output).toMatchObject({ assistantText: "A\n\n문장 중간에서", cutOff: "output-limit" });
    expect(r.calls).toBe(2);
  });

  it("그림 거절로 다시 부른 턴도 구분은 한 번", async () => {
    const refused = Object.assign(new Error("no images"), { status: 400 });
    const r = await run(list({ deltas: ["A"], tool: true }, refused, { deltas: ["B"] }), { picture: true });
    expect(r.output.assistantText).toBe("A\n\nB");
  });
});

describe("runToolLoop — 마지막 글이 시작하는 자리 (T-2002)", () => {
  const say = (text: string, tool = true): Turn => ({ deltas: text === "" ? [] : [...text], ...(tool ? { tool } : {}) });

  it.each(LAST_TEXT_CASES)("E1·R1~R3 턴 $turns", async ({ turns, assistantText, lastTextStart }) => {
    const r = await run(list(...turns.map((text, i) => say(text, i < turns.length - 1))));
    expect({ assistantText: r.output.assistantText, lastTextStart: r.output.lastTextStart }).toEqual({ assistantText, lastTextStart });
    expect("lastTextStart" in r.output).toBe(lastTextStart !== undefined);
    if (turns.at(-1) === "") expect(r.output.cutOff).toBe("empty");
  });

  it("R4 턴 상한의 마무리 글이 마지막 글이다", async () => {
    const r = await run((i) => (i < MAX_TURNS ? say(i === 0 ? "A" : "") : say("본 값", false)));
    expect(r.output).toMatchObject({ assistantText: "A\n\n본 값", lastTextStart: 3, cutOff: "turn-limit" });
  });

  it.each<[string, Turn | Error]>([
    ["비면", { deltas: [] }],
    ["실패하면", new Error("boom")],
  ])("R5 마무리 글이 %s 그 앞의 마지막 글이다", async (_name, wrapUp) => {
    const r = await run((i) => (i < MAX_TURNS ? say(["A", "B"][i] ?? "") : wrapUp));
    expect(r.output).toMatchObject({ assistantText: "A\n\nB", lastTextStart: 3, cutOff: "turn-limit" });
  });

  it("R6 출력 한도로 잘린 글도, 그림 거절 뒤 다시 부른 글도 마지막 글이다", async () => {
    const cut = await run(list(say("A"), { deltas: ["B"], cutOff: "output-limit" }));
    expect(cut.output).toMatchObject({ lastTextStart: 3, cutOff: "output-limit" });
    const refused = Object.assign(new Error("no images"), { status: 400 });
    const again = await run(list(say("A"), refused, say("B", false)), { picture: true });
    expect(again.output).toMatchObject({ assistantText: "A\n\nB", lastTextStart: 3 });
  });
});

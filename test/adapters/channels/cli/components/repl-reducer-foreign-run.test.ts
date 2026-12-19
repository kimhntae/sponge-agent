import { describe, it, expect } from "vitest";
import { createReplReducer, initialState, isInputActive, type ReplState } from "../../../../../src/adapters/channels/cli/components/repl-reducer.js";
import { restoreEntries } from "../../../../../src/adapters/channels/cli/restore-entries.js";
import { cliText } from "../../../../../src/adapters/channels/cli/cli-text.js";

/**
 * T-233 — 같은 세션의 다른 창이 낸 run 의 시작은 그 입력 줄을 그리고, 이 창의 대기 메시지는 건드리지 않는다.
 */
const reduce = createReplReducer(cliText("ko").repl);
const queued = (texts: string[]): ReplState => ({ ...initialState(), queuedMessages: texts });
const userLines = (state: ReplState) => state.entries.filter((e) => e.type === "user").map((e) => (e as { text: string }).text);

describe("replReducer — 남의 run 시작 (T-233)", () => {
  it("R1 foreign 없는 RUN_START 는 지금처럼 내 대기 메시지를 사용자 줄로 꺼낸다", () => {
    const next = reduce(queued(["내 말"]), { type: "RUN_START" });
    expect(userLines(next)).toEqual(["내 말"]);
    expect(next.queuedMessages).toEqual([]);
  });

  it("R2 foreign RUN_START 는 남의 입력을 사용자 줄로 그리고 내 대기열은 그대로, 실행 중이 된다", () => {
    const next = reduce(queued(["내 말"]), { type: "RUN_START", foreign: { input: "남의 말" } });
    expect(userLines(next)).toEqual(["남의 말"]);
    expect(next.queuedMessages).toEqual(["내 말"]);
    expect(next.isRunning).toBe(true);
  });

  it("R3 input 없는 foreign RUN_START 는 사용자 줄을 더하지 않고 대기열도 그대로다", () => {
    const next = reduce(queued(["내 말"]), { type: "RUN_START", foreign: {} });
    expect(next.entries).toEqual([]);
    expect(next.queuedMessages).toEqual(["내 말"]);
    expect(next.isRunning).toBe(true);
  });

  it("R4 남의 run → 끝 → 내 run 순서면 두 줄이 한 번씩, 그 순서대로 남는다", () => {
    let state = reduce(queued(["내 말"]), { type: "RUN_START", foreign: { input: "남의 말" } });
    state = reduce(state, { type: "RUN_END" });
    state = reduce(state, { type: "RUN_START" });
    expect(userLines(state)).toEqual(["남의 말", "내 말"]);
    expect(state.queuedMessages).toEqual([]);
  });
});

const assistantLines = (state: ReplState) =>
  state.entries.filter((e) => e.type === "assistant").map((e) => (e as { text: string }).text);

describe("replReducer — 다른 자리 run 의 채널 표시와 놓기 (T-950)", () => {
  it("C3 채널 telegram 인 남의 run 은 사용자 줄과 확정 답 모두 [telegram] 표시를 단다", () => {
    let state = reduce(initialState(), { type: "RUN_START", foreign: { input: "질문", channel: "telegram" } });
    state = reduce(state, { type: "CHUNK", fullText: "앞" });
    state = reduce(state, { type: "TOOL_START", toolUseId: "t1", toolName: "bash" });
    state = reduce(state, { type: "CHUNK", fullText: "앞뒤" });
    state = reduce(state, { type: "RUN_END" });

    expect(userLines(state)).toEqual(["[telegram] 질문"]);
    expect(assistantLines(state)).toEqual(["[telegram] 앞", "[telegram] 뒤"]);
  });

  it("C3 채널 cli·없음인 남의 run 은 지금(R2)과 같은 표시 없는 줄이다", () => {
    for (const foreign of [{ input: "남의 말", channel: "cli" }, { input: "남의 말" }]) {
      let state = reduce(initialState(), { type: "RUN_START", foreign });
      state = reduce(state, { type: "CHUNK", fullText: "답" });
      state = reduce(state, { type: "RUN_END" });
      expect(userLines(state)).toEqual(["남의 말"]);
      expect(assistantLines(state)).toEqual(["답"]);
    }
  });

  it("C3 남의 telegram run 뒤의 내 run 답에는 표시가 없다", () => {
    let state = reduce(queued(["내 말"]), { type: "RUN_START", foreign: { input: "질문", channel: "telegram" } });
    state = reduce(state, { type: "RUN_END" });
    state = reduce(state, { type: "RUN_START" });
    state = reduce(state, { type: "CHUNK", fullText: "내 답" });
    state = reduce(state, { type: "RUN_END" });
    expect(userLines(state)).toEqual(["[telegram] 질문", "내 말"]);
    expect(assistantLines(state)).toEqual(["내 답"]);
  });

  it("C4 같은 턴은 실시간 경로와 대화 전환(CONVERSATION_CHANGED) 경로의 사용자 줄·답 줄 텍스트가 같다", () => {
    let live = reduce(initialState(), { type: "RUN_START", foreign: { input: "질문", channel: "telegram" } });
    live = reduce(live, { type: "CHUNK", fullText: "답" });
    live = reduce(live, { type: "RUN_END" });

    const restored = reduce(initialState(), {
      type: "CONVERSATION_CHANGED", why: "resume",
      entries: restoreEntries([
        { role: "user", text: "질문", channel: "telegram" },
        { role: "assistant", text: "답", channel: "telegram" },
      ] as never, cliText("ko").restoredToolCutOff),
    });

    const texts = (state: ReplState) => state.entries.map((e) => (e as { text: string }).text);
    expect(texts(live)).toEqual(texts(restored));
  });

  it("C6 FOREIGN_RUN_LEFT 는 줄을 바꾸지 않고 진행 상태만 끈다 — 다음 내 run 은 대기 메시지를 바로 꺼낸다", () => {
    let state = reduce(initialState(), { type: "RUN_START", foreign: { input: "질문", channel: "telegram" } });
    state = reduce(state, { type: "CHUNK", fullText: "진행 중" });
    state = reduce(state, { type: "THINKING_CHUNK", text: "생각" });
    const before = state.entries;

    state = reduce(state, { type: "FOREIGN_RUN_LEFT" });

    expect(state.entries).toEqual(before);
    expect(state.isRunning).toBe(false);
    expect(state.currentAssistantText).toBe("");
    expect(state.thinkingText).toBeNull();
    expect(state.runChannel).toBeUndefined();
    expect(isInputActive(state)).toBe(true);

    state = reduce({ ...state, queuedMessages: ["내 말"] }, { type: "RUN_START" });
    expect(userLines(state).at(-1)).toBe("내 말");
    expect(state.queuedMessages).toEqual([]);
  });
});

describe("replReducer — 도중에 붙은 창의 남의 run (T-1004)", () => {
  it("L10 입력 없이 채널만 온 남의 run(따라잡기 모양)은 사용자 줄 없이 답 줄에 [telegram] 표시를 단다", () => {
    let state = reduce(initialState(), { type: "RUN_START", foreign: { channel: "telegram" } });
    state = reduce(state, { type: "CHUNK", fullText: "이어진 답" });
    state = reduce(state, { type: "RUN_END" });

    expect(userLines(state)).toEqual([]);
    expect(assistantLines(state)).toEqual(["[telegram] 이어진 답"]);
  });

  it("L12 그 뒤의 내 run 답에는 표시가 남지 않는다", () => {
    let state = reduce(queued(["내 말"]), { type: "RUN_START", foreign: { channel: "telegram" } });
    state = reduce(state, { type: "RUN_END" });
    state = reduce(state, { type: "RUN_START" });
    state = reduce(state, { type: "CHUNK", fullText: "내 답" });
    state = reduce(state, { type: "RUN_END" });

    expect(assistantLines(state)).toEqual(["내 답"]);
  });
});


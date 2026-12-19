/**
 * T-239 — 도구 호출 전 모델 문장은 화면에 별도 줄로 남는다.
 *
 * `CHUNK.fullText` 는 run 시작부터 누적된 전체 텍스트다. 예전 reducer 는 도구를 넘어 그대로 이어 붙여
 * 도구 전 `1~5` 와 도구 뒤 `6~10` 이 `…4\n56\n7…` 한 항목으로, 그것도 도구 블록 아래에 확정됐다
 * (10-28 로그 F-3). 이제 도구 시작에서 끊어 도구 전 문장이 도구 항목 앞에 확정되고, 도구 뒤 텍스트는
 * 새 항목으로 시작한다. 케이스 번호는 design §5 의 C1~C11.
 */
import { describe, it, expect } from "vitest";
import {
  createReplReducer,
  initialState,
  type ReplAction,
  type ReplState,
} from "../../../../../src/adapters/channels/cli/components/repl-reducer.js";
import { cliText } from "../../../../../src/adapters/channels/cli/cli-text.js";
import type { ChatEntry } from "../../../../../src/adapters/channels/cli/components/ChatLog.js";
import { selectSettledEntries } from "../../../../../src/adapters/channels/cli/components/settled-entries.js";

const replReducer = createReplReducer(cliText("ko").repl);

function run(actions: ReplAction[], from: ReplState = initialState()) {
  let state = from;
  const history: ChatEntry[][] = [state.entries];
  for (const action of actions) {
    state = replReducer(state, action);
    history.push(state.entries);
  }
  return { state, history };
}

/** assistant 항목은 본문으로, 도구 항목은 `tool:<id>` 로 줄인 순서. */
function shape(entries: readonly ChatEntry[]): string[] {
  return entries
    .filter((e) => e.type === "assistant" || e.type === "tool")
    .map((e) => (e.type === "assistant" ? e.text : e.type === "tool" ? `tool:${e.toolUseId}` : ""));
}

const PRE = "1\n2\n3\n4\n5";
const POST = "6\n7\n8\n9\n10";

const toolTurn: ReplAction[] = [
  { type: "RUN_START" },
  { type: "CHUNK", fullText: PRE },
  { type: "TOOL_START", toolUseId: "t1", toolName: "bash" },
  { type: "TOOL_DONE", toolUseId: "t1", isError: false, output: "" },
  { type: "CHUNK", fullText: PRE + POST },
  { type: "RUN_END" },
];

describe("T-239 도구 호출 앞에서 진행 중 텍스트를 끊는다", () => {
  it("C1 도구 시작에서 도구 전 문장이 도구 항목 앞 assistant 항목으로 확정되고 진행 중 텍스트는 빈다", () => {
    const { state } = run(toolTurn.slice(0, 3));
    expect(shape(state.entries)).toEqual([PRE, "tool:t1"]);
    expect(state.currentAssistantText).toBe("");
  });

  it("C2 도구 뒤 최종 답은 새 항목으로 확정되고 두 문장이 한 줄로 붙지 않는다", () => {
    const { state } = run(toolTurn);
    expect(shape(state.entries)).toEqual([PRE, "tool:t1", POST]);
    const texts = state.entries.flatMap((e) => (e.type === "assistant" ? [e.text] : []));
    expect(texts.some((t) => t.includes("56"))).toBe(false);
    expect(texts.join("")).toBe(PRE + POST);
  });

  it("C2' 도구 뒤 진행 중 텍스트에는 도구 전 문장이 다시 섞이지 않는다", () => {
    const { state } = run(toolTurn.slice(0, 5));
    expect(state.currentAssistantText).toBe(POST);
  });

  it("C3 같은 구간에서 도구가 연달아 시작돼도 assistant 항목은 하나뿐이다", () => {
    const { state } = run([
      { type: "RUN_START" },
      { type: "CHUNK", fullText: "a" },
      { type: "TOOL_START", toolUseId: "t1", toolName: "read_file" },
      { type: "TOOL_START", toolUseId: "t2", toolName: "read_file" },
    ]);
    expect(shape(state.entries)).toEqual(["a", "tool:t1", "tool:t2"]);
  });

  it("C4 텍스트 없이 도구만 부른 뒤 답한 턴은 assistant 항목이 답 하나뿐이다", () => {
    const { state } = run([
      { type: "RUN_START" },
      { type: "TOOL_START", toolUseId: "t1", toolName: "bash" },
      { type: "TOOL_DONE", toolUseId: "t1", isError: false },
      { type: "CHUNK", fullText: "끝" },
      { type: "RUN_END" },
    ]);
    expect(shape(state.entries)).toEqual(["tool:t1", "끝"]);
  });

  it("C5 도구를 쓴 run 뒤의 새 run 은 첫 글자부터 그대로 보인다", () => {
    const { state } = run([...toolTurn, { type: "RUN_START" }, { type: "CHUNK", fullText: "안녕" }]);
    expect(state.currentAssistantText).toBe("안녕");
  });

  it.each(["clear", "resume"] as const)(
    "C6 도구를 쓴 run 도중 대화 전환(%s) 뒤의 조각은 처음부터 보인다",
    (type) => {
      const reset: ReplAction = { type: "CONVERSATION_CHANGED", why: type, entries: [] };
      const { state } = run([...toolTurn.slice(0, 3), reset, { type: "CHUNK", fullText: "x" }]);
      expect(state.currentAssistantText).toBe("x");
    },
  );

  it("C7 매 단계의 항목 목록은 이전 목록을 접두로 유지한다(append-only)", () => {
    const { history } = run([
      ...toolTurn.slice(0, 4),
      { type: "CHUNK", fullText: PRE + "b" },
      { type: "TOOL_START", toolUseId: "t2", toolName: "bash" },
      { type: "TOOL_START", toolUseId: "t3", toolName: "bash" },
      { type: "RUN_END" },
    ]);
    // 도구 항목은 끝날 때 상태가 제자리에서 바뀐다(기존 동작) — 그래서 내용이 아니라 항목 id 의 순서와
    // `<Static>` 으로 확정 출력되는 목록(selectSettledEntries)이 뒤에만 자라는지를 본다.
    for (let i = 1; i < history.length; i++) {
      const prevIds = history[i - 1]!.map((e) => e.id);
      expect(history[i]!.map((e) => e.id).slice(0, prevIds.length)).toEqual(prevIds);
      const prevSettled = selectSettledEntries(history[i - 1]!).map((e) => e.id);
      expect(selectSettledEntries(history[i]!).map((e) => e.id).slice(0, prevSettled.length)).toEqual(prevSettled);
    }
  });

  it("C8 도구 없는 턴은 지금처럼 전체 텍스트가 assistant 항목 하나로 확정된다", () => {
    const { state } = run([
      { type: "RUN_START" },
      { type: "CHUNK", fullText: "가" },
      { type: "CHUNK", fullText: "가나" },
      { type: "RUN_END" },
    ]);
    expect(shape(state.entries)).toEqual(["가나"]);
  });

  it("C9 공백만 있는 조각은 항목을 만들지 않고 진행 중 텍스트만 비운다", () => {
    const { state } = run([
      { type: "RUN_START" },
      { type: "CHUNK", fullText: "  \n" },
      { type: "TOOL_START", toolUseId: "t1", toolName: "bash" },
    ]);
    expect(shape(state.entries)).toEqual(["tool:t1"]);
    expect(state.currentAssistantText).toBe("");
  });

  it("C10 확정된 도구 전 문장은 원문 그대로다(앞뒤 공백을 다듬지 않는다)", () => {
    const { state } = run([
      { type: "RUN_START" },
      { type: "CHUNK", fullText: "  들여쓰기\n" },
      { type: "TOOL_START", toolUseId: "t1", toolName: "bash" },
    ]);
    expect(shape(state.entries)).toEqual(["  들여쓰기\n", "tool:t1"]);
  });

  it("C11 도구 직후 다음 조각 전에는 진행 중 텍스트가 비어 있다(generating 라벨이 꺼진다)", () => {
    const { state } = run(toolTurn.slice(0, 4));
    expect(state.currentAssistantText).toBe("");
  });
});

/**
 * 보류한 메시지가 새 메시지로 바뀌면 "보내지 않았다"고 알린다 (T-2277) — run 20261225_held-message-replaced-notice §5 H1~H9.
 * 보관 칸은 하나다. 저장된 모델이 없어 막힌 메시지가 재전송되기 전에 다른 메시지가 또 막히면 앞 것은 나가지 않는다.
 */
import { describe, expect, it } from "vitest";
import { cliText } from "../../../../../src/adapters/channels/cli/cli-text.js";
import { createReplReducer, initialState, mismatchResendMessage } from "../../../../../src/adapters/channels/cli/components/repl-reducer.js";
import type { ReplAction, ReplState } from "../../../../../src/adapters/channels/cli/components/repl-reducer.js";

const KO = cliText("ko").repl;
const EN = cliText("en").repl;
const reduceKo = createReplReducer(KO);
const NOTICE = `⚠️ ${KO.heldMessageReplaced}`;
const WARNING = `⚠️ ${KO.savedModelUnavailable("p/gone")}`;

const blocked = (originalMessage: string): ReplAction => ({
  type: "DEFAULT_MODEL_MISMATCH_BLOCKED",
  savedProfileId: "p/gone",
  fallbackProfileId: "p/alpha",
  profiles: [],
  originalMessage,
});
const held = (originalMessage: string) => ({ savedProfileId: "p/gone", fallbackProfileId: "p/alpha", originalMessage });
const typed = (text: string): ReplAction => ({ type: "ADD_USER_ENTRY", text });
const queue = (text: string): ReplAction => ({ type: "QUEUE_MESSAGE", text });
const rejected = (text: string): ReplAction => ({ type: "QUEUED_SEND_REJECTED", text, reason: "default-model-mismatch" });
const chosen: ReplAction = { type: "MODEL_SET", profileId: "p/alpha", modelDisplay: "alpha" };
const closed: ReplAction = { type: "MODEL_PICKER_CLOSE" };

const play = (state: ReplState, actions: readonly ReplAction[], reduce = reduceKo): ReplState => actions.reduce(reduce, state);
const lines = (state: ReplState, from = 0): string[] =>
  state.entries.slice(from).map((e) => `${e.type}:${"text" in e ? e.text : ""}`);
const userLines = (state: ReplState): string[] => lines(state).filter((line) => line.startsWith("user:"));
const running = (): ReplState => ({ ...initialState(), isRunning: true });

/** The state after `last`, and the lines it alone added. */
function added(before: ReplState, last: ReplAction, reduce = reduceKo): { state: ReplState; lines: string[] } {
  const state = reduce(before, last);
  return { state, lines: lines(state, before.entries.length) };
}

describe("보류한 메시지가 새 메시지로 바뀔 때 (T-2277)", () => {
  it("H1 처음 막히면 경고만 나온다", () => {
    const r = added(play(initialState(), [typed("A")]), blocked("A"));
    expect(r.lines).toEqual([`system:${WARNING}`]);
    expect(r.state.pendingModelMismatch).toEqual(held("A"));
  });

  it("H2 쉬는 중 보낸 글이 바뀌면 경고 앞에 알림이 나오고, 남아 있는 줄은 겹치지 않는다", () => {
    const r = added(play(initialState(), [typed("A"), blocked("A"), closed, typed("B")]), blocked("B"));
    expect(r.lines).toEqual([`system:${NOTICE}`, `system:${WARNING}`]);
    expect(userLines(r.state)).toEqual(["user:A", "user:B"]);
    expect(r.state.pendingModelMismatch).toEqual(held("B"));
    expect(r.state.modal?.kind).toBe("model-picker");
  });

  const queuedThenReplaced = (a: string, b: string, reduce = reduceKo) =>
    added(play(running(), [queue(a), queue(b), blocked(a), rejected(a)], reduce), blocked(b), reduce);

  it("H3 대기열에서 지워진 글이 바뀌면 그 줄을 되살리고 알린다", () => {
    const r = queuedThenReplaced("A", "B");
    expect(r.lines).toEqual(["user:A", `system:${NOTICE}`, `system:${WARNING}`]);
    expect(r.state.pendingModelMismatch).toEqual(held("B"));
  });

  it("H4 이어서 새 글의 대기열 줄도 지워지면 그 표시는 새 글에만 붙는다", () => {
    const s = reduceKo(queuedThenReplaced("A", "B").state, rejected("B"));
    expect(s.queuedMessages).toEqual([]);
    expect(s.pendingModelMismatch).toEqual({ ...held("B"), lineDropped: true });
    expect(userLines(s)).toEqual(["user:A"]);
  });

  it("H5 같은 글자를 다시 보냈어도 알린다", () => {
    const idle = added(play(initialState(), [typed("hello"), blocked("hello"), closed, typed("hello")]), blocked("hello"));
    expect(idle.lines).toEqual([`system:${NOTICE}`, `system:${WARNING}`]);
    expect(userLines(idle.state)).toHaveLength(2);
    expect(queuedThenReplaced("hello", "hello").lines).toEqual(["user:hello", `system:${NOTICE}`, `system:${WARNING}`]);
  });

  it("H6 모델을 골라 재전송한 글이 또 막히면 버려진 것이 없어 알리지 않는다", () => {
    const r = added(play(initialState(), [typed("A"), blocked("A"), chosen]), blocked("A"));
    expect(r.lines).toEqual([`system:${WARNING}`]);
    expect(userLines(r.state)).toEqual(["user:A"]);
  });

  it.each([
    ["줄이 남은 글", initialState(), [typed("A"), blocked("A")]],
    ["줄이 지워진 글", running(), [queue("A"), blocked("A"), rejected("A")]],
  ] as const)("H7 대화를 바꾼 뒤 막히면 옛 대화의 글을 말하지 않는다 — %s", (_name, start, before) => {
    const moved = play(start, [...before, { type: "CONVERSATION_CHANGED", why: "clear", entries: [] }]);
    const r = added(moved, blocked("B"));
    expect(r.lines).toEqual([`system:${WARNING}`]);
    expect(userLines(r.state)).toEqual([]);
  });

  it("H8 셋이 잇달아 막히면 바뀔 때마다 알리고, 재전송 대상은 마지막 글이다", () => {
    const s = play(initialState(), ["A", "B", "C"].flatMap((text) => [typed(text), blocked(text)]));
    expect(lines(s).filter((line) => line === `system:${NOTICE}`)).toHaveLength(2);
    const after = reduceKo(s, chosen);
    expect(mismatchResendMessage(s.pendingModelMismatch, after.pendingModelMismatch)).toBe("C");
  });

  it("H9 두 언어의 문구", () => {
    expect(KO.heldMessageReplaced).toBe("앞서 보류한 메시지는 보내지 않았습니다 — 필요하면 다시 보내세요.");
    expect(EN.heldMessageReplaced).toBe("The message held earlier was not sent — send it again if needed.");
    const system = queuedThenReplaced("A", "B", createReplReducer(EN)).lines.filter((line) => line.startsWith("system:"));
    expect(system).toHaveLength(2);
    expect(system.join("")).not.toMatch(/[가-힣]/);
  });
});

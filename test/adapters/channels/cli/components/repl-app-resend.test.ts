import { describe, it, expect } from "vitest";
import { shownLine } from "../../../../../src/adapters/channels/cli/outgoing.js";
import { resendAfterMismatch } from "../../../../../src/adapters/channels/cli/components/queued-send.js";
import { createReplReducer, initialState, mismatchResendMessage } from "../../../../../src/adapters/channels/cli/components/repl-reducer.js";
import type { ReplAction, ReplState } from "../../../../../src/adapters/channels/cli/components/repl-reducer.js";
import type { ChatSendRejection } from "../../../../../src/adapters/channels/cli/ws-repl-client.js";
import { cliText } from "../../../../../src/adapters/channels/cli/cli-text.js";

const reduce = createReplReducer(cliText("ko").repl);
const MISMATCH: ReplAction = { type: "DEFAULT_MODEL_MISMATCH_BLOCKED", savedProfileId: "a", fallbackProfileId: "b", profiles: [], originalMessage: "hello" };

/** Runs the re-send against a live reducer; `rejectWith` makes the gateway refuse the re-sent message too. */
function resend(state: ReplState, rejectWith?: ChatSendRejection) {
  let s = state;
  const sends: string[] = [];
  const models: (string | undefined)[] = [];
  const dispatch = (a: ReplAction) => { s = reduce(s, a); };
  const prev = s.pendingModelMismatch!;
  s = reduce(s, { type: "MODEL_SET", profileId: "b", modelDisplay: "b" });
  expect(mismatchResendMessage(prev, s.pendingModelMismatch)).toBe("hello");
  // The gateway's answer comes after the send returns, as on a real socket.
  let answer: (() => void) | undefined;
  resendAfterMismatch(prev, {
    sendMessage: (message, model, _onNotSent, onRejected) => {
      sends.push(shownLine(message));
      models.push(model);
      if (rejectWith !== undefined) answer = () => onRejected?.(rejectWith);
      return true;
    },
    dispatch,
    pickedModel: s.pickedModel,
    isRunning: s.isRunning,
  });
  answer?.();
  return { state: s, sends, models };
}

const userLines = (s: ReplState) => s.entries.filter((e) => e.type === "user").map((e) => ("text" in e ? e.text : ""));

describe("T-430 모델 불일치 해소 뒤 재전송의 줄", () => {
  it("E1 쉬는 중 보낸 글은 줄을 더하지 않고 다시 보낸다 (줄 1개)", () => {
    let s = reduce(initialState(), { type: "ADD_USER_ENTRY", text: "hello" });
    s = reduce(s, MISMATCH);
    const r = resend(s);
    expect(r.sends).toEqual(["hello"]);
    expect(userLines(r.state)).toEqual(["hello"]);
    expect(r.state.queuedMessages).toEqual([]);
  });

  it("E2 대기열 줄이 지워졌고 아직 실행 중이면 새 대기열 줄로 보낸다", () => {
    let s = reduce({ ...initialState(), isRunning: true }, { type: "QUEUE_MESSAGE", text: "hello" });
    s = reduce(s, MISMATCH);
    s = reduce(s, { type: "QUEUED_SEND_REJECTED", text: "hello", reason: "default-model-mismatch" });
    expect(s.queuedMessages).toEqual([]);
    const r = resend(s);
    expect(r.sends).toEqual(["hello"]);
    expect(r.state.queuedMessages).toEqual(["hello"]);
    expect(userLines(r.state)).toEqual([]);
  });

  it("E3 대기열 줄이 지워졌고 이제 쉬는 중이면 사용자 줄을 그리고 보낸다", () => {
    let s = reduce({ ...initialState(), isRunning: true }, { type: "QUEUE_MESSAGE", text: "hello" });
    s = reduce(s, MISMATCH);
    s = reduce(s, { type: "QUEUED_SEND_REJECTED", text: "hello", reason: "default-model-mismatch" });
    s = { ...s, isRunning: false };
    const r = resend(s);
    expect(r.sends).toEqual(["hello"]);
    expect(userLines(r.state)).toEqual(["hello"]);
    expect(r.state.queuedMessages).toEqual([]);
  });

  it("E4 다시 보낸 대기열 줄이 또 거부되면 같은 규칙으로 닫힌다 (줄이 남거나 겹치지 않는다)", () => {
    let s = reduce({ ...initialState(), isRunning: true }, { type: "QUEUE_MESSAGE", text: "hello" });
    s = reduce(s, MISMATCH);
    s = reduce(s, { type: "QUEUED_SEND_REJECTED", text: "hello", reason: "default-model-mismatch" });
    const r = resend(s, "project-deleted");
    expect(r.sends).toEqual(["hello"]);
    expect(r.state.queuedMessages).toEqual([]);
    expect(userLines(r.state)).toEqual(["hello"]);
  });
});

describe("T-2419 재전송은 방금 고른 모델을 싣는다", () => {
  it("U3 사용자 줄이 남은 갈래", () => {
    let s = reduce(initialState("a"), { type: "ADD_USER_ENTRY", text: "hello" });
    s = reduce(s, MISMATCH);
    expect(resend(s).models).toEqual(["b"]);
  });

  it.each([["실행 중", true], ["쉬는 중", false]] as const)("U3 대기열 줄이 지워진 갈래 (%s)", (_name, isRunning) => {
    let s = reduce({ ...initialState("a"), isRunning: true }, { type: "QUEUE_MESSAGE", text: "hello" });
    s = reduce(s, MISMATCH);
    s = reduce(s, { type: "QUEUED_SEND_REJECTED", text: "hello", reason: "default-model-mismatch" });
    expect(resend({ ...s, isRunning }).models).toEqual(["b"]);
  });
});

describe("T-1295 대화 전환으로 비워진 모델 불일치는 다시 보내지 않는다", () => {
  it("전환 뒤 대기가 null 이 돼도 재전송 대상이 없고, 그 뒤 모델을 골라도 옛 메시지는 새 대화로 가지 않는다", () => {
    let s = reduce(initialState(), { type: "ADD_USER_ENTRY", text: "hello" });
    s = reduce(s, MISMATCH);
    const prev = s.pendingModelMismatch;
    const before = s.modelSetCount;
    s = reduce(s, { type: "CONVERSATION_CHANGED", why: "elsewhere", entries: [] });
    expect(s.pendingModelMismatch).toBeNull();
    // The effect passes `chosen` = whether a model was picked since the last render; a switch is not a choice.
    expect(mismatchResendMessage(prev, s.pendingModelMismatch, s.modelSetCount !== before)).toBeNull();
    // Picking a model afterwards has no pending message left to send.
    const afterSwitch = s.pendingModelMismatch;
    s = reduce(s, { type: "MODEL_SET", profileId: "b", modelDisplay: "b" });
    expect(mismatchResendMessage(afterSwitch, s.pendingModelMismatch, true)).toBeNull();
  });

  it("모델을 골라서 풀린 것은 그대로 다시 보낸다", () => {
    let s = reduce(initialState(), { type: "ADD_USER_ENTRY", text: "hello" });
    s = reduce(s, MISMATCH);
    const prev = s.pendingModelMismatch;
    const before = s.modelSetCount;
    s = reduce(s, { type: "MODEL_SET", profileId: "b", modelDisplay: "b" });
    expect(mismatchResendMessage(prev, s.pendingModelMismatch, s.modelSetCount !== before)).toBe("hello");
  });
});

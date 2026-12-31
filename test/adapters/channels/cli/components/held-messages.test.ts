import { describe, it, expect } from "vitest";
import { shownLine, type Outgoing } from "../../../../../src/adapters/channels/cli/outgoing.js";
import { releaseHeldMessages } from "../../../../../src/adapters/channels/cli/components/held-messages.js";
import { createReplReducer, initialState } from "../../../../../src/adapters/channels/cli/components/repl-reducer.js";
import type { ReplAction, ReplState } from "../../../../../src/adapters/channels/cli/components/repl-reducer.js";
import { cliText } from "../../../../../src/adapters/channels/cli/cli-text.js";

const NOT_SENT = "메시지를 보내지 못했습니다";

/** `unsent`: 1-based call numbers whose frame is not written — the client then calls `onNotSent` and its notice. */
function makeDeps(opts: { failAt?: number; pickedModel?: string; unsent?: number[] } = {}) {
  const log: string[] = [];
  const dispatched: ReplAction[] = [];
  let n = 0;
  return {
    log,
    dispatched,
    deps: {
      sendMessage: (message: Outgoing, model?: string, onNotSent?: () => void) => {
        n += 1;
        if (opts.failAt === n) throw new Error("send failed");
        log.push(`send:${shownLine(message)}:${model ?? "-"}`);
        if (opts.unsent?.includes(n)) {
          onNotSent?.();
          log.push("notice:not-sent");
          return false;
        }
        return true;
      },
      dispatch: (a: ReplAction) => {
        dispatched.push(a);
        log.push(`dispatch:${a.type}${"text" in a ? `:${a.text}` : ""}`);
      },
      pickedModel: opts.pickedModel,
    },
  };
}

describe("releaseHeldMessages", () => {
  it("D3 H1 보류분을 입력 순서대로 보내고 각각 큐에 올린다", () => {
    const { log, deps } = makeDeps();
    releaseHeldMessages(["a", "b", "c"], deps);
    expect(log).toEqual([
      "send:a:-", "dispatch:QUEUE_MESSAGE:a",
      "send:b:-", "dispatch:QUEUE_MESSAGE:b",
      "send:c:-", "dispatch:QUEUE_MESSAGE:c",
      "dispatch:HELD_CLEAR",
    ]);
  });

  it("D3 H2 한 건이면 전송·큐 등록 한 쌍 뒤에 HELD_CLEAR 한 번", () => {
    const { dispatched, deps } = makeDeps();
    releaseHeldMessages(["a"], deps);
    expect(dispatched).toEqual([{ type: "QUEUE_MESSAGE", text: "a" }, { type: "HELD_CLEAR" }]);
  });

  it("D3 H3 보류분이 없으면 아무 것도 하지 않는다", () => {
    const { log, deps } = makeDeps();
    releaseHeldMessages([], deps);
    expect(log).toEqual([]);
  });

  it("D3 H4 전송이 실패하면 삼키지 않고 올리며 HELD_CLEAR는 호출되지 않는다", () => {
    const { log, deps } = makeDeps({ failAt: 2 });
    expect(() => releaseHeldMessages(["a", "b", "c"], deps)).toThrow("send failed");
    expect(log).toEqual(["send:a:-", "dispatch:QUEUE_MESSAGE:a"]);
    expect(log).not.toContain("dispatch:HELD_CLEAR");
  });

  it("D3 H5 해제 뒤 비워진 상태로 다시 불려도 추가 전송이 없다", () => {
    const { log, deps } = makeDeps();
    releaseHeldMessages(["a"], deps);
    const before = log.length;
    releaseHeldMessages([], deps);
    expect(log.length).toBe(before);
  });

  it("D3 H6 보류분은 해제 시점의 모델로 나간다", () => {
    const { log, deps } = makeDeps({ pickedModel: "m2" });
    releaseHeldMessages(["a"], deps);
    expect(log[0]).toBe("send:a:m2");
  });

  it("T-181 C6 전부 보냈으면 전부 큐에 오르고 사용자 줄은 없다", () => {
    const { dispatched, deps } = makeDeps();
    releaseHeldMessages(["a", "b", "c"], deps);
    expect(dispatched).toEqual([
      { type: "QUEUE_MESSAGE", text: "a" },
      { type: "QUEUE_MESSAGE", text: "b" },
      { type: "QUEUE_MESSAGE", text: "c" },
      { type: "HELD_CLEAR" },
    ]);
  });

  it("T-181 C7 전부 못 보냈으면 입력마다 사용자 줄 → 안내, 큐는 비고 셋 다 시도한다", () => {
    const { log, deps } = makeDeps({ unsent: [1, 2, 3] });
    releaseHeldMessages(["a", "b", "c"], deps);
    expect(log).toEqual([
      "send:a:-", "dispatch:ADD_USER_ENTRY:a", "notice:not-sent",
      "send:b:-", "dispatch:ADD_USER_ENTRY:b", "notice:not-sent",
      "send:c:-", "dispatch:ADD_USER_ENTRY:c", "notice:not-sent",
      "dispatch:HELD_CLEAR",
    ]);
  });

  it("T-181 C8 가운데만 못 보냈으면 그것만 사용자 줄, 나머지는 순서대로 큐", () => {
    const { dispatched, deps } = makeDeps({ unsent: [2] });
    releaseHeldMessages(["a", "b", "c"], deps);
    expect(dispatched).toEqual([
      { type: "QUEUE_MESSAGE", text: "a" },
      { type: "ADD_USER_ENTRY", text: "b" },
      { type: "QUEUE_MESSAGE", text: "c" },
      { type: "HELD_CLEAR" },
    ]);
  });

  it("T-181 C9 실제 reducer 에서 화면은 사용자 줄 → 안내 순이고 ⏳ 가 남지 않는다 (TC-CHAT-20)", () => {
    const reducer = createReplReducer(cliText("ko").repl);
    let state: ReplState = { ...initialState(), heldMessages: ["a", "b"] };
    const dispatch = (a: ReplAction) => { state = reducer(state, a); };
    // Mirrors the client: on a closed socket, onNotSent runs and then the notice is dispatched synchronously.
    const sendMessage = (_message: Outgoing, _model?: string, onNotSent?: () => void) => {
      onNotSent?.();
      dispatch({ type: "SYSTEM_MESSAGE", text: NOT_SENT });
      return false;
    };
    releaseHeldMessages(state.heldMessages, { sendMessage, dispatch, pickedModel: undefined });
    expect(state.entries.map((e) => `${e.type}:${"text" in e ? e.text : ""}`)).toEqual([
      "user:a", `system:${NOT_SENT}`,
      "user:b", `system:${NOT_SENT}`,
    ]);
    expect(state.queuedMessages).toEqual([]);
    expect(state.heldMessages).toEqual([]);
  });

  it("T-430 D4 풀린 보류분이 지운 프로젝트로 거부되면 건마다 사용자 줄 → 경고, 대기열은 빈다", () => {
    const reducer = createReplReducer(cliText("ko").repl);
    let state: ReplState = { ...initialState(), heldMessages: ["a", "b"] };
    const dispatch = (a: ReplAction) => { state = reducer(state, a); };
    const answers: (() => void)[] = [];
    // Mirrors the client: the refusal arrives later; onRejected runs, then the warning notice.
    const sendMessage = (_message: Outgoing, _model?: string, _onNotSent?: () => void, onRejected?: (r: "project-deleted") => void) => {
      answers.push(() => {
        onRejected?.("project-deleted");
        dispatch({ type: "SYSTEM_MESSAGE", text: "deleted" });
      });
      return true;
    };
    releaseHeldMessages(state.heldMessages, { sendMessage, dispatch, pickedModel: undefined });
    expect(state.queuedMessages).toEqual(["a", "b"]);
    for (const answer of answers) answer();
    expect(state.entries.map((e) => `${e.type}:${"text" in e ? e.text : ""}`)).toEqual([
      "user:a", "system:deleted",
      "user:b", "system:deleted",
    ]);
    expect(state.queuedMessages).toEqual([]);
  });
});

import { describe, it, expect } from "vitest";
import { sendQueued } from "../../../../../src/adapters/channels/cli/components/queued-send.js";
import type { ReplAction } from "../../../../../src/adapters/channels/cli/components/repl-reducer.js";
import type { ChatSendRejection } from "../../../../../src/adapters/channels/cli/ws-repl-client.js";
import { shownLine, type Outgoing } from "../../../../../src/adapters/channels/cli/outgoing.js";

/** A fake send: `outcome` decides what the client would do with the frame. */
function makeDeps(outcome: "sent" | "not-sent" | ChatSendRejection) {
  const log: string[] = [];
  const dispatched: ReplAction[] = [];
  return {
    log,
    dispatched,
    deps: {
      sendMessage: (message: Outgoing, model?: string, onNotSent?: () => void, onRejected?: (r: ChatSendRejection) => void) => {
        log.push(`send:${shownLine(message)}:${model ?? "-"}`);
        if (outcome === "not-sent") {
          onNotSent?.();
          log.push("notice:not-sent");
          return false;
        }
        if (outcome !== "sent") onRejected?.(outcome);
        return true;
      },
      dispatch: (a: ReplAction) => {
        dispatched.push(a);
        log.push(`dispatch:${a.type}`);
      },
      pickedModel: "m1",
    },
  };
}

describe("T-430 sendQueued — 대기열 송신", () => {
  it("D1 못 보내면 사용자 줄이 안내보다 먼저 생기고 대기열에 오르지 않는다", () => {
    const { log, dispatched, deps } = makeDeps("not-sent");
    sendQueued("hello", deps);
    expect(dispatched).toEqual([{ type: "ADD_USER_ENTRY", text: "hello" }]);
    expect(log).toEqual(["send:hello:m1", "dispatch:ADD_USER_ENTRY", "notice:not-sent"]);
  });

  it("D2 보내면 QUEUE_MESSAGE 1회, 사용자 줄은 없다", () => {
    const { dispatched, deps } = makeDeps("sent");
    sendQueued("hello", deps);
    expect(dispatched).toEqual([{ type: "QUEUE_MESSAGE", text: "hello" }]);
  });

  it.each(["project-deleted", "default-model-mismatch", "rpc-error"] as const)("D3 거부(%s)되면 QUEUED_SEND_REJECTED 를 그 글자·사유로 낸다", (reason) => {
    const { dispatched, deps } = makeDeps(reason);
    sendQueued("hello", deps);
    expect(dispatched).toContainEqual({ type: "QUEUED_SEND_REJECTED", text: "hello", reason });
  });
});

describe("T-2419 sendQueued — 고른 모델만 싣는다", () => {
  it("U1 고른 모델이 없으면 모델 없이 보낸다", () => {
    const { log, deps } = makeDeps("sent");
    sendQueued("hello", { ...deps, pickedModel: undefined });
    expect(log[0]).toBe("send:hello:-");
  });
});

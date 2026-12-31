import { describe, it, expect } from "vitest";
import {
  SLASH_ACTIONS,
  runSlashAction,
  type SlashActionContext,
} from "../../../../../src/adapters/channels/cli/components/slash-actions.js";
import { createReplReducer, initialState } from "../../../../../src/adapters/channels/cli/components/repl-reducer.js";
import type { ReplAction, ReplState } from "../../../../../src/adapters/channels/cli/components/repl-reducer.js";
import { cliText } from "../../../../../src/adapters/channels/cli/cli-text.js";

/** `sent: false` mimics a closed socket — the client calls `onNotSent` and then its notice. */
function makeCtx(stateOverrides: Partial<ReplState> = {}, opts: { sent?: boolean } = {}) {
  const dispatched: ReplAction[] = [];
  const calls: string[] = [];
  const ctx: SlashActionContext = {
    state: { ...initialState(), ...stateOverrides },
    text: cliText("ko").repl,
    dispatch: (a: ReplAction) => {
      dispatched.push(a);
    },
    resetScreen: () => calls.push("resetScreen"),
    runAbort: () => calls.push("runAbort"),
    exitApp: () => calls.push("exitApp"),
    fetchModels: () => calls.push("fetchModels"),
    sendMessage: (text, model, onNotSent) => {
      calls.push(`sendMessage:${text}:${model ?? "-"}`);
      if (opts.sent === false) {
        onNotSent?.();
        calls.push("notice:not-sent");
        return false;
      }
      return true;
    },
    keepInput: () => calls.push("keepInput"),
    shellCommand: (cmd) => calls.push(`shell:${cmd}`),
    compact: () => calls.push("compact"),
    resetSession: () => calls.push("resetSession"),
    projectCommand: (args) => calls.push(`project:${args}`),
    skillCommand: (args) => calls.push(`skill:${args}`),
  };
  return { ctx, dispatched, calls };
}

describe("SLASH_ACTIONS — 디스패치 테이블", () => {
  it("SlashHandleResult의 모든 kind에 대응 동작이 등록돼 있다", () => {
    // 이 목록은 slash-handler.ts의 union과 손으로 맞춘다. 둘이 어긋나면
    // 타입 레벨에서 이미 컴파일이 깨지지만, 여기서 개수까지 못 박아
    // "union에 추가하고 여기도 채웠는데 실제로는 안 불린다"를 막는다.
    expect(Object.keys(SLASH_ACTIONS).sort()).toEqual(
      [
        "abort",
        "browser",
        "bypass",
        "clear",
        "compact",
        "context",
        "exit",
        "grants",
        "open-model-picker",
        "output",
        "project",
        "resume",
        "session-info",
        "skill",
        "structure",
        "submit",
        "typo",
        "usage",
      ].sort(),
    );
  });

  // TC-5 — 원 버그(화면만 지우고 게이트웨이는 그대로)의 직접 회귀 방지.
  it("clear는 화면·상태·게이트웨이 세션 셋을 함께 초기화한다", () => {
    const { ctx, calls, dispatched } = makeCtx();
    runSlashAction({ kind: "clear" }, ctx);
    // resetSession이 빠지면 "지웠는데 에이전트는 기억하는" 상태로 되돌아간다.
    expect(calls).toEqual(["resetScreen", "resetSession"]);
    // CLEAR_LOG가 아니다 — 세션이 새로 시작되므로 contextOccupied·lastRunModel까지 비운다.
    expect(dispatched).toEqual([{ type: "CONVERSATION_CHANGED", why: "clear", entries: [] }]);
  });

  it("resetSession이 주입되지 않아도 화면 초기화는 수행된다", () => {
    const { ctx, calls, dispatched } = makeCtx();
    const ctxWithout: SlashActionContext = { ...ctx, resetSession: undefined };
    runSlashAction({ kind: "clear" }, ctxWithout);
    expect(calls).toEqual(["resetScreen"]);
    expect(dispatched).toEqual([{ type: "CONVERSATION_CHANGED", why: "clear", entries: [] }]);
  });

  it("SLASH_ACTIONS에 new 키가 없다", () => {
    expect(Object.keys(SLASH_ACTIONS)).not.toContain("new");
  });

  it("exit·abort·open-model-picker는 대응 콜백만 부른다", () => {
    const a = makeCtx();
    runSlashAction({ kind: "exit" }, a.ctx);
    runSlashAction({ kind: "abort" }, a.ctx);
    runSlashAction({ kind: "open-model-picker" }, a.ctx);
    expect(a.calls).toEqual(["exitApp", "runAbort", "fetchModels"]);
    expect(a.dispatched).toEqual([]);
  });

  it("project·skill은 인자를 그대로 넘긴다", () => {
    const { ctx, calls } = makeCtx();
    runSlashAction({ kind: "project", args: "new stocks" }, ctx);
    runSlashAction({ kind: "skill", args: "approve github" }, ctx);
    expect(calls).toEqual(["project:new stocks", "skill:approve github"]);
  });

  it.each([["못 보냈으면", true], ["보냈으면", false]])("T-2390 K9 skill 명령이 %s 입력 줄에 남길지가 갈린다", (_name, unsent) => {
    const { ctx, calls } = makeCtx();
    runSlashAction({ kind: "skill", args: "new x 목적" }, {
      ...ctx,
      skillCommand: (args, onNotSent) => {
        calls.push(`skill:${args}`);
        if (unsent) onNotSent?.();
      },
    });
    expect(calls).toEqual(["skill:new x 목적", ...(unsent ? ["keepInput"] : [])]);
  });

  it("선택 콜백(project·skill·compact)이 없어도 throw하지 않는다", () => {
    const { ctx } = makeCtx();
    const bare: SlashActionContext = {
      ...ctx,
      projectCommand: undefined,
      skillCommand: undefined,
      compact: undefined,
    };
    expect(() => runSlashAction({ kind: "project", args: "x" }, bare)).not.toThrow();
    expect(() => runSlashAction({ kind: "skill", args: "x" }, bare)).not.toThrow();
    expect(() => runSlashAction({ kind: "compact" }, bare)).not.toThrow();
  });

  describe("usage", () => {
    it("usageCommand가 있으면 호출한다", () => {
      const { ctx, calls } = makeCtx();
      let called = 0;
      runSlashAction({ kind: "usage" }, { ...ctx, usageCommand: () => { called += 1; } });
      expect(called).toBe(1);
      expect(calls).toEqual([]);
    });

    it("gateway 미연결(usageCommand 없음)이면 안내 메시지를 남긴다", () => {
      const { ctx, dispatched } = makeCtx();
      runSlashAction({ kind: "usage" }, ctx);
      expect(dispatched).toEqual([
        { type: "ADD_SYSTEM_ENTRY", text: "사용량 조회를 사용할 수 없습니다 (gateway 미연결)." },
      ]);
    });
  });

  describe("compact", () => {
    it("실행 중이면 즉시 압축하지 않고 대기시킨다", () => {
      const { ctx, dispatched, calls } = makeCtx({ isRunning: true });
      runSlashAction({ kind: "compact" }, ctx);
      expect(dispatched.map((d) => d.type)).toEqual(["COMPACT_PENDING", "ADD_SYSTEM_ENTRY"]);
      expect(calls).not.toContain("compact");
    });

    it("유휴 상태면 바로 압축을 시작한다", () => {
      const { ctx, dispatched, calls } = makeCtx({ isRunning: false });
      runSlashAction({ kind: "compact" }, ctx);
      expect(dispatched).toEqual([{ type: "COMPACT_START" }]);
      expect(calls).toEqual(["compact"]);
    });
  });

  describe("session-info", () => {
    it("state.sessionKey를 우선한다", () => {
      const { ctx, dispatched } = makeCtx({ sessionKey: "project:main:live" });
      runSlashAction({ kind: "session-info" }, ctx);
      expect(dispatched[0]).toEqual({ type: "ADD_SYSTEM_ENTRY", text: "sessionKey: project:main:live" });
    });

    it("state 에 없으면 (미해결)로 표시한다", () => {
      const { ctx, dispatched } = makeCtx({ sessionKey: undefined });
      runSlashAction({ kind: "session-info" }, ctx);
      expect(dispatched[0]).toEqual({ type: "ADD_SYSTEM_ENTRY", text: "sessionKey: (미해결)" });
    });

    it("T-285 빈 문자열은 미정으로 보고 (미해결)을 표시한다", () => {
      const { ctx, dispatched } = makeCtx({ sessionKey: "" });
      runSlashAction({ kind: "session-info" }, ctx);
      expect(dispatched[0]).toEqual({ type: "ADD_SYSTEM_ENTRY", text: "sessionKey: (미해결)" });
    });
  });

  describe("submit", () => {
    it("공백만 있는 메시지는 아무 것도 하지 않는다", () => {
      const { ctx, dispatched, calls } = makeCtx();
      runSlashAction({ kind: "submit", message: "   " }, ctx);
      expect(dispatched).toEqual([]);
      expect(calls).toEqual([]);
    });

    it("chat 모드에서도 `!` 접두는 셸로 보내고 접두를 벗긴다", () => {
      const { ctx, calls } = makeCtx();
      runSlashAction({ kind: "submit", message: "!git status" }, ctx);
      expect(calls).toEqual(["shell:git status"]);
    });

    it("실행 중이면 전송하되 사용자 엔트리 대신 큐 표시를 남긴다", () => {
      const { ctx, dispatched, calls } = makeCtx({ isRunning: true, pickedModel: "m1" });
      runSlashAction({ kind: "submit", message: "hello" }, ctx);
      expect(calls).toEqual(["sendMessage:hello:m1"]);
      expect(dispatched).toEqual([{ type: "QUEUE_MESSAGE", text: "hello" }]);
    });

    it.each([["실행 중", true], ["한가할 때", false]] as const)("T-2419 U4 %s 고른 적이 없으면 화면의 기본 모델을 싣지 않는다", (_name, isRunning) => {
      const { ctx, calls } = makeCtx({ isRunning, currentModel: "m1", pickedModel: undefined });
      runSlashAction({ kind: "submit", message: "hello" }, ctx);
      expect(calls).toEqual(["sendMessage:hello:-"]);
    });

    it("T-181 C4 실행 중 보낸 입력은 큐에만 오르고 사용자 줄은 없다", () => {
      const { ctx, dispatched } = makeCtx({ isRunning: true, pickedModel: "m1" }, { sent: true });
      runSlashAction({ kind: "submit", message: "hello" }, ctx);
      expect(dispatched).toEqual([{ type: "QUEUE_MESSAGE", text: "hello" }]);
    });

    it.each([["실행 중", true], ["한가할 때", false]] as const)("T-2273 C3·C4 %s 못 보낸 입력은 안내보다 먼저 입력 줄에 남기고 사용자 줄·큐는 없다", (_name, isRunning) => {
      const { ctx, dispatched, calls } = makeCtx({ isRunning, pickedModel: "m1" }, { sent: false });
      runSlashAction({ kind: "submit", message: "hello" }, ctx);
      const before = { ...ctx.state };
      const after = dispatched.reduce(createReplReducer(ctx.text), before);
      expect(after.entries).toEqual([]);
      expect(after.queuedMessages).toEqual([]);
      expect(calls).toEqual(["sendMessage:hello:m1", "keepInput", "notice:not-sent"]);
    });

    it("T-430 D4 실행 중 보낸 입력이 거부되면 그 글자·사유로 QUEUED_SEND_REJECTED 를 낸다", () => {
      const { ctx, dispatched } = makeCtx({ isRunning: true, pickedModel: "m1" });
      let reject: ((reason: "project-deleted") => void) | undefined;
      ctx.sendMessage = (_text, _model, _onNotSent, onRejected) => { reject = onRejected; return true; };
      runSlashAction({ kind: "submit", message: "hello" }, ctx);
      reject?.("project-deleted");
      expect(dispatched).toEqual([
        { type: "QUEUE_MESSAGE", text: "hello" },
        { type: "QUEUED_SEND_REJECTED", text: "hello", reason: "project-deleted" },
      ]);
    });

    it("T-465 Q1 실행 중 입력이 RPC 오류로 거부되면 rpc-error 로 QUEUED_SEND_REJECTED 를 낸다", () => {
      const { ctx, dispatched } = makeCtx({ isRunning: true, pickedModel: "m1" });
      let reject: ((reason: "rpc-error") => void) | undefined;
      ctx.sendMessage = (_text, _model, _onNotSent, onRejected) => { reject = onRejected; return true; };
      runSlashAction({ kind: "submit", message: "hello" }, ctx);
      reject?.("rpc-error");
      expect(dispatched).toEqual([
        { type: "QUEUE_MESSAGE", text: "hello" },
        { type: "QUEUED_SEND_REJECTED", text: "hello", reason: "rpc-error" },
      ]);
    });

    it("T-465 Q1 유휴 상태 입력은 사용자 줄을 보내기 전에 그리고, RPC 오류 거부 뒤에도 지우지 않는다", () => {
      const { ctx, dispatched } = makeCtx({ isRunning: false, pickedModel: "m1" });
      const order: string[] = [];
      const dispatch = ctx.dispatch;
      ctx.dispatch = (a) => { order.push(`dispatch:${a.type}`); dispatch(a); };
      ctx.sendMessage = (_text, _model, _onNotSent, onRejected) => { order.push("send"); onRejected?.("rpc-error"); return true; };
      runSlashAction({ kind: "submit", message: "hello" }, ctx);
      expect(order).toEqual(["dispatch:ADD_USER_ENTRY", "send"]);
      expect(dispatched).toEqual([{ type: "ADD_USER_ENTRY", text: "hello" }]);
    });

    it("T-430 D5 유휴 상태 입력은 대기열을 쓰지 않는다", () => {
      const { ctx, dispatched } = makeCtx({ isRunning: false, pickedModel: "m1" });
      runSlashAction({ kind: "submit", message: "hello" }, ctx);
      expect(dispatched.some((a) => a.type === "QUEUE_MESSAGE")).toBe(false);
    });

    it("유휴 상태면 사용자 엔트리를 남기고 전송한다", () => {
      const { ctx, dispatched, calls } = makeCtx({ isRunning: false, pickedModel: "m1" });
      runSlashAction({ kind: "submit", message: "hello" }, ctx);
      expect(dispatched).toEqual([{ type: "ADD_USER_ENTRY", text: "hello" }]);
      expect(calls).toEqual(["sendMessage:hello:m1"]);
    });

    it("D2 S1 압축 중이면 보내지 않고 보류한다", () => {
      const { ctx, dispatched, calls } = makeCtx({ isCompacting: true, pickedModel: "m1" });
      runSlashAction({ kind: "submit", message: "hi" }, ctx);
      expect(calls).toEqual([]);
      expect(dispatched).toEqual([{ type: "HOLD_MESSAGE", text: "hi" }]);
    });

    it("D2 S2 압축이 끝났어도 보류분이 남아 있으면 뒤에 붙인다 — 앞질러 나가지 않는다", () => {
      const { ctx, dispatched, calls } = makeCtx({ isCompacting: false, heldMessages: ["a"] });
      runSlashAction({ kind: "submit", message: "b" }, ctx);
      expect(calls).toEqual([]);
      expect(dispatched).toEqual([{ type: "HOLD_MESSAGE", text: "b" }]);
    });

    it("D2 S3 압축 중에도 `!` 셸 입력은 보류하지 않는다", () => {
      const { ctx, calls } = makeCtx({ isCompacting: true });
      runSlashAction({ kind: "submit", message: "!ls" }, ctx);
      expect(calls).toEqual(["shell:ls"]);
    });

    it("D2 S4 실행 중이면서 압축 중이어도 보류가 이긴다 — 즉시 전송·큐 등록이 아니다", () => {
      const { ctx, dispatched, calls } = makeCtx({ isRunning: true, isCompacting: true });
      runSlashAction({ kind: "submit", message: "hi" }, ctx);
      expect(calls).toEqual([]);
      expect(dispatched).toEqual([{ type: "HOLD_MESSAGE", text: "hi" }]);
    });

    it("D2 S7 압축 중에도 슬래시 명령 결과(output)는 보류 없이 처리된다", () => {
      const { ctx, dispatched } = makeCtx({ isCompacting: true });
      runSlashAction({ kind: "output", text: "help text" }, ctx);
      expect(dispatched).toEqual([{ type: "ADD_SYSTEM_ENTRY", text: "help text" }]);
    });
  });

  it("output은 전달된 텍스트를 시스템 엔트리로 남긴다", () => {
    const { ctx, dispatched } = makeCtx();
    runSlashAction({ kind: "output", text: "help text" }, ctx);
    expect(dispatched).toEqual([{ type: "ADD_SYSTEM_ENTRY", text: "help text" }]);
  });
});

describe("clearViewport / clearScreen — 스크롤백 처리 구분", () => {
  it("clearScreen은 스크롤백(3J)까지 지우고 clearViewport는 남긴다", async () => {
    const { clearScreen, clearViewport } = await import(
      "../../../../../src/adapters/channels/cli/terminal.js"
    );
    const writes: string[] = [];
    const stream = { write: (s: string) => writes.push(s) } as unknown as NodeJS.WriteStream;

    clearScreen(stream);
    clearViewport(stream);

    expect(writes[0]).toContain("[3J");
    expect(writes[1]).not.toContain("[3J");
    expect(writes[1]).toBe("\x1B[2J\x1B[H");
  });
});

describe("structure 디스패치 (run 20261014_project-structure-review §5 O2)", () => {
  it("O2 명령 콜백이 있으면 인자를 넘기고, 없으면 쓸 수 없다고 알린다", () => {
    const withCommand = makeCtx();
    const received: string[] = [];
    SLASH_ACTIONS.structure({ kind: "structure", args: "apply 1,3" }, { ...withCommand.ctx, structureCommand: (args) => received.push(args) });
    expect(received).toEqual(["apply 1,3"]);

    const without = makeCtx();
    SLASH_ACTIONS.structure({ kind: "structure", args: "" }, without.ctx);
    expect(without.dispatched).toEqual([{ type: "ADD_SYSTEM_ENTRY", text: cliText("ko").repl.unavailable.structure }]);
  });
});

describe("resume 디스패치 — 거부 조건 (T-021 D5)", () => {
  const ko = cliText("ko").repl;

  function run(stateOverrides: Partial<ReplState>) {
    const t = makeCtx(stateOverrides);
    let resumeCalls = 0;
    runSlashAction({ kind: "resume" }, { ...t.ctx, resumeCommand: () => { resumeCalls += 1; } });
    return { ...t, resumeCalls: () => resumeCalls };
  }

  it("C-60 실행 중이면 목록 요청(sessions.history) 0회, 거부 안내 1줄", () => {
    const t = run({ isRunning: true });
    expect(t.resumeCalls()).toBe(0);
    expect(t.dispatched).toEqual([{ type: "ADD_SYSTEM_ENTRY", text: ko.resumeBlockedRunning }]);
    // 화면은 건드리지 않는다 — /clear 와 달리 서버가 확정하기 전에는 지우지 않는다.
    expect(t.calls).toEqual([]);
  });

  it.each<[string, Partial<ReplState>]>([
    ["isCompacting", { isCompacting: true }],
    ["compactPending", { compactPending: true }],
  ])("C-61 %s 이면 같다 — 요청 0회, 거부 안내 1줄", (_name, overrides) => {
    const t = run(overrides);
    expect(t.resumeCalls()).toBe(0);
    expect(t.dispatched).toEqual([{ type: "ADD_SYSTEM_ENTRY", text: ko.resumeBlockedCompacting }]);
    expect(t.calls).toEqual([]);
  });

  it("거부 조건이 없으면 목록 요청으로 넘기고, 화면·상태는 그대로다", () => {
    const t = run({});
    expect(t.resumeCalls()).toBe(1);
    expect(t.dispatched).toEqual([]);
    expect(t.calls).toEqual([]);
  });

  it("명령 콜백이 없으면 쓸 수 없다고 알린다", () => {
    const t = makeCtx();
    runSlashAction({ kind: "resume" }, t.ctx);
    expect(t.dispatched).toEqual([{ type: "ADD_SYSTEM_ENTRY", text: ko.unavailable.resume }]);
  });
});

describe("typo — 안내하고 입력창만 채운다 (T-2104)", () => {
  const typo = { kind: "typo", text: "안내", input: "/project delete" } as const;
  const expected = [{ type: "ADD_SYSTEM_ENTRY", text: "안내" }, { type: "INPUT_PREFILL", text: "/project delete" }];

  it("S1 아무것도 보내거나 실행하지 않는다", () => {
    const { ctx, dispatched, calls } = makeCtx();
    runSlashAction(typo, ctx);
    expect(dispatched).toEqual(expected);
    expect(calls).toEqual([]);
  });

  it("S2 압축 중에도 보류 목록에 넣지 않는다", () => {
    const { ctx, dispatched } = makeCtx({ isCompacting: true });
    runSlashAction(typo, ctx);
    expect(dispatched).toEqual(expected);
  });
});

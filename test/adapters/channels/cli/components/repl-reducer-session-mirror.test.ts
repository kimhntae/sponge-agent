import { describe, it, expect } from "vitest";
import { createReplReducer, initialState, type ReplState } from "../../../../../src/adapters/channels/cli/components/repl-reducer.js";
import { cliText } from "../../../../../src/adapters/channels/cli/cli-text.js";
import type { PermissionChallengeParams } from "../../../../../src/contracts/gateway/payloads.js";

/** T-234 — 다른 창이 답한 승인은 그 requestId 의 창만 닫고 한 줄 남긴다. */
const text = cliText("ko").repl;
const reduce = createReplReducer(text);
const challenge = { command: "ls /" } as PermissionChallengeParams;
const withConfirm = (requestId: string): ReplState => ({ ...initialState(), modal: { kind: "confirm", requestId, challenge } });
const confirmOf = (state: ReplState) => (state.modal?.kind === "confirm" ? state.modal : null);
const systemLines =(state: ReplState) => state.entries.filter((e) => e.type === "system").map((e) => (e as { text: string }).text);

describe("replReducer — PERMISSION_SETTLED (T-234)", () => {
  it("U1 같은 requestId 면 승인 창이 닫히고 '다른 창에서 답함' 한 줄이 남는다", () => {
    const next = reduce(withConfirm("X"), { type: "PERMISSION_SETTLED", requestId: "X" });
    expect(confirmOf(next)).toBeNull();
    expect(systemLines(next)).toEqual([text.permissionAnsweredElsewhere]);
  });

  it("U1b reason 이 timeout 이면 시간 초과 줄이, answered·모르는 reason 이면 지금 줄이 남는다 (T-835)", () => {
    const timedOut = reduce(withConfirm("X"), { type: "PERMISSION_SETTLED", requestId: "X", reason: "timeout" });
    expect(confirmOf(timedOut)).toBeNull();
    expect(systemLines(timedOut)).toEqual([text.permissionTimedOut]);
    for (const reason of ["answered", "from-the-future"]) {
      const next = reduce(withConfirm("X"), { type: "PERMISSION_SETTLED", requestId: "X", reason });
      expect(systemLines(next)).toEqual([text.permissionAnsweredElsewhere]);
    }
  });

  it("U2 다른 requestId 면 열린 승인 창과 화면이 그대로다", () => {
    const state = withConfirm("X");
    expect(reduce(state, { type: "PERMISSION_SETTLED", requestId: "Y" })).toBe(state);
  });

  it("U3 승인 창이 없을 때 온 알림은 아무것도 바꾸지 않는다(닫힌 창은 답을 보낼 곳이 없다)", () => {
    const state = initialState();
    expect(reduce(state, { type: "PERMISSION_SETTLED", requestId: "X" })).toBe(state);
  });
});

describe("replReducer — 점검 선택 창의 마감 줄 (T-1945)", () => {
  const preCheck = (action?: "update") =>
    ({
      command: "Register?",
      kind: "cron",
      cron: { project: "daily", schedule: "0 9 * * *", prompt: "요약해줘", purpose: "skip-dry-run", ...(action ? { action } : {}) },
    }) as PermissionChallengeParams;
  const withPreCheck = (action?: "update"): ReplState => ({
    ...initialState(),
    modal: { kind: "confirm", requestId: "X", challenge: preCheck(action) },
  });
  const settle = (state: ReplState, reason: string, requestId = "X") =>
    reduce(state, { type: "PERMISSION_SETTLED", requestId, reason });

  it.each([
    ["T1945-U1 등록", undefined],
    ["T1945-U2 고치기", "update" as const],
  ])("%s 점검 창이 시간 초과로 닫히면 점검하고 진행한다고 말한다", (_label, action) => {
    const next = settle(withPreCheck(action), "timeout");
    expect(confirmOf(next)).toBeNull();
    expect(systemLines(next)).toEqual([text.skipDryRunTimedOut]);
  });

  it("T1945-U3 시간 초과가 아닌 마감은 지금 줄이다", () => {
    for (const reason of ["answered", "from-the-future"]) {
      expect(systemLines(settle(withPreCheck(), reason))).toEqual([text.permissionAnsweredElsewhere]);
    }
  });

  it("T1945-U4 점검 창이 아닌 창의 시간 초과는 거부 줄 그대로다", () => {
    expect(systemLines(settle(withConfirm("X"), "timeout"))).toEqual([text.permissionTimedOut]);
  });

  it("T1945-U5 다른 requestId 의 마감은 점검 창을 건드리지 않는다", () => {
    const state = withPreCheck();
    expect(settle(state, "timeout", "Y")).toBe(state);
  });
});

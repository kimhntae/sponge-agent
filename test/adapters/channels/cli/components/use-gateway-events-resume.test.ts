/**
 * `/resume` 의 화면 배선 (T-021 D9) — 렌더러 이벤트 → 리듀서 액션.
 * 되돌리기 성공 이벤트는 화면 지우기(`resetScreen`)를 먼저, 그다음 `CONVERSATION_CHANGED` 를 낸다.
 */
import React from "react";
import { render, Text } from "ink";
import { EventEmitter } from "node:events";
import type { ReplEvents } from "../../../../../src/adapters/channels/cli/components/repl-events.js";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { useGatewayEvents } from "../../../../../src/adapters/channels/cli/components/useGatewayEvents.js";
import { cliText } from "../../../../../src/adapters/channels/cli/cli-text.js";
import type { ReplAction } from "../../../../../src/adapters/channels/cli/components/repl-reducer.js";
import type { ChatEntry } from "../../../../../src/adapters/channels/cli/components/ChatLog.js";

function mount() {
  const emitter = new EventEmitter<ReplEvents>();
  const log: string[] = [];
  const actions: ReplAction[] = [];
  const dispatch = (action: ReplAction): void => {
    log.push(action.type);
    actions.push(action);
  };
  const resetScreen = (): void => {
    log.push("resetScreen");
  };
  const runStartRef = { current: null };
  const compactPendingRef = { current: false };
  const text = cliText("ko").repl;
  function Probe(): React.ReactElement {
    useGatewayEvents({
      emitter, onCompact: undefined, dispatch, runStartRef, setRunStartTime: () => {},
      compactPendingRef, resetScreen, text,
    });
    return React.createElement(Text, null, "probe");
  }
  const stdout = new PassThrough() as PassThrough & { columns: number; rows: number; isTTY: boolean };
  stdout.columns = 80;
  stdout.rows = 24;
  stdout.isTTY = true;
  const app = render(React.createElement(Probe), { stdout: stdout as never, debug: true, exitOnCtrlC: false, patchConsole: false });
  return { emitter, log, actions, app };
}

describe("useGatewayEvents — /resume", () => {
  it("C-65 sessionRestored → resetScreen 다음 CONVERSATION_CHANGED(받은 entries 그대로)", async () => {
    const m = mount();
    try {
      await vi.waitFor(() => expect(m.emitter.listenerCount("sessionRestored")).toBe(1));
      const entries: ChatEntry[] = [{ id: "restored-0", type: "user", text: "q" }];
      m.emitter.emit("sessionRestored", entries);
      expect(m.log).toEqual(["resetScreen", "CONVERSATION_CHANGED"]);
      expect(m.actions[0]).toEqual({ type: "CONVERSATION_CHANGED", why: "resume", entries });
    } finally {
      m.app.unmount();
    }
  });

  it("C-9·C-10 (T-1228) 전환의 why·표시가 액션 하나에 실린다 — 빈 대화로 가면 entries: []", async () => {
    const m = mount();
    try {
      await vi.waitFor(() => expect(m.emitter.listenerCount("sessionCleared")).toBe(1));
      const entries: ChatEntry[] = [{ id: "restored-0", type: "user", text: "q" }];
      m.emitter.emit("sessionRestored", entries, "switch");
      m.emitter.emit("sessionCleared", "switch");
      m.emitter.emit("sessionCleared", "elsewhere", { bypassOn: false });
      expect(m.log).toEqual(["resetScreen", "CONVERSATION_CHANGED", "resetScreen", "CONVERSATION_CHANGED", "resetScreen", "CONVERSATION_CHANGED"]);
      expect(m.actions).toEqual([
        { type: "CONVERSATION_CHANGED", why: "switch", entries },
        { type: "CONVERSATION_CHANGED", why: "switch", entries: [] },
        { type: "CONVERSATION_CHANGED", why: "elsewhere", entries: [], indicators: { bypassOn: false } },
      ]);
    } finally {
      m.app.unmount();
    }
  });

  it("K5 (T-2190) 첫 접속(join)은 화면을 지우지 않는다 — 지난 줄이 있을 때도 없을 때도", async () => {
    const m = mount();
    try {
      await vi.waitFor(() => expect(m.emitter.listenerCount("sessionCleared")).toBe(1));
      const entries: ChatEntry[] = [{ id: "restored-0", type: "user", text: "q" }];
      m.emitter.emit("sessionRestored", entries, "join");
      m.emitter.emit("sessionCleared", "join");
      expect(m.log).toEqual(["CONVERSATION_CHANGED", "CONVERSATION_CHANGED"]);
      expect(m.actions).toEqual([
        { type: "CONVERSATION_CHANGED", why: "join", entries },
        { type: "CONVERSATION_CHANGED", why: "join", entries: [] },
      ]);
    } finally {
      m.app.unmount();
    }
  });

  it("sessionsReceived → SESSION_PICKER_OPEN, 화면은 건드리지 않는다", async () => {
    const m = mount();
    try {
      await vi.waitFor(() => expect(m.emitter.listenerCount("sessionsReceived")).toBe(1));
      const sessions = [{ sessionId: "s", closedAt: "2026-10-19T00:00:00.000Z", preview: "p" }];
      m.emitter.emit("sessionsReceived", sessions);
      expect(m.log).toEqual(["SESSION_PICKER_OPEN"]);
      expect(m.actions[0]).toEqual({ type: "SESSION_PICKER_OPEN", sessions });
    } finally {
      m.app.unmount();
    }
  });
});

describe("useGatewayEvents — session.init 의 시스템 작업 스냅샷 (T-184)", () => {
  it("W-1 systemJobsSnapshot 한 번에 SYSTEM_JOBS_SNAPSHOT 한 번, 받은 목록 그대로", async () => {
    const m = mount();
    try {
      await vi.waitFor(() => expect(m.emitter.listenerCount("systemJobsSnapshot")).toBe(1));
      const jobs = [{ job: "distill", projectId: "p1" }, { job: "retention" }];
      m.emitter.emit("systemJobsSnapshot", jobs);
      expect(m.actions).toEqual([{ type: "SYSTEM_JOBS_SNAPSHOT", jobs }]);
    } finally {
      m.app.unmount();
    }
  });
});

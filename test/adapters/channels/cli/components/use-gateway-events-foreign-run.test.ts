/**
 * 남의 run 시작의 화면 배선 (T-233) — 렌더러 이벤트 → 리듀서 액션.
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

function mount() {
  const emitter = new EventEmitter<ReplEvents>();
  const actions: ReplAction[] = [];
  const runStartRef: { current: number | null } = { current: null };
  function Probe(): React.ReactElement {
    useGatewayEvents({
      emitter, onCompact: undefined, dispatch: (a) => actions.push(a), runStartRef,
      setRunStartTime: () => {}, compactPendingRef: { current: false }, resetScreen: () => {}, text: cliText("ko").repl,
    });
    return React.createElement(Text, null, "probe");
  }
  const stdout = new PassThrough() as PassThrough & { columns: number; rows: number; isTTY: boolean };
  stdout.columns = 80;
  stdout.rows = 24;
  stdout.isTTY = true;
  const app = render(React.createElement(Probe), { stdout: stdout as never, debug: true, exitOnCtrlC: false, patchConsole: false });
  return { emitter, actions, runStartRef, app };
}

describe("useGatewayEvents — 남의 run 시작 (T-233)", () => {
  it("H1 foreignRunStart 는 RUN_START{foreign:{input}} 을, runStart 는 지금 액션 그대로를 낸다", async () => {
    const m = mount();
    try {
      await vi.waitFor(() => expect(m.emitter.listenerCount("foreignRunStart")).toBe(1));
      m.emitter.emit("foreignRunStart", "r2", "x");
      m.emitter.emit("runStart", "r1");
      m.emitter.emit("foreignRunStart", "r3", undefined);
      expect(m.actions).toEqual([
        { type: "RUN_START", foreign: { input: "x" } },
        { type: "RUN_START" },
        { type: "RUN_START", foreign: {} },
      ]);
      // 경과 시간 표시도 남의 run 에서 시작한다.
      expect(m.runStartRef.current).not.toBeNull();
    } finally {
      m.app.unmount();
    }
  });
});

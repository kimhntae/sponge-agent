/**
 * 새 시도 시작의 화면 배선 (T-1282) — InkRenderer.onAttemptRestart → 렌더러 이벤트 → ATTEMPT_RESTART 액션.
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
  function Probe(): React.ReactElement {
    useGatewayEvents({
      emitter, onCompact: undefined, dispatch: (a) => actions.push(a), runStartRef: { current: null },
      setRunStartTime: () => {}, compactPendingRef: { current: false }, resetScreen: () => {}, text: cliText("ko").repl,
    });
    return React.createElement(Text, null, "probe");
  }
  const stdout = new PassThrough() as PassThrough & { columns: number; rows: number; isTTY: boolean };
  stdout.columns = 80;
  stdout.rows = 24;
  stdout.isTTY = true;
  const app = render(React.createElement(Probe), { stdout: stdout as never, debug: true, exitOnCtrlC: false, patchConsole: false });
  return { emitter, actions, app };
}

describe("useGatewayEvents — 새 시도 시작 (T-1282)", () => {
  it("T-1282 attemptRestart 이벤트는 ATTEMPT_RESTART 를 한 번 dispatch 한다", async () => {
    const m = mount();
    try {
      await vi.waitFor(() => expect(m.emitter.listenerCount("attemptRestart")).toBe(1));
      m.emitter.emit("attemptRestart", "r1");
      expect(m.actions).toEqual([{ type: "ATTEMPT_RESTART" }]);
    } finally {
      m.app.unmount();
    }
  });

  it("T-1282 unmount 하면 attemptRestart 구독이 풀린다", async () => {
    const m = mount();
    await vi.waitFor(() => expect(m.emitter.listenerCount("attemptRestart")).toBe(1));
    m.app.unmount();
    expect(m.emitter.listenerCount("attemptRestart")).toBe(0);
  });
});

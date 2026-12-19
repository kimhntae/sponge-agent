/**
 * 연결 끊김의 화면 배선 (T-188) — 렌더러 이벤트 `connectionLost` → 경과 시간 멈춤 + `CONNECTION_LOST`.
 * 끝 이벤트(`runEnd`)가 오지 않으므로 경과 시간을 멈추는 곳도 여기다. 상태바가 `runStartTime: null` 이면
 * 경과 초를 그리지 않는 것은 상태바 테스트가 본다.
 *
 * 클라이언트 콜백이 렌더러로 이어지는 조립부 배선(CL-19)은 `test/tooling/cli-entry-wiring.test.ts` 가 본다(T-1510).
 * 실제 끊김 → 화면 경로는 통합 TC-CHAT-24 가 본다.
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
  const runStartTimes: Array<number | null> = [];
  const compactPendingRef = { current: false };
  const onCompact = vi.fn();
  function Probe(): React.ReactElement {
    useGatewayEvents({
      emitter,
      onCompact,
      dispatch: (action) => actions.push(action),
      runStartRef: { current: null },
      setRunStartTime: (value) => runStartTimes.push(value),
      compactPendingRef,
      resetScreen: () => {},
      text: cliText("ko").repl,
    });
    return React.createElement(Text, null, "probe");
  }
  const stdout = new PassThrough() as PassThrough & { columns: number; rows: number; isTTY: boolean };
  stdout.columns = 80;
  stdout.rows = 24;
  stdout.isTTY = true;
  const app = render(React.createElement(Probe), { stdout: stdout as never, debug: true, exitOnCtrlC: false, patchConsole: false });
  return { emitter, actions, runStartTimes, compactPendingRef, onCompact, app };
}

describe("useGatewayEvents — 연결 끊김 (T-188)", () => {
  it("CL-17 connectionLost → 경과 시간을 멈추고 CONNECTION_LOST 를 낸다", async () => {
    const m = mount();
    try {
      await vi.waitFor(() => expect(m.emitter.listenerCount("connectionLost")).toBe(1));
      m.emitter.emit("runStart", "run-1");
      expect(m.runStartTimes.at(-1)).toEqual(expect.any(Number));

      m.emitter.emit("connectionLost");
      expect(m.runStartTimes.at(-1)).toBeNull();
      expect(m.actions.at(-1)).toEqual({ type: "CONNECTION_LOST" });
    } finally {
      m.app.unmount();
    }
  });

  it("CL-17 run 뒤 압축 예약이 있어도 죽은 연결로 압축을 보내지 않는다 (RUN_END 와 다른 점)", async () => {
    const m = mount();
    try {
      await vi.waitFor(() => expect(m.emitter.listenerCount("connectionLost")).toBe(1));
      m.compactPendingRef.current = true;
      m.emitter.emit("connectionLost");
      expect(m.onCompact).not.toHaveBeenCalled();
      expect(m.actions.map((a) => a.type)).toEqual(["CONNECTION_LOST"]);
    } finally {
      m.app.unmount();
    }
  });

  it("unmount 하면 구독을 푼다", async () => {
    const m = mount();
    await vi.waitFor(() => expect(m.emitter.listenerCount("connectionLost")).toBe(1));
    m.app.unmount();
    expect(m.emitter.listenerCount("connectionLost")).toBe(0);
  });
});

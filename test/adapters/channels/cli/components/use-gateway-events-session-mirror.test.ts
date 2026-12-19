/**
 * 다른 창의 승인 답·`/clear` 의 화면 배선 (T-234) — 렌더러 이벤트 → 리듀서 액션.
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
  const order: string[] = [];
  function Probe(): React.ReactElement {
    useGatewayEvents({
      emitter, onCompact: undefined, dispatch: (a: ReplAction) => order.push(a.type),
      runStartRef: { current: null }, setRunStartTime: () => {}, compactPendingRef: { current: false },
      resetScreen: () => order.push("resetScreen"), text: cliText("ko").repl,
    });
    return React.createElement(Text, null, "probe");
  }
  const stdout = new PassThrough() as PassThrough & { columns: number; rows: number; isTTY: boolean };
  stdout.columns = 80;
  stdout.rows = 24;
  stdout.isTTY = true;
  const app = render(React.createElement(Probe), { stdout: stdout as never, debug: true, exitOnCtrlC: false, patchConsole: false });
  return { emitter, order, app };
}

describe("useGatewayEvents — 다른 창 (T-234)", () => {
  it("permissionSettled 는 PERMISSION_SETTLED 를, sessionCleared 는 /clear 와 같은 resetScreen → CONVERSATION_CHANGED 를 낸다", async () => {
    const m = mount();
    try {
      await vi.waitFor(() => expect(m.emitter.listenerCount("sessionCleared")).toBe(1));
      m.emitter.emit("permissionSettled", "X", undefined);
      m.emitter.emit("sessionCleared");
      expect(m.order).toEqual(["PERMISSION_SETTLED", "resetScreen", "CONVERSATION_CHANGED"]);
    } finally {
      m.app.unmount();
    }
    expect(m.emitter.listenerCount("permissionSettled")).toBe(0);
    expect(m.emitter.listenerCount("sessionCleared")).toBe(0);
  });
});

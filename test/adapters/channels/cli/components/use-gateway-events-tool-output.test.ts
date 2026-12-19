/**
 * 도구 결과 → TOOL_DONE 의 output 글 (T-1580 특성화). 결과는 wire 로 온 값이라 모양이 제각각이다.
 */
import React from "react";
import { render, Text } from "ink";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import type { ReplEvents } from "../../../../../src/adapters/channels/cli/components/repl-events.js";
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

const cases: Array<[string, unknown, string | undefined]> = [
  ["문자열", "out", "out"],
  ["빈 문자열", "", undefined],
  ["text 객체", { text: "hi" }, "hi"],
  ["빈 text 객체", { text: "" }, undefined],
  ["text 가 문자열이 아닌 객체", { text: 3 }, undefined],
  ["text 없는 객체", {}, undefined],
  ["null", null, undefined],
  ["숫자", 7, undefined],
  ["문자열·text 객체가 섞인 배열", ["a", { text: "b" }, { text: 1 }, null, ["c"]], "a\nb"],
  ["읽을 것이 없는 배열", [{}, 1], undefined],
];

describe("useGatewayEvents — 도구 결과 글 (T-1580)", () => {
  it("결과 모양별 output", async () => {
    const m = mount();
    try {
      await vi.waitFor(() => expect(m.emitter.listenerCount("toolDone")).toBe(1));
      for (const [, result] of cases) m.emitter.emit("toolDone", "r1", "t1", result, false);
      const outputs = m.actions.map((a) => (a.type === "TOOL_DONE" ? a.output : "not-tool-done"));
      expect(outputs).toEqual(cases.map(([, , want]) => want));
    } finally {
      m.app.unmount();
    }
  });
});

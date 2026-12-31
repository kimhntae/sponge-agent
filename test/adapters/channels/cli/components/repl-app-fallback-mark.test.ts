/**
 * T-2408 — run 이 끝났을 때 대체 모델이 답했으면 실제로 그린 상태줄에 `⚠` 가 붙고, 원래 모델이 답하면 사라진다.
 * `StatusBar` 의 prop 이 선택이라 `ReplApp` 이 넘기지 않아도 타입 검사가 잡지 못한다. 그래서 그려진 글로 본다.
 */
import React from "react";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters as plain } from "node:util";
import { render as inkRender } from "ink";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReplApp } from "../../../../../src/adapters/channels/cli/components/ReplApp.js";
import type { ReplEvents } from "../../../../../src/adapters/channels/cli/components/repl-events.js";
import { cliText } from "../../../../../src/adapters/channels/cli/cli-text.js";
import { SlashCommandHandler } from "../../../../../src/adapters/channels/cli/slash-handler.js";

type FakeStdout = PassThrough & { columns: number; rows: number; isTTY: boolean };

function mount() {
  const noop = (): void => {};
  const stdout = new PassThrough() as FakeStdout;
  stdout.columns = 100;
  stdout.rows = 40;
  stdout.isTTY = true;
  let written = "";
  stdout.on("data", (chunk: Buffer) => {
    written += chunk.toString();
  });
  const stdin = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode: (on: boolean) => void; ref: () => void; unref: () => void };
  stdin.isTTY = true;
  stdin.setRawMode = noop;
  stdin.ref = noop;
  stdin.unref = noop;
  const emitter = new EventEmitter<ReplEvents>();
  const app = inkRender(
    React.createElement(ReplApp, {
      emitter,
      onSendMessage: vi.fn(),
      onShellCommand: vi.fn(),
      onRespondPermission: vi.fn(),
      onFetchModels: vi.fn(),
      onSetModel: vi.fn(),
      onAbort: vi.fn(),
      onExit: vi.fn(),
      slashHandler: new SlashCommandHandler(cliText("ko").slash),
      model: "claude-x",
      version: "0.1.0",
      locale: "ko",
    }),
    // `CI` 가 있으면 Ink 는 끝날 때만 그린다. 도는 동안의 화면을 보는 테스트라 켜 둔다.
    { stdout: stdout as never, stdin: stdin as never, exitOnCtrlC: false, patchConsole: false, interactive: true },
  );
  // The banner — and with it every settled entry — prints once the working folder is known.
  emitter.emit("workspaceChanged", "/tmp/ws");
  return {
    app,
    emitter,
    /** 마지막으로 그린 상태줄 — 토큰 칸이 있는 줄. */
    statusLine: () => plain(written).split("\n").filter((line) => line.includes("total)")).at(-1),
  };
}

const tick = (ms = 30): Promise<void> => new Promise((r) => setTimeout(r, ms));

let mounted: ReturnType<typeof mount> | undefined;
afterEach(() => {
  mounted?.app.unmount();
  mounted = undefined;
});

describe("ReplApp — 상태줄의 대체 모델 표시 (T-2408)", () => {
  it("V1 대체 모델이 답하면 ⚠ 가 이름 앞에 붙고, 원래 모델이 답한 run 뒤에는 이름만 남는다", async () => {
    const m = (mounted = mount());
    await tick();
    m.emitter.emit("runStart", "run-1");
    m.emitter.emit("runEnd", "run-1", "completed", { model: "backup-model", substituted: true, sessionTotalInput: 11, sessionTotalOutput: 7 }, undefined);
    await vi.waitFor(() => expect(m.statusLine()).toContain("⚠ backup-model"));

    m.emitter.emit("runStart", "run-2");
    m.emitter.emit("runEnd", "run-2", "completed", { model: "claude-x", sessionTotalInput: 21, sessionTotalOutput: 9 }, undefined);
    await vi.waitFor(() => expect(m.statusLine()).toContain("claude-x"));
    expect(m.statusLine()).not.toContain("⚠");
  });
});

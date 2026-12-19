/**
 * 열린 승인 창을 새 요청이 바로 갈아치워도 새 창으로 다시 열린다 (T-1159) — run 20261109_t1159-approval-stray-enter §5 G5·G6.
 * 새 창은 뜬 직후 Enter 를 받지 않는 구간을 다시 시작하고, 앞 창에서 옮긴 선택이 아니라 첫 줄에서 열린다.
 * 실제 Ink 로 ReplApp 을 그리고, Enter 보호 구간은 가짜 시계(setTimeout·clearTimeout 만)로 넘긴다 — 실제 시간으로 재면
 * 부하가 높을 때 창이 그려진 뒤 Enter 까지의 틈이 구간보다 길어져 흔들린다(T-2075). 가짜 시계는 afterEach 에서 되돌린다.
 */
import React from "react";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { render as inkRender } from "ink";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReplApp } from "../../../../../src/adapters/channels/cli/components/ReplApp.js";
import { ENTER_GUARD_MS } from "../../../../../src/adapters/channels/cli/components/ConfirmDialog.js";
import type { ReplEvents } from "../../../../../src/adapters/channels/cli/components/repl-events.js";
import { cliText } from "../../../../../src/adapters/channels/cli/cli-text.js";
import { SlashCommandHandler } from "../../../../../src/adapters/channels/cli/slash-handler.js";
import type { PermissionChallengeParams } from "../../../../../src/contracts/gateway/payloads.js";

const KO = cliText("ko").confirm;
const DOWN = "\u001B[B";
const ENTER = "\r";

// A two-option window named by its project; the skill re-approval window this used is gone (T-1179).
const skill = (name: string): PermissionChallengeParams => ({
  command: "Roll back?",
  kind: "rollback",
  toolName: "rollback",
  scopes: ["once"],
  rollback: { project: name, file: "memory.md", sources: ["web_fetch"], lines: ["a"], changedSince: false },
});

// Fake clock: only setTimeout/clearTimeout, so the guard timer is ours and the real event loop (setImmediate) still turns.
const pastGuard = () => vi.advanceTimersByTimeAsync(ENTER_GUARD_MS + 100);
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
const settle = async () => {
  for (let i = 0; i < 10; i++) await turn();
};
// Let React/Ink flush without moving the fake clock (waitFor would advance it and could cross the guard).
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await turn();
  }
  expect(check()).toBe(true);
}

function mount() {
  const noop = (): void => {};
  const stdout = new PassThrough() as PassThrough & { columns: number; rows: number; isTTY: boolean };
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
  const onRespondPermission = vi.fn();
  const app = inkRender(
    React.createElement(ReplApp, {
      emitter,
      onSendMessage: vi.fn(),
      onShellCommand: vi.fn(),
      onRespondPermission,
      onFetchModels: vi.fn(),
      onSetModel: vi.fn(),
      onAbort: vi.fn(),
      onExit: vi.fn(),
      slashHandler: new SlashCommandHandler(cliText("ko").slash),
      model: "claude-x",
      version: "0.1.0",
      locale: "ko",
    }),
    { stdout: stdout as never, stdin: stdin as never, exitOnCtrlC: false, patchConsole: false, debug: true },
  );
  return { app, emitter, onRespondPermission, written: () => written, press: (keys: string) => stdin.write(keys) };
}

describe("ReplApp — 새 승인 요청은 새 창으로 열린다 (T-1159)", () => {
  let current: ReturnType<typeof mount> | null = null;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  afterEach(() => {
    current?.app.unmount();
    current = null;
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("G5 열린 창을 새 요청이 바꾸면 구간이 다시 시작되고, 구간 뒤 Enter 는 새 요청에 답한다", async () => {
    const m = (current = mount());
    m.emitter.emit("runStart", "run-1");
    m.emitter.emit("permissionChallenge", "req-1", skill("first-skill"));
    await until(() => m.written().includes("first-skill"));
    await pastGuard();
    m.emitter.emit("permissionChallenge", "req-2", skill("second-skill"));
    await until(() => m.written().includes("second-skill"));
    await settle();
    m.press(ENTER);
    await vi.advanceTimersByTimeAsync(100);
    await turn();
    expect(m.onRespondPermission).not.toHaveBeenCalled();
    await pastGuard();
    m.press(ENTER);
    await until(() => m.onRespondPermission.mock.calls.length > 0);
    expect(m.onRespondPermission).toHaveBeenCalledExactlyOnceWith("req-2", "once");
  });

  it("G6 앞 창에서 거부 줄로 옮겨 뒀어도 새 창은 첫 줄(승인)에서 열린다", async () => {
    const m = (current = mount());
    m.emitter.emit("runStart", "run-1");
    m.emitter.emit("permissionChallenge", "req-1", skill("first-skill"));
    await until(() => m.written().includes("first-skill"));
    m.press(DOWN);
    await until(() => m.written().includes(`▶ ${KO.rollbackDeny}`));
    m.emitter.emit("permissionChallenge", "req-2", skill("second-skill"));
    await until(() => m.written().includes("second-skill"));
    await pastGuard();
    m.press(ENTER);
    await until(() => m.onRespondPermission.mock.calls.length > 0);
    expect(m.onRespondPermission).toHaveBeenCalledExactlyOnceWith("req-2", "once");
  });
});

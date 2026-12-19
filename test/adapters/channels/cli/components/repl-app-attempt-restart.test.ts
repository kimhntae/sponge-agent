/**
 * T-1350 — failover 가 앞 시도의 확정 줄을 정리하면 `<Static>` 이 이미 찍은 화면을 위에서부터 다시 그린다.
 * run 20261115_t1350-failover-residue §5 FR11·FR12·FR22.
 *
 * `repl-app-fit.test.ts` 와 같은 하네스 — 실제 Ink(비 debug, TTY 흉내 stdout)로 ReplApp 을 그리고,
 * 화면·스크롤백 지우기(`clearScreen` 의 시퀀스)가 몇 번 나왔는지 센다.
 */
import React from "react";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters as plain } from "node:util";
import { render as inkRender, renderToString } from "ink";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReplApp } from "../../../../../src/adapters/channels/cli/components/ReplApp.js";
import { ChatEntryRow } from "../../../../../src/adapters/channels/cli/components/ChatLog.js";
import type { ReplEvents } from "../../../../../src/adapters/channels/cli/components/repl-events.js";
import { cliText } from "../../../../../src/adapters/channels/cli/cli-text.js";
import { restoreEntries } from "../../../../../src/adapters/channels/cli/restore-entries.js";
import { SlashCommandHandler } from "../../../../../src/adapters/channels/cli/slash-handler.js";

const RESET = "\x1B[2J\x1B[3J\x1B[H";
const STALE = "앞-시도-문단-STALE";
const FRESH = "다음-모델-답-FRESH";
const LABEL = cliText("ko").repl.toolEarlierAttempt;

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
    { stdout: stdout as never, stdin: stdin as never, exitOnCtrlC: false, patchConsole: false },
  );
  // The banner — and with it every settled entry — prints once the working folder is known.
  emitter.emit("workspaceChanged", "/tmp/ws");
  return {
    app,
    emitter,
    written: () => written,
    resets: () => written.split(RESET).length - 1,
    /** What was written after the last full reset — the screen as it now stands. */
    sinceLastReset: () => written.slice(written.lastIndexOf(RESET) + RESET.length),
    press: (keys: string) => stdin.write(keys),
  };
}

const tick = (ms = 30): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** First attempt: a paragraph, then a tool that ends in an error; the failover notice; the next attempt starts. */
async function failOver(m: ReturnType<typeof mount>): Promise<void> {
  m.emitter.emit("runStart", "run-1");
  m.emitter.emit("chunk", STALE, STALE);
  m.emitter.emit("toolStart", "run-1", "t1", "bash", { command: "sleep 20" });
  m.emitter.emit("toolDone", "run-1", "t1", "killed", true);
  m.emitter.emit("systemMessage", "cc-haiku 실패(unknown) → 다음 후보로", "warning", undefined);
  await tick();
  m.emitter.emit("attemptRestart", "run-1");
  await tick();
}

let mounted: ReturnType<typeof mount> | undefined;
afterEach(() => {
  mounted?.app.unmount();
  mounted = undefined;
});

describe("ReplApp — failover 뒤 다시 그리기 (T-1350)", () => {
  it("T-1350 FR11 앞 시도 정리 뒤 화면을 한 번 지우고, 다시 그린 화면에 앞 시도 글은 없고 표지 단 도구 줄은 있다", async () => {
    const m = (mounted = mount());
    await tick();
    const before = m.resets();
    await failOver(m);
    expect(m.resets() - before).toBe(1);
    m.emitter.emit("chunk", FRESH, FRESH);
    m.emitter.emit("runEnd", "run-1", "completed", undefined, undefined);
    await tick();
    const screen = m.sinceLastReset();
    expect(screen).not.toContain(STALE);
    expect(screen).toContain(`bash(sleep 20) · ${LABEL}`);
    expect(screen).toContain("다음 후보로");
    expect(screen).toContain(FRESH);
    expect(screen.indexOf(`bash(sleep 20) · ${LABEL}`)).toBeLessThan(screen.indexOf("다음 후보로"));
  });

  it("T-1350 FR12 /usage 오버레이가 열린 동안에는 지우지 않고, 닫힌 뒤 한 번 지운다", async () => {
    const m = (mounted = mount());
    await tick();
    m.emitter.emit("runStart", "run-1");
    m.emitter.emit("chunk", STALE, STALE);
    m.emitter.emit("toolStart", "run-1", "t1", "bash", { command: "sleep 20" });
    m.emitter.emit("toolDone", "run-1", "t1", "killed", true);
    await tick();
    // Closed again before the overlay's own open delay, so it never writes to the process's real stdout.
    m.emitter.emit("usageOverlay", { hint: { keys: ["q"], text: "닫기" }, chapters: [] });
    await tick(5);
    const before = m.resets();
    m.emitter.emit("attemptRestart", "run-1");
    await tick(5);
    expect(m.resets() - before).toBe(0);
    m.press("q");
    await tick();
    expect(m.resets() - before).toBe(1);
  });

  it("T-1350 FR22 실시간 화면의 앞 시도 도구 머리 줄은 /resume 이 그린 머리 줄과 같다", async () => {
    const m = (mounted = mount());
    await tick();
    await failOver(m);
    const live = plain(m.sinceLastReset());
    const [, restoredTool] = restoreEntries(
      [
        { role: "user", text: "q", runId: "r" },
        { role: "tool", toolName: "bash", input: { command: "sleep 20" }, runId: "r", attempt: 1 },
        { role: "assistant", text: FRESH, runId: "r", attempt: 2 },
      ],
      cliText("ko").restoredToolCutOff,
    );
    const header = plain(renderToString(React.createElement(ChatEntryRow, { entry: restoredTool!, earlierAttemptLabel: LABEL }), { columns: 100 }))
      .split("\n")[0]!
      .trim();
    expect(header).toContain(LABEL);
    expect(live).toContain(header);
  });
});

/**
 * T-1846 — `sponge chat` 이 화면 전에 찍은 접속 줄·⚠ 경고를 TUI 가 배너 아래에 그리고, 화면을 다시 그려도(기록 복원·
 * `/clear`·폭 변경) 남는다. 다시 그리기는 스크롤백까지 지우므로(`\x1b[3J`) 그 뒤에 찍힌 것만 화면에 남는다.
 *
 * 실제 Ink(비 debug, TTY 흉내 stdout)로 ReplApp 을 그린다. 타이머는 진짜 시간으로 둔다.
 */
import React from "react";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { render as inkRender } from "ink";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReplApp } from "../../../../../src/adapters/channels/cli/components/ReplApp.js";
import { ConnectNotices } from "../../../../../src/adapters/channels/cli/components/ConnectNotices.js";
import type { ReplEvents } from "../../../../../src/adapters/channels/cli/components/repl-events.js";
import type { ChatEntry } from "../../../../../src/adapters/channels/cli/components/ChatLog.js";
import { cliText } from "../../../../../src/adapters/channels/cli/cli-text.js";
import { SlashCommandHandler } from "../../../../../src/adapters/channels/cli/slash-handler.js";
import { COLOR } from "../../../../../src/adapters/channels/cli/theme.js";
import type { ChatConnectNotice } from "../../../../../src/contracts/channels/chat-connect-notices.js";
import { createConnectNoticesFallback } from "../../../../../src/entrypoints/cli/connect-notices.js";

/** What `clearScreen` writes last: the scrollback erase. Everything after it is what the terminal still shows. */
const SCROLLBACK_CLEAR = "\u001b[3J";
const BANNER = "🧽 sponge";
const WARNING = "⚠ telegram 폴링이 멈췄습니다 — 메시지를 받지 못합니다. 로그를 확인하세요: /l/gateway.log";
const CONNECTED = "Gateway 연결됨 (세션 모드)";
const NOTICES: ChatConnectNotice[] = [
  { text: WARNING, severity: "warning" },
  { text: CONNECTED, severity: "info" },
];
const HISTORY: ChatEntry[] = [
  { id: "h-u1", type: "user", text: "history-user-line" },
  { id: "h-a1", type: "assistant", text: "history-assistant-line" },
];

type FakeStdout = PassThrough & { columns: number; rows: number; isTTY: boolean };

function mount(connectNotices?: readonly ChatConnectNotice[], onConnectNoticesDrawn?: () => void) {
  const noop = (): void => {};
  const stdout = new PassThrough() as FakeStdout;
  stdout.columns = 120;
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
      ...(connectNotices !== undefined ? { connectNotices } : {}),
      ...(onConnectNoticesDrawn !== undefined ? { onConnectNoticesDrawn } : {}),
    }),
    { stdout: stdout as never, stdin: stdin as never, exitOnCtrlC: false, patchConsole: false },
  );
  return {
    app,
    emitter,
    written: () => written,
    /** What remains on the terminal: output after the last scrollback clear (all of it when there was none). */
    shown: () => written.slice(written.lastIndexOf(SCROLLBACK_CLEAR) + 1),
    resizeColumns: (columns: number) => {
      stdout.columns = columns;
      stdout.emit("resize");
    },
  };
}

const count = (haystack: string, needle: string): number => haystack.split(needle).length - 1;

/** Index of `needle` in `text`, asserting it is there. */
function at(text: string, needle: string): number {
  const i = text.indexOf(needle);
  expect(i, `missing: ${needle}`).toBeGreaterThan(-1);
  return i;
}

describe("T-1846 ReplApp — 접속 줄은 배너 아래에 그려지고 다시 그려도 남는다", () => {
  let current: ReturnType<typeof mount> | null = null;
  afterEach(() => {
    current?.app.unmount();
    current = null;
  });

  it("T-1846 CN-12 빈 대화: 배너 → 접속 줄 둘(넘긴 순서) — 각 줄 정확히 한 번", async () => {
    const m = (current = mount(NOTICES));
    m.emitter.emit("workspaceChanged", "~/p");
    await vi.waitFor(() => expect(m.written()).toContain(CONNECTED));
    const out = m.written();
    expect(count(out, WARNING)).toBe(1);
    expect(count(out, CONNECTED)).toBe(1);
    expect(at(out, BANNER)).toBeLessThan(at(out, WARNING));
    expect(at(out, WARNING)).toBeLessThan(at(out, CONNECTED));
  });

  it("T-1846 CN-13 기록이 있는 대화로 접속(sessionRestored = 스크롤백 지우기 + 대화 교체) 뒤에도 배너 다음·대화 앞에 한 번", async () => {
    const m = (current = mount(NOTICES));
    m.emitter.emit("workspaceChanged", "~/p");
    await vi.waitFor(() => expect(m.written()).toContain(CONNECTED));
    m.emitter.emit("sessionRestored", HISTORY, "resume");
    await vi.waitFor(() => expect(m.shown()).toContain("history-assistant-line"));
    expect(m.written()).toContain(SCROLLBACK_CLEAR);
    const shown = m.shown();
    expect(count(shown, WARNING)).toBe(1);
    expect(count(shown, CONNECTED)).toBe(1);
    expect(at(shown, BANNER)).toBeLessThan(at(shown, WARNING));
    expect(at(shown, CONNECTED)).toBeLessThan(at(shown, "history-user-line"));
  });

  it("T-1846 CN-14 이어서 다른 창 /clear(sessionCleared)·폭 변경으로 다시 그려도 매번 한 번 — 대화 줄은 사라져도 접속 줄은 남는다", async () => {
    const m = (current = mount(NOTICES));
    m.emitter.emit("workspaceChanged", "~/p");
    m.emitter.emit("sessionRestored", HISTORY, "resume");
    await vi.waitFor(() => expect(m.shown()).toContain("history-assistant-line"));

    const clearsBefore = count(m.written(), SCROLLBACK_CLEAR);
    m.emitter.emit("sessionCleared", "elsewhere");
    await vi.waitFor(() => expect(count(m.written(), SCROLLBACK_CLEAR)).toBe(clearsBefore + 1));
    await vi.waitFor(() => expect(m.shown()).toContain(CONNECTED));
    expect(m.shown()).not.toContain("history-user-line");
    expect(count(m.shown(), WARNING)).toBe(1);
    expect(count(m.shown(), CONNECTED)).toBe(1);

    m.resizeColumns(100);
    await vi.waitFor(() => expect(count(m.written(), SCROLLBACK_CLEAR)).toBe(clearsBefore + 2));
    await vi.waitFor(() => expect(m.shown()).toContain(CONNECTED));
    expect(count(m.shown(), WARNING)).toBe(1);
    expect(count(m.shown(), CONNECTED)).toBe(1);
    expect(at(m.shown(), BANNER)).toBeLessThan(at(m.shown(), WARNING));
  });

  it("T-1846 CN-15 접속 줄이 찍힌 뒤 새 줄이 settle 되면 뒤에 붙고 접속 줄은 다시 찍히지 않는다", async () => {
    const m = (current = mount(NOTICES));
    m.emitter.emit("workspaceChanged", "~/p");
    await vi.waitFor(() => expect(m.written()).toContain(CONNECTED));
    for (const n of [1, 2, 3]) m.emitter.emit("systemMessage", `later-line-${n}`, undefined, undefined);
    await vi.waitFor(() => expect(m.written()).toContain("later-line-3"));
    const out = m.written();
    expect(out).not.toContain(SCROLLBACK_CLEAR);
    expect(count(out, WARNING)).toBe(1);
    expect(count(out, CONNECTED)).toBe(1);
    expect(at(out, CONNECTED)).toBeLessThan(at(out, "later-line-1"));
    expect(at(out, "later-line-1")).toBeLessThan(at(out, "later-line-3"));
  });

  it("T-1846 CN-16 접속 줄이 없으면(prop 없음·빈 목록) 배너 바로 다음이 대화 — 지금과 같은 출력", async () => {
    const outputs: string[] = [];
    for (const notices of [undefined, []]) {
      const m = mount(notices);
      m.emitter.emit("workspaceChanged", "~/p");
      m.emitter.emit("systemMessage", "first-line", undefined, undefined);
      await vi.waitFor(() => expect(m.written()).toContain("first-line"));
      outputs.push(m.written());
      m.app.unmount();
    }
    expect(outputs[1]).toBe(outputs[0]);
    expect(outputs[0]).not.toContain("Gateway 연결됨");
  });

  it("T-1846 CN-12 등급 색: warning 줄은 COLOR.warning, info 줄은 COLOR.info", () => {
    const element = ConnectNotices({ notices: NOTICES });
    const lines = React.Children.toArray((element.props as { children: React.ReactNode }).children) as React.ReactElement<{ color: string; children: string }>[];
    expect(lines.map((line) => [line.props.children, line.props.color])).toEqual([
      [WARNING, COLOR.warning],
      [CONNECTED, COLOR.info],
    ]);
    expect(COLOR.warning).not.toBe(COLOR.info);
  });
});

describe("T-1849 ReplApp — 접속 줄을 그린 뒤에만 알리고, 그 신호로 stderr 사본이 멈춘다", () => {
  let current: ReturnType<typeof mount> | null = null;
  afterEach(() => {
    current?.app.unmount();
    current = null;
  });

  /** CLI 진입점처럼 화면 신호를 폴백에 잇는다 — 폴백이 쓴 글자는 `stderr` 에 모인다. */
  function mountWithFallback() {
    let stderr = "";
    const fallback = createConnectNoticesFallback(NOTICES, (text) => {
      stderr += text;
    });
    const drawn = vi.fn(() => fallback.drawn());
    const m = mount(NOTICES, drawn);
    return { m, fallback, drawn, stderr: () => stderr };
  }

  it("T-1849 CN-22 작업 폴더가 오기 전에는 알리지 않고, 접속 줄이 찍힌 뒤에 알린다(알릴 때 이미 출력에 있다)", async () => {
    let writtenAtSignal = "";
    const drawn = vi.fn(() => {
      writtenAtSignal = current!.written();
    });
    const m = (current = mount(NOTICES, drawn));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(drawn).not.toHaveBeenCalled();
    m.emitter.emit("workspaceChanged", "~/p");
    await vi.waitFor(() => expect(drawn).toHaveBeenCalled());
    expect(writtenAtSignal).toContain(WARNING);
    expect(writtenAtSignal).toContain(CONNECTED);
  });

  it("T-1849 CN-23 기록 있는 대화로 다시 그리고(sessionRestored·sessionCleared·폭 변경) 끝나도 stderr 사본은 0회, 화면에는 각 줄 한 번", async () => {
    const h = mountWithFallback();
    current = h.m;
    h.m.emitter.emit("workspaceChanged", "~/p");
    h.m.emitter.emit("sessionRestored", HISTORY, "resume");
    await vi.waitFor(() => expect(h.m.shown()).toContain("history-assistant-line"));
    h.m.emitter.emit("sessionCleared", "elsewhere");
    h.m.resizeColumns(100);
    await vi.waitFor(() => expect(h.m.shown()).toContain(CONNECTED));
    expect(h.drawn).toHaveBeenCalled();
    h.fallback.printIfNotDrawn();
    expect(h.stderr()).toBe("");
    expect(count(h.m.shown(), WARNING)).toBe(1);
    expect(count(h.m.shown(), CONNECTED)).toBe(1);
  });

  it("T-1849 CN-25 (a) 그리기 전에 끝나면 stderr 에 각 줄 한 번 (b) 1.5초 뒤 배너와 함께 그린 다음 끝나면 stderr 0회", async () => {
    const early = mountWithFallback();
    current = early.m;
    early.fallback.printIfNotDrawn();
    expect(count(early.stderr(), WARNING)).toBe(1);
    expect(count(early.stderr(), CONNECTED)).toBe(1);
    expect(early.m.written()).not.toContain(CONNECTED);
    early.m.app.unmount();

    const late = mountWithFallback();
    current = late.m;
    await vi.waitFor(() => expect(late.drawn).toHaveBeenCalled(), { timeout: 4000 });
    late.fallback.printIfNotDrawn();
    expect(late.stderr()).toBe("");
    expect(count(late.m.written(), CONNECTED)).toBe(1);
  });
});

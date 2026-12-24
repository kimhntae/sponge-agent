/**
 * T-2218 §5 N — 화면보다 긴 답을 다시 그릴 때 이미 계산한 것을 다시 계산하지 않는다. 걸린 시간이 아니라 답을 읽는
 * 함수가 불린 횟수로 본다. 실제 Ink 로 `ReplApp` 을 그린다.
 */
import React from "react";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { render } from "ink";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReplApp } from "../../../../../src/adapters/channels/cli/components/ReplApp.js";
import type { ReplEvents } from "../../../../../src/adapters/channels/cli/components/repl-events.js";
import { cliText } from "../../../../../src/adapters/channels/cli/cli-text.js";
import { markdownLines } from "../../../../../src/adapters/channels/cli/markdown-lines.js";
import { SlashCommandHandler } from "../../../../../src/adapters/channels/cli/slash-handler.js";
import { finalMarkdownPrefix } from "../../../../../src/core/text/markdown.js";
import { TerminalScreen } from "../../../../helpers/terminal-screen.js";

vi.mock("../../../../../src/core/text/markdown.js", async (original) => {
  const real = await original<typeof import("../../../../../src/core/text/markdown.js")>();
  return { ...real, finalMarkdownPrefix: vi.fn(real.finalMarkdownPrefix) };
});
vi.mock("../../../../../src/adapters/channels/cli/markdown-lines.js", async (original) => {
  const real = await original<typeof import("../../../../../src/adapters/channels/cli/markdown-lines.js")>();
  return { ...real, markdownLines: vi.fn(real.markdownLines) };
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const noop = (): void => {};
const PARAGRAPHS = Array.from({ length: 40 }, (_, i) => `M${String(i).padStart(2, "0")} 문단\n\n`).join("");

function mount() {
  const rows = 23;
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows, isTTY: true });
  const screen = new TerminalScreen(rows, 80);
  stdout.on("data", (chunk: Buffer) => screen.write(chunk.toString()));
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: noop, ref: noop, unref: noop });
  const emitter = new EventEmitter<ReplEvents>();
  const app = render(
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
    { stdout: stdout as never, stdin: stdin as never, exitOnCtrlC: false, patchConsole: false, interactive: true },
  );
  emitter.emit("workspaceChanged", "/work");
  const shown = (part: string) => vi.waitFor(() => expect(screen.all().join("\n")).toContain(part), { timeout: 5000 });
  return { app, emitter, screen, shown, press: (keys: string) => stdin.write(keys) };
}

const calls = (): { prefix: number; lines: number } => ({
  prefix: vi.mocked(finalMarkdownPrefix).mock.calls.length,
  lines: vi.mocked(markdownLines).mock.calls.length,
});

describe("ReplApp — 넘친 답을 다시 그리는 값 (T-2218)", () => {
  let current: ReturnType<typeof mount> | undefined;
  afterEach(() => {
    current?.app.unmount();
    current = undefined;
    vi.clearAllMocks();
  });

  async function streamed(markdown: string): Promise<ReturnType<typeof mount>> {
    const m = (current = mount());
    m.emitter.emit("runStart", "run-1");
    m.emitter.emit("chunk", markdown, markdown);
    await sleep(300);
    return m;
  }

  it("N1 답이 그대로인 다시 그리기(키 입력·상태 변화)는 답을 다시 읽지 않는다", async () => {
    const m = await streamed(PARAGRAPHS);
    expect(m.screen.scrollback().length).toBeGreaterThan(0);
    const before = calls();
    expect(before.prefix).toBeGreaterThan(0);
    for (const key of ["q", "w", "e"]) {
      m.press(key);
      await sleep(50);
    }
    await m.shown("❯ qwe");
    // 입력칸만이 아니라 화면 전체가 다시 그려지는 변화.
    m.emitter.emit("bypassChanged", true);
    await sleep(100);
    expect(calls()).toEqual(before);
  });

  it("N2 줄바꿈 없는 조각 하나는 흐르는 답만 한 번 배치한다", async () => {
    const m = await streamed(PARAGRAPHS);
    const before = calls();
    m.emitter.emit("chunk", "이어지는 글", `${PARAGRAPHS}이어지는 글`);
    await m.shown("이어지는 글");
    await sleep(100);
    expect(calls()).toEqual({ prefix: before.prefix, lines: before.lines + 1 });
  });

  it("N4 새 문단이 확정돼 찍힐 때는 흐르는 답과 확정된 앞부분을 한 번씩만 배치한다", async () => {
    const m = await streamed(PARAGRAPHS);
    const before = calls();
    const scrolled = m.screen.scrollback().length;
    m.emitter.emit("chunk", "새 문단\n\n", `${PARAGRAPHS}새 문단\n\n`);
    await m.shown("새 문단");
    await sleep(100);
    expect(m.screen.scrollback().length).toBeGreaterThan(scrolled);
    expect(calls()).toEqual({ prefix: before.prefix + 1, lines: before.lines + 2 });
  });

  it("N3 화면에 다 들어오는 답은 확정된 앞부분을 구하지 않는다", async () => {
    const m = await streamed("짧은 답\n\n둘째 문단\n");
    await m.shown("둘째 문단");
    expect(calls().prefix).toBe(0);
  });
});

/**
 * T-2224 §5 F — 답이 흐를 때 아랫단(입력칸·상태 줄)의 높이를 재느라 화면 전체를 한 번 더 그리지 않고, 아랫단의 높이가
 * 정말 바뀌면 안다. 걸린 시간이 아니라 React 경고와 `ReplApp` 이 그려진 횟수로 본다. 실제 Ink 로 그리고 타이머는 진짜다.
 */
import React from "react";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { render } from "ink";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReplApp } from "../../../../../src/adapters/channels/cli/components/ReplApp.js";
import type { ReplEvents } from "../../../../../src/adapters/channels/cli/components/repl-events.js";
import { cliText } from "../../../../../src/adapters/channels/cli/cli-text.js";
import { SlashCommandHandler } from "../../../../../src/adapters/channels/cli/slash-handler.js";
import { TerminalScreen } from "../../../../helpers/terminal-screen.js";

const ROWS = 24;
const COLUMNS = 80;
const CLEAR = "\u001b[2J";
const INK_CLEAR = "\u001b[1;1H\u001b[J";
const DEPTH_WARNING = "Maximum update depth exceeded";
/** 줄바꿈 없는 40자 — 한 조각이 화면 한 줄쯤 된다. */
const PIECE = "가나다라마바사아자 ".repeat(4);
const markers = (from: number, to: number): string[] => Array.from({ length: to - from }, (_, i) => `M${String(from + i).padStart(2, "0")}`);
const paragraphs = (from: number, to: number): string => markers(from, to).map((m) => `${m} 문단\n\n`).join("");
/** 화면 줄들에 보이는 답의 표식, 위에서 아래로. */
const markersIn = (rows: readonly string[]): string[] => rows.flatMap((row) => /\b(M\d\d) 문단/u.exec(row)?.[1] ?? []);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const noop = (): void => {};

let renders = 0;
function Counted(props: React.ComponentProps<typeof ReplApp>): React.ReactElement {
  renders++;
  return ReplApp(props);
}

function mount(rows = ROWS) {
  const stdout = Object.assign(new PassThrough(), { columns: COLUMNS, rows, isTTY: true });
  const screen = new TerminalScreen(rows, COLUMNS);
  let written = "";
  let doubled = false;
  stdout.on("data", (chunk: Buffer) => {
    written += chunk.toString();
    screen.write(chunk.toString());
    const seen = markersIn(screen.all());
    doubled ||= new Set(seen).size !== seen.length;
  });
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: noop, ref: noop, unref: noop });
  const emitter = new EventEmitter<ReplEvents>();
  const app = render(
    React.createElement(Counted, {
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
  emitter.emit("runStart", "run-1");
  let answer = "";
  return {
    app,
    emitter,
    screen,
    chunk: (delta: string): void => {
      answer += delta;
      emitter.emit("chunk", delta, answer);
    },
    press: (keys: string) => stdin.write(keys),
    clears: () => written.split(CLEAR).length + written.split(INK_CLEAR).length - 2,
    /** 쓰기 한 번 직후에라도 같은 답 줄이 두 번 있었나. */
    doubled: () => doubled,
    all: () => markersIn(screen.all()),
    visible: () => markersIn(screen.screen()),
    shown: (part: string) => vi.waitFor(() => expect(screen.screen().join("\n")).toContain(part), { timeout: 5000 }),
  };
}

describe("ReplApp — 아랫단 높이 재기 (T-2224)", () => {
  let current: ReturnType<typeof mount> | undefined;
  afterEach(() => {
    current?.app.unmount();
    current = undefined;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    ["쉬지 않고", () => new Promise((resolve) => setImmediate(resolve))],
    ["5ms 마다", () => sleep(5)],
  ])("F1 줄바꿈 없는 긴 답이 %s 흘러도 React 가 갱신이 너무 깊다고 경고하지 않는다", async (_name, pause) => {
    const errors = vi.spyOn(console, "error").mockImplementation(noop);
    const m = (current = mount());
    for (let i = 0; i < 120; i++) {
      m.chunk(PIECE);
      await pause();
    }
    m.chunk("끝표식");
    await m.shown("끝표식");
    expect(errors.mock.calls.filter((call) => String(call[0]).includes(DEPTH_WARNING))).toEqual([]);
  }, 30_000);

  it("F2 화면이 다 찬 뒤 조각 하나는 화면 전체를 한 번만 그린다", async () => {
    // 스피너·상태 줄의 주기 타이머만 멈춘다. `vi.waitFor` 는 멈춘 타이머를 앞으로 돌리므로 쓰지 않는다.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    /** 그리기가 60ms 동안 늘지 않을 때까지 기다린다. */
    const settled = async (atLeast: number): Promise<void> => {
      const deadline = Date.now() + 2000;
      for (let seen = -1; Date.now() < deadline && (renders < atLeast || renders !== seen); ) {
        seen = renders;
        await sleep(60);
      }
    };
    const m = (current = mount());
    m.chunk(PIECE.repeat(40));
    await sleep(300);
    await settled(0);
    renders = 0;
    await sleep(1000);
    expect(renders).toBe(0);
    for (let i = 0; i < 30; i++) {
      const before = renders;
      m.chunk(PIECE);
      await settled(before + 1);
    }
    expect(renders).toBeGreaterThanOrEqual(30);
    expect(renders).toBeLessThanOrEqual(36);
  }, 30_000);

  async function openCommandList(m: ReturnType<typeof mount>): Promise<void> {
    m.press("/");
    await m.shown("/clear");
    await sleep(200);
  }

  async function closeCommandList(m: ReturnType<typeof mount>): Promise<void> {
    m.press("\u007f");
    await vi.waitFor(() => expect(m.screen.screen().join("\n")).not.toContain("/clear"), { timeout: 5000 });
    await sleep(200);
  }

  /** M00~M39 가 흐르다 멎은 동안 명령 목록을 여닫고(아랫단만 높이가 바뀐다), 답을 더 흘린다. */
  async function expectFootChangesAreSeen(m: ReturnType<typeof mount>): Promise<void> {
    await sleep(200);
    const clears = m.clears();
    const before = m.visible().length;

    await openCommandList(m);
    const whileOpen = m.visible();
    expect(whileOpen.length).toBeLessThanOrEqual(before - 2);
    expect(m.all()).toEqual(markers(0, 40));

    await closeCommandList(m);
    expect(m.visible()[0]).toBe(whileOpen[0]);
    expect(m.all()).toEqual(markers(0, 40));

    m.chunk(paragraphs(40, 60));
    await m.shown("M59");
    await sleep(200);
    expect(Math.abs(m.visible().length - before)).toBeLessThanOrEqual(1);
    expect(m.all()).toEqual(markers(0, 60));
    expect(m.doubled()).toBe(false);
    expect(m.clears()).toBe(clears);
  }

  it("F3·F4 답이 멎은 동안 명령 목록을 여닫아도 답 줄이 빠지거나 겹치지 않고 화면을 지우지 않는다", async () => {
    const m = (current = mount());
    m.chunk(paragraphs(0, 40));
    await expectFootChangesAreSeen(m);
  });

  it("F5 /usage 를 열고 닫은 뒤에도 같다", async () => {
    vi.spyOn(process.stdout, "write").mockImplementation((() => true) as never);
    const m = (current = mount());
    m.chunk(paragraphs(0, 40));
    await sleep(200);
    m.emitter.emit("usageOverlay", { hint: { keys: ["q"], text: "닫기" }, chapters: [] });
    await sleep(200);
    m.press("q");
    await expectFootChangesAreSeen(m);
  });

  it("F6 명령 목록이 다 들어가지 않는 낮은 창에서도 목록을 닫으면 긴 답이 화면에 맞춰진다", async () => {
    const m = (current = mount(12));
    await sleep(200);
    await openCommandList(m);
    await closeCommandList(m);
    const clears = m.clears();
    for (let i = 0; i < 40; i++) {
      m.chunk(paragraphs(i, i + 1));
      await sleep(10);
    }
    await m.shown("M39");
    await sleep(200);
    expect(m.clears()).toBe(clears);
    expect(m.all()).toEqual(markers(0, 40));
  });
});

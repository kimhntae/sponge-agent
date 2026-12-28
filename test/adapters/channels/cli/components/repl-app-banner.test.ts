/**
 * project-fs-boundary D-A6 — 시작 배너는 세션의 작업 폴더를 보여 주고, CLI 를 켠 위치(cwd)는 보여 주지 않는다 (T-A58·T-A60).
 * 배너는 한 번만 인쇄되므로 `ReplApp` 은 작업 폴더가 올 때까지 인쇄를 미루고, 끝내 안 오면 1500ms 뒤에 폴더 없이 인쇄한다.
 * 실제 Ink(debug)로 `ReplApp` 을 그린다. 대기 경계는 `setTimeout` 만 가짜로 두어 시각으로 판정한다.
 */
import React from "react";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { render } from "ink";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReplApp } from "../../../../../src/adapters/channels/cli/components/ReplApp.js";
import type { ReplEvents } from "../../../../../src/adapters/channels/cli/components/repl-events.js";
import { cliText } from "../../../../../src/adapters/channels/cli/cli-text.js";
import { SlashCommandHandler } from "../../../../../src/adapters/channels/cli/slash-handler.js";
import { SMALL_SCREENS, pixelRows, smallCharacter } from "../../../../../src/adapters/channels/cli/character-art.js";
import { BANNER_FRAMES } from "../../../../../src/adapters/channels/cli/character-motion.js";
import type { ChatConnectNotice } from "../../../../../src/contracts/channels/chat-connect-notices.js";
import { lastScreen } from "../../../../helpers/ink-screen.js";

const WAIT_MS = 1500;
const CWD = "/zz-cwd-marker";
const BANNER = "🧽 sponge";
const MESSAGE = "banner-order-probe";
const noop = (): void => {};

/** Lets React and Ink finish what they scheduled; `setImmediate` is not faked. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
}

function mount(
  terminal: { columns?: number; rows?: number; getColorDepth?: () => number } = {},
  extra: { firstChat?: boolean; connectNotices?: readonly ChatConnectNotice[] } = {},
) {
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 40, isTTY: true, ...terminal });
  let written = "";
  const lastWrite = lastScreen(stdout);
  stdout.on("data", (chunk: Buffer) => {
    written += chunk.toString();
  });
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
      ...extra,
    }),
    { stdout: stdout as never, stdin: stdin as never, debug: true, exitOnCtrlC: false, patchConsole: false },
  );
  return {
    app,
    emitter,
    written: () => written,
    lastFrame: () => written.slice(written.lastIndexOf(BANNER)),
    /** Ink(debug)가 마지막으로 쓴 화면 전체 — 인쇄된 줄과 살아 있는 영역. */
    lastWrite,
  };
}

describe("ReplApp — 시작 배너와 작업 폴더", () => {
  let current: ReturnType<typeof mount> | undefined;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.spyOn(process, "cwd").mockReturnValue(CWD);
  });
  afterEach(() => {
    current?.app.unmount();
    current = undefined;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("T-A60 작업 폴더가 오기 전, 대기가 끝나기 전에는 배너도 그 뒤 줄도 인쇄하지 않는다", async () => {
    const m = (current = mount());
    await settle();
    m.emitter.emit("systemMessage", MESSAGE, undefined, undefined);
    await vi.advanceTimersByTimeAsync(WAIT_MS - 1);
    await settle();
    expect(m.written()).not.toContain(BANNER);
    expect(m.written()).not.toContain(MESSAGE);
  });

  it("T-A60 작업 폴더가 오면 바로 인쇄한다 — 폴더 줄은 배너 상자 안, 배너는 그 전에 온 줄보다 위", async () => {
    const m = (current = mount());
    await settle();
    m.emitter.emit("systemMessage", MESSAGE, undefined, undefined);
    m.emitter.emit("workspaceChanged", "~/p");
    await settle();
    const frame = m.lastFrame();
    const lines = frame.split("\n");
    const folder = lines.findIndex((line) => line.includes(cliText("ko").workspaceDir("~/p")));
    const boxBottom = lines.findIndex((line) => line.includes("╯"));
    expect(folder).toBeGreaterThan(-1);
    expect(folder).toBeLessThan(boxBottom);
    expect(lines.findIndex((line) => line.includes(MESSAGE))).toBeGreaterThan(boxBottom);
    expect(m.written()).not.toContain(CWD);
  });

  it("T-A58·T-A60 끝내 오지 않으면 대기 뒤에 폴더 줄 없이 인쇄하고, CLI 를 켠 위치를 대신 보여 주지 않는다", async () => {
    const m = (current = mount());
    await settle();
    await vi.advanceTimersByTimeAsync(WAIT_MS);
    await settle();
    expect(m.written()).toContain(BANNER);
    expect(m.written()).not.toContain(cliText("ko").workspaceDir(""));
    expect(m.written()).not.toContain(CWD);
  });

  it.each([
    ["색이 충분하고 넓으면 캐릭터", { columns: 80, getColorDepth: () => 24 }, true],
    ["256색이면 캐릭터", { columns: 80, getColorDepth: () => 8 }, true],
    ["색이 없으면(NO_COLOR·파이프) 상자", { columns: 80, getColorDepth: () => 1 }, false],
    ["16색이면 상자", { columns: 80, getColorDepth: () => 4 }, false],
    ["좁으면 상자", { columns: 60, getColorDepth: () => 24 }, false],
  ])("T-2084 %s 배너를 인쇄한다", async (_name, terminal, character) => {
    const m = (current = mount(terminal));
    await settle();
    m.emitter.emit("workspaceChanged", "~/p");
    await settle();
    expect(m.written()).toContain(BANNER);
    expect(m.written().includes("▀")).toBe(character);
    expect(m.written().includes("╭")).toBe(!character);
  });
});

/**
 * T-2097 — 캐릭터 배너는 첫 메시지를 보내기 전까지 살아 있는 영역에서 움직이고, 대화가 시작되면 그 표정의 첫 그림으로
 * 한 번 찍힌다. 그림은 색이 달라지면 찍히는 반 칸 글자도 달라지므로 글자로 판정한다.
 */
describe("ReplApp — 시작 배너의 표정과 움직임 (T-2097)", () => {
  const COLOR_TERMINAL = { columns: 80, getColorDepth: () => 24 };
  /** 도트판이 터미널에 찍히는 글자 — 네 줄을 한 덩어리로 보지 않고 줄마다 본다. */
  const cells = (screen: readonly string[]): string[] =>
    pixelRows(smallCharacter(screen)).map((runs) => runs.map((r) => r.text).join(""));
  const shows = (frame: string, screen: readonly string[]): boolean => cells(screen).every((row) => frame.includes(row));
  const count = (text: string, needle: string): number => text.split(needle).length - 1;
  const WARNING: ChatConnectNotice = { text: "⚠ zz-warning-probe", severity: "warning" };

  let current: ReturnType<typeof mount> | undefined;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  afterEach(() => {
    current?.app.unmount();
    current = undefined;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function started(...args: Parameters<typeof mount>): Promise<ReturnType<typeof mount>> {
    const m = (current = mount(...args));
    await settle();
    m.emitter.emit("workspaceChanged", "~/p");
    await settle();
    return m;
  }

  it("아무 말도 하기 전에는 눈을 깜빡인다 — 그림이 시간에 따라 바뀐다", async () => {
    const m = await started(COLOR_TERMINAL);
    expect(shows(m.lastWrite(), SMALL_SCREENS.idle)).toBe(true);
    expect(shows(m.lastWrite(), SMALL_SCREENS.idleBlink)).toBe(false);

    await vi.advanceTimersByTimeAsync(BANNER_FRAMES.idle[0].ms);
    await settle();
    expect(shows(m.lastWrite(), SMALL_SCREENS.idleBlink)).toBe(true);
    expect(count(m.lastWrite(), BANNER)).toBe(1);

    await vi.advanceTimersByTimeAsync(BANNER_FRAMES.idle[1]!.ms);
    await settle();
    expect(shows(m.lastWrite(), SMALL_SCREENS.idle)).toBe(true);
  });

  it("첫 줄이 생기면 배너를 한 번, 첫 그림으로 찍고 더는 움직이지 않는다 — 깜빡이던 중이어도", async () => {
    const m = await started(COLOR_TERMINAL);
    await vi.advanceTimersByTimeAsync(BANNER_FRAMES.idle[0].ms);
    await settle();
    expect(shows(m.lastWrite(), SMALL_SCREENS.idleBlink)).toBe(true);

    m.emitter.emit("systemMessage", MESSAGE, undefined, undefined);
    await settle();
    const frame = m.lastWrite();
    expect(count(frame, BANNER)).toBe(1);
    expect(shows(frame, SMALL_SCREENS.idle)).toBe(true);
    expect(shows(frame, SMALL_SCREENS.idleBlink)).toBe(false);
    expect(frame.indexOf(MESSAGE)).toBeGreaterThan(frame.indexOf(BANNER));

    await vi.advanceTimersByTimeAsync(20_000);
    await settle();
    expect(count(m.lastWrite(), BANNER)).toBe(1);
    expect(shows(m.lastWrite(), SMALL_SCREENS.idleBlink)).toBe(false);
  });

  it("첫 채팅이면 웃는 얼굴로 시작해 HI 를 보여 주고, 찍힐 때는 웃는 얼굴이다", async () => {
    const m = await started(COLOR_TERMINAL, { firstChat: true });
    expect(shows(m.lastWrite(), SMALL_SCREENS.hello)).toBe(true);

    // 웃는 얼굴 → 눈 깜빡임 → 웃는 얼굴이 지나면 HI 다.
    for (const frame of BANNER_FRAMES.hello.slice(0, 3)) {
      await vi.advanceTimersByTimeAsync(frame.ms);
      await settle();
    }
    expect(shows(m.lastWrite(), SMALL_SCREENS.hi)).toBe(true);

    m.emitter.emit("systemMessage", MESSAGE, undefined, undefined);
    await settle();
    expect(shows(m.lastWrite(), SMALL_SCREENS.hello)).toBe(true);
    expect(shows(m.lastWrite(), SMALL_SCREENS.hi)).toBe(false);
  });

  it("연결 경고가 있으면 느낌표이고, 경고 줄은 움직이는 동안에도 찍힌 뒤에도 배너 아래 한 번이다", async () => {
    const m = await started(COLOR_TERMINAL, { firstChat: true, connectNotices: [WARNING] });
    const live = m.lastWrite();
    expect(shows(live, SMALL_SCREENS.alert)).toBe(true);
    expect(shows(live, SMALL_SCREENS.hello)).toBe(false);
    expect(count(live, WARNING.text)).toBe(1);
    expect(live.indexOf(WARNING.text)).toBeGreaterThan(live.indexOf(BANNER));

    m.emitter.emit("systemMessage", MESSAGE, undefined, undefined);
    await settle();
    const printed = m.lastWrite();
    expect(shows(printed, SMALL_SCREENS.alert)).toBe(true);
    expect(count(printed, WARNING.text)).toBe(1);
    expect(printed.indexOf(WARNING.text)).toBeGreaterThan(printed.indexOf(BANNER));
    expect(printed.indexOf(MESSAGE)).toBeGreaterThan(printed.indexOf(WARNING.text));
  });

  it("연결 줄이 그려졌다고 한 번 알린다 — 배너가 아직 살아 있는 영역에 있어도", async () => {
    const onConnectNoticesDrawn = vi.fn();
    const m = await started(COLOR_TERMINAL, { connectNotices: [WARNING], onConnectNoticesDrawn } as never);
    expect(onConnectNoticesDrawn).toHaveBeenCalledTimes(1);
    m.emitter.emit("systemMessage", MESSAGE, undefined, undefined);
    await settle();
    expect(onConnectNoticesDrawn).toHaveBeenCalledTimes(1);
  });

  it("T-2219 F9 배너가 아직 움직이는 동안 늦게 온 폴더는 배너 안에 한 번 나온다", async () => {
    const m = (current = mount(COLOR_TERMINAL));
    await settle();
    await vi.advanceTimersByTimeAsync(WAIT_MS);
    await settle();
    const folder = cliText("ko").workspaceDir("~/p");
    expect(count(m.lastWrite(), BANNER)).toBe(1);
    expect(m.lastWrite()).not.toContain(folder);
    m.emitter.emit("workspaceChanged", "~/p");
    await settle();
    const lines = m.lastWrite().split("\n");
    expect(count(m.lastWrite(), folder)).toBe(1);
    expect(lines.findIndex((line) => line.includes(folder))).toBeLessThan(lines.findIndex((line) => line.includes("/help · /clear")));
  });

  it("창이 낮으면 처음부터 찍는다 — 움직이지 않는다", async () => {
    const m = await started({ ...COLOR_TERMINAL, rows: 16 });
    expect(shows(m.lastWrite(), SMALL_SCREENS.idle)).toBe(true);
    await vi.advanceTimersByTimeAsync(BANNER_FRAMES.idle[0].ms);
    await settle();
    expect(shows(m.lastWrite(), SMALL_SCREENS.idleBlink)).toBe(false);
  });

  it("상자 배너(색 없는 터미널)는 예전처럼 처음부터 찍힌다", async () => {
    const m = await started({ columns: 80, getColorDepth: () => 1 }, { firstChat: true });
    const before = m.lastWrite();
    expect(before).toContain("╭");
    await vi.advanceTimersByTimeAsync(20_000);
    await settle();
    expect(m.lastWrite()).toBe(before);
  });
});

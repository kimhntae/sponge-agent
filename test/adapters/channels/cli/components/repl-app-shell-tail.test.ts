/**
 * 실행 중 `!명령` 출력의 라이브 꼬리 — 보이는 줄마다 터미널 폭에서 자른다(T-1923, run 20261207_shell-tail-width §5 S1~S10).
 * 줄바꿈 없는 긴 출력이 한 줄로 세어져 화면 수십 줄로 접히던 결함.
 *
 * 실제 Ink(debug — 쓰기 한 번이 화면 한 장)로 ReplApp 을 그린다. 셸 출력은 CLI 가 내는 것과 같은 `shellProgress`
 * 이벤트(누적 문자열, 끝나면 null)로 흘린다.
 */
import React from "react";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { render as inkRender } from "ink";
import stringWidth from "string-width";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReplApp } from "../../../../../src/adapters/channels/cli/components/ReplApp.js";
import type { ReplEvents } from "../../../../../src/adapters/channels/cli/components/repl-events.js";
import { cliText } from "../../../../../src/adapters/channels/cli/cli-text.js";
import { SlashCommandHandler } from "../../../../../src/adapters/channels/cli/slash-handler.js";

type FakeStdout = PassThrough & { columns: number; rows: number; isTTY: boolean };

function mount(columns: number) {
  const noop = (): void => {};
  const stdout = new PassThrough() as FakeStdout;
  stdout.columns = columns;
  stdout.rows = 60;
  stdout.isTTY = true;
  const frames: string[] = [];
  stdout.on("data", (chunk: Buffer) => {
    frames.push(stripVTControlCharacters(chunk.toString()));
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
    { stdout: stdout as never, stdin: stdin as never, exitOnCtrlC: false, patchConsole: false, debug: true },
  );
  return {
    app,
    emitter,
    frames,
    resize: (next: number) => {
      stdout.columns = next;
      stdout.emit("resize");
    },
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
// The head of the running line: on a narrow terminal the line itself wraps.
const RUNNING = cliText("ko").repl.shellRunning.slice(0, 2);

describe("ReplApp — 실행 중 셸 출력 꼬리 줄 폭 (T-1923)", () => {
  let current: ReturnType<typeof mount> | null = null;
  afterEach(() => {
    current?.app.unmount();
    current = null;
  });

  async function start(columns: number) {
    const m = (current = mount(columns));
    await sleep(20); // the listeners are attached in an effect
    return m;
  }

  /** The rows of the newest frame that shows the running command and `mark`. */
  async function liveRows(m: ReturnType<typeof mount>, mark: string, since = 0): Promise<string[]> {
    const find = () => m.frames.slice(since).filter((f) => f.includes(RUNNING) && f.includes(mark)).at(-1);
    await vi.waitFor(() => expect(find()).toBeDefined());
    return find()!.split("\n").map((r) => r.trimEnd());
  }

  async function show(columns: number, output: string, mark: string): Promise<string[]> {
    const m = await start(columns);
    m.emitter.emit("shellProgress", output);
    return (await liveRows(m, mark)).filter((r) => r.includes(mark));
  }

  const expectCut = (rows: string[], columns: number): void => {
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      expect(stringWidth(r)).toBeLessThanOrEqual(columns - 1);
      expect(r.endsWith("…")).toBe(true);
    }
  };

  it("S1 줄바꿈 없는 9000자 한 줄은 폭 안의 한 행이고 접히지 않는다", async () => {
    const rows = await show(40, "Z".repeat(9000), "Z");
    expect(rows).toHaveLength(1);
    expectCut(rows, 40);
  });

  it("S2 개행 없이 이어지는 청크는 행을 늘리지 않는다", async () => {
    const m = await start(40);
    let live = "";
    for (let i = 0; i < 4; i++) {
      live += "Z".repeat(100);
      m.emitter.emit("shellProgress", live);
      await sleep(20);
    }
    const rows = (await liveRows(m, "Z")).filter((r) => r.includes("Z"));
    expect(rows).toHaveLength(1);
    expectCut(rows, 40);
  });

  it("S3 한글 긴 줄은 표시 폭으로 잘리고 글자가 깨지지 않는다", async () => {
    const rows = await show(40, "가".repeat(200), "가");
    expect(rows).toHaveLength(1);
    expectCut(rows, 40);
    expect(rows[0]).not.toContain("�");
  });

  it("S4 긴 줄 12개는 끝 10개가 한 행씩 잘린다", async () => {
    const lines = Array.from({ length: 12 }, (_, i) => `N${String(i + 1).padStart(2, "0")}-${"Z".repeat(100)}`);
    const rows = await show(40, lines.join("\n"), "Z");
    expect(rows.map((r) => r.slice(0, 3))).toEqual(lines.slice(2).map((l) => l.slice(0, 3)));
    expectCut(rows, 40);
  });

  it("S5 좁은 터미널(10)에서도 한 행으로 잘린다", async () => {
    const rows = await show(10, "Z".repeat(300), "Z");
    expect(rows).toHaveLength(1);
    expect(stringWidth(rows[0]!)).toBeLessThanOrEqual(10);
    expect(rows[0]!.endsWith("…")).toBe(true);
  });

  it("S6 허용 폭과 같은 줄은 그대로, 1칸 넘는 줄만 잘린다", async () => {
    const exact = `A${"Z".repeat(38)}`;
    const over = `B${"Z".repeat(39)}`;
    const rows = await show(40, `${exact}\n${over}`, "Z");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toBe(exact);
    expectCut([rows[1]!], 40);
  });

  it("S7 짧은 15줄은 끝 10줄이 원문 그대로다", async () => {
    const lines = Array.from({ length: 15 }, (_, i) => `L${String(i + 1).padStart(2, "0")}`);
    const m = await start(40);
    m.emitter.emit("shellProgress", lines.join("\n"));
    const frame = await liveRows(m, "L15");
    expect(frame.filter((r) => /^L\d\d/.test(r))).toEqual(lines.slice(5));
  });

  async function afterResize(from: number, to: number): Promise<string[]> {
    const m = await start(from);
    m.emitter.emit("shellProgress", "Z".repeat(500));
    await liveRows(m, "Z");
    m.resize(to);
    await sleep(100);
    const since = m.frames.length;
    m.emitter.emit("shellProgress", `${"Z".repeat(500)}\nQ`);
    return (await liveRows(m, "Q", since)).filter((r) => r.includes("Z"));
  }

  it("S8 터미널이 좁아지면 새 폭에서 자른다", async () => {
    expectCut(await afterResize(100, 40), 40);
  });

  it("S9 터미널이 넓어지면 원문에서 새 폭으로 다시 자른다", async () => {
    const rows = await afterResize(40, 100);
    expectCut(rows, 100);
    expect(stringWidth(rows[0]!)).toBeGreaterThan(39);
  });

  it("S10 명령이 끝난 뒤의 system 메시지는 전문이다", async () => {
    const m = await start(40);
    m.emitter.emit("shellProgress", "Z".repeat(200));
    await liveRows(m, "Z");
    const since = m.frames.length;
    m.emitter.emit("shellProgress", null);
    m.emitter.emit("systemMessage", "Z".repeat(200), undefined, undefined);
    await vi.waitFor(() => {
      const done = m.frames.slice(since).filter((f) => !f.includes(RUNNING) && f.includes("Z")).at(-1);
      expect(done?.split("Z").length).toBe(201);
    }, { timeout: 4000 }); // settled lines print only once the banner does (up to 1.5 s without session.init)
  });
});

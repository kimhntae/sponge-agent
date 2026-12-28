/**
 * 슬래시 명령의 형식 안내와 오타 안내를 실제 Ink 화면에서 본다 — T-2104 run 20261219_slash-command-hints §5 A1~A10.
 * A1~A9 는 debug 출력(프레임마다 화면 전체)이라 마지막 프레임이 지금 화면이다. A10 만 TTY 흉내로 지우기를 센다.
 */
import React from "react";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { render as inkRender } from "ink";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReplApp } from "../../../../../src/adapters/channels/cli/components/ReplApp.js";
import type { ReplEvents } from "../../../../../src/adapters/channels/cli/components/repl-events.js";
import { cliText } from "../../../../../src/adapters/channels/cli/cli-text.js";
import { SlashCommandHandler } from "../../../../../src/adapters/channels/cli/slash-handler.js";
import { displayWidth } from "../../../../../src/adapters/channels/cli/usage-screen.js";
import { ownerCommandText } from "../../../../../src/core/commands/owner-command-text.js";
import { lastScreen } from "../../../../helpers/ink-screen.js";

const TEXT = cliText("ko");
const HINT = ownerCommandText("ko").project.pickHint;
const PROJECT_FORM = "[list|use <name>|new <name>|delete [<name>]]";
const NOTICE = "'/proejct' 명령은 없어요 — /project 인가요?";
const ENTER = "\r";
const TAB = "\t";
const ESC = "\u001B";
const UP = "\u001B[A";
const DOWN = "\u001B[B";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function mount(options: { columns?: number; rows?: number; debug?: boolean } = {}) {
  const noop = (): void => {};
  const stdout = new PassThrough() as PassThrough & { columns: number; rows: number; isTTY: boolean };
  stdout.columns = options.columns ?? 120;
  stdout.rows = options.rows ?? 60;
  stdout.isTTY = true;
  const last = lastScreen(stdout);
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
  const onSendMessage = vi.fn(() => true);
  const onProjectCommand = vi.fn();
  const app = inkRender(
    React.createElement(ReplApp, {
      emitter, onSendMessage, onProjectCommand,
      onShellCommand: vi.fn(), onRespondPermission: vi.fn(), onFetchModels: vi.fn(), onSetModel: vi.fn(), onAbort: vi.fn(), onExit: vi.fn(),
      slashHandler: new SlashCommandHandler(TEXT.slash), model: "claude-x", version: "0.1.0", locale: "ko",
    }),
    { stdout: stdout as never, stdin: stdin as never, exitOnCtrlC: false, patchConsole: false, interactive: true, debug: options.debug ?? true },
  );
  // eslint-disable-next-line no-control-regex
  const lines = () => last().replace(/\u001B\[[0-9;?]*[A-Za-z]/g, "").split("\n");
  const press = async (...keys: string[]) => {
    for (const key of keys) {
      stdin.write(key);
      await sleep(30);
    }
  };
  return {
    app, emitter, onSendMessage, onProjectCommand, lines, press,
    written: () => written,
    /** The input row's text. */
    input: () => lines().filter((line) => line.startsWith("❯ ")).at(-1)?.slice(2).trimEnd(),
    linesWith: (part: string) => lines().filter((line) => line.includes(part)),
  };
}

/** Types a line and sends it. */
async function submit(m: ReturnType<typeof mount>, text: string): Promise<void> {
  await m.press(text, ENTER);
}

let current: ReturnType<typeof mount> | null = null;
const start = async (options?: Parameters<typeof mount>[0]) => {
  current = mount(options);
  await sleep(50);
  return current;
};
afterEach(() => {
  current?.app.unmount();
  current = null;
});

/** Closes the open list with ESC and returns once its rows are gone. */
async function closeList(m: ReturnType<typeof mount>, row: string): Promise<void> {
  expect(m.linesWith(row)).toHaveLength(1);
  // A list subscribes to keys after its frame is written, so an ESC sent right away can be dropped (T-2318): send
  // it until the list is gone.
  await vi.waitFor(async () => {
    await m.press(ESC);
    expect(m.linesWith(row)).toHaveLength(0);
  });
}

describe("오타 안내 (T-2104)", () => {
  it("A1 안내하고 바로잡은 줄을 채우며, 다음 Enter 에서만 실행한다", async () => {
    const m = await start();
    m.emitter.emit("skillCatalog", []);
    await submit(m, "/proejct delete");
    await vi.waitFor(() => expect(m.input()).toBe("/project delete"));
    // Printed entries wait for the start banner (at most 1.5 s without a session.init answer).
    await vi.waitFor(() => expect(m.linesWith(NOTICE)).toHaveLength(1), { timeout: 4000 });
    expect(m.onSendMessage).not.toHaveBeenCalled();
    expect(m.onProjectCommand).not.toHaveBeenCalled();
    await m.press(ENTER);
    expect(m.onProjectCommand.mock.calls).toEqual([["delete"]]);
    expect(m.onSendMessage).not.toHaveBeenCalled();
  });

  it.each([
    ["A2 같은 이름의 활성 스킬이 있으면", [{ name: "proejct" }]],
    ["A3 스킬 목록을 받기 전이면", undefined],
  ])("%s 친 그대로 보낸다", async (_name, catalog) => {
    const m = await start();
    if (catalog) m.emitter.emit("skillCatalog", catalog);
    await submit(m, "/proejct delete");
    await vi.waitFor(() => expect(m.onSendMessage).toHaveBeenCalledTimes(1));
    expect(m.onSendMessage.mock.calls[0]).toContain("/proejct delete");
    expect(m.written()).not.toContain("명령은 없어요");
  });
});

describe("형식 안내 (T-2104)", () => {
  it("A4 선택된 줄에만 형식이 있고 ↓ 를 따라 옮겨 간다", async () => {
    const m = await start();
    await m.press("/");
    expect(m.linesWith(`  ❯ /help  ${TEXT.slash.commands.help}`)).toHaveLength(1);
    expect(m.linesWith("[list|")).toHaveLength(0);
    await m.press(DOWN, DOWN, DOWN, DOWN, DOWN);
    expect(m.linesWith(`❯ /project ${PROJECT_FORM}  ${TEXT.slash.commands.project}`)).toHaveLength(1);
    await m.press(DOWN);
    expect(m.linesWith(PROJECT_FORM)).toHaveLength(0);
    expect(m.linesWith("❯ /skills [list|show <n>")).toHaveLength(1);
  });

  it("A5 빈칸 뒤에도 한 줄로 남고 Enter 는 친 그대로 실행한다", async () => {
    const m = await start();
    await m.press("/project ");
    expect(m.linesWith(`/project ${PROJECT_FORM}  ${TEXT.slash.commands.project}`)).toHaveLength(1);
    await m.press("de");
    expect(m.linesWith(PROJECT_FORM)).toHaveLength(1);
    await m.press(ENTER);
    expect(m.onProjectCommand.mock.calls).toEqual([["de"]]);
    expect(m.linesWith(PROJECT_FORM)).toHaveLength(0);
  });

  it("A6 안내는 후보가 아니다 — Tab·↑·↓ 가 형식 없는 명령과 같게 움직인다", async () => {
    const trace = async (buffer: string) => {
      const m = await start();
      await submit(m, "앞 메시지");
      await m.press(buffer);
      const seen: (string | undefined)[] = [];
      for (const key of [TAB, UP, DOWN]) {
        await m.press(key);
        seen.push(m.input());
      }
      m.app.unmount();
      return seen.map((line) => (line === buffer.trimEnd() ? "<buffer>" : line));
    };
    const plain = await trace("/clear ");
    expect(plain).toEqual(["<buffer>", "앞 메시지", "<buffer>"]);
    expect(await trace("/project ")).toEqual(plain);
  });

  it.each([80, 40, 30])("A7 폭 %i 에서 긴 형식이 한 줄로 잘린다", async (columns) => {
    const m = await start({ columns });
    for (const typed of ["/skills", " "]) {
      await m.press(typed);
      const drawn = m.linesWith("/skills [list|");
      expect(drawn).toHaveLength(1);
      expect(drawn[0]).toContain("…");
      expect(displayWidth(drawn[0]!)).toBeLessThanOrEqual(columns);
      expect(m.lines().at(m.lines().indexOf(drawn[0]!) + 1) ?? "").not.toMatch(/approve|delete|restore|trash/);
    }
  });

  it("A8 생성·삭제 안내는 전환 목록에만 보인다", async () => {
    const m = await start();
    const entries = [{ name: "alpha", tier: "active" as const }];
    m.emitter.emit("skillsReceived", entries);
    await vi.waitFor(() => expect(m.linesWith("> alpha")).toHaveLength(1));
    expect(m.linesWith(HINT)).toHaveLength(0);
    await closeList(m, "> alpha");
    m.emitter.emit("projectPrompt", { kind: "pick", mode: "use", title: "전환", hint: HINT, entries });
    await vi.waitFor(() => expect(m.linesWith(HINT)).toHaveLength(1));
    await closeList(m, "> alpha");
    m.emitter.emit("projectPrompt", { kind: "pick", mode: "delete", title: "삭제 목록", entries });
    await vi.waitFor(() => expect(m.linesWith("삭제 목록")).toHaveLength(1));
    expect(m.linesWith(HINT)).toHaveLength(0);
  });

  it("A9 셸 모드에서는 나오지 않는다", async () => {
    const m = await start();
    await m.press("!", "/project ");
    expect(m.linesWith("! /project")).toHaveLength(1);
    expect(m.linesWith(PROJECT_FORM)).toHaveLength(0);
  });

  it("A10 낮은 창에서 실행 중에 떠도 화면 전체 지우기가 없다", async () => {
    const m = await start({ columns: 80, rows: 20, debug: false });
    m.emitter.emit("runStart", "run-1");
    m.emitter.emit("toolStart", "run-1", "t1", "bash", { command: "curl -s https://news.example" });
    m.emitter.emit("toolStart", "run-1", "t2", "web_fetch", { url: "https://news.example/a" });
    m.emitter.emit("chunk", "기사 목록을 정리하는 중입니다.", "기사 목록을 정리하는 중입니다.");
    await sleep(100);
    await m.press("/skills ");
    await sleep(1200);
    expect(m.written()).toContain("/skills [list|");
    expect(m.written()).not.toContain("\u001b[2J");
    // Ink 8's full clear (`homeAndEraseDown`, T-1954).
    expect(m.written()).not.toContain("\u001b[1;1H\u001b[J");
  });
});

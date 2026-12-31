/**
 * T-2273 — 보내지 못한 글은 입력 줄에 남는다. 실제 Ink 로 그리고 stdin 으로 키를 넣는다.
 *
 * `online` 이 false 면 전송은 실제 클라이언트처럼 끝난다: `onNotSent` 다음 안내 한 줄, 그리고 false.
 */
import { shownLine, type Outgoing } from "../../../../../src/adapters/channels/cli/outgoing.js";
import React from "react";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { render as inkRender } from "ink";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReplApp } from "../../../../../src/adapters/channels/cli/components/ReplApp.js";
import type { ReplEvents } from "../../../../../src/adapters/channels/cli/components/repl-events.js";
import { cliText } from "../../../../../src/adapters/channels/cli/cli-text.js";
import { SlashCommandHandler } from "../../../../../src/adapters/channels/cli/slash-handler.js";
import { TerminalScreen } from "../../../../helpers/terminal-screen.js";

const COLUMNS = 80;
const ROWS = 40;
const UP = "\u001b[A";
const KILL_TO_START = "\u0015";
const DOWN = "\u001b[B";
/** Shift+Enter — 터미널의 확장 키 표기. */
const SHIFT_ENTER = "\u001b[13;2u";
const NOTICE = cliText("ko").connection.messageNotSent;
/** 붙여넣기 표식. 한 묶음 안에서도 앞 글자와 별개의 입력으로 갈라져, 사이에 렌더 없이 이어 처리된다. */
const paste = (text: string): string => `\u001b[200~${text}\u001b[201~`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function mount() {
  const noop = (): void => {};
  const stdout = new PassThrough();
  Object.assign(stdout, { columns: COLUMNS, rows: ROWS, isTTY: true });
  const screen = new TerminalScreen(ROWS, COLUMNS);
  stdout.on("data", (chunk: Buffer) => { screen.write(chunk.toString()); });
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: noop, ref: noop, unref: noop });
  const emitter = new EventEmitter<ReplEvents>();
  const link = { online: false };
  const sent: string[] = [];
  const tried: string[] = [];
  const onShellCommand = vi.fn();
  const app = inkRender(
    React.createElement(ReplApp, {
      emitter,
      onSendMessage: (message: Outgoing, _model?: string, onNotSent?: () => void) => {
        const text = shownLine(message);
        tried.push(text);
        if (link.online) {
          sent.push(text);
          return true;
        }
        onNotSent?.();
        emitter.emit("systemMessage", NOTICE, "warning", undefined);
        return false;
      },
      onShellCommand,
      onRespondPermission: noop,
      onFetchModels: noop,
      onSetModel: noop,
      onAbort: noop,
      onExit: noop,
      slashHandler: new SlashCommandHandler(cliText("ko").slash),
      model: "claude-x",
      version: "0.1.0",
      locale: "ko",
    }),
    { stdout: stdout as never, stdin: stdin as never, exitOnCtrlC: false, patchConsole: false, interactive: true },
  );
  emitter.emit("workspaceChanged", "/work");
  /** 두 줄긋기 사이 — 입력칸이 그린 행(끝 공백 제거). */
  const draft = (): string[] => {
    const rows = screen.screen();
    const rules = rows.flatMap((row, i) => (/^─{20,}$/.test(row) ? [i] : []));
    return rows.slice(rules.at(-2)! + 1, rules.at(-1)).map((row) => row.trimEnd());
  };
  /** 입력칸 밖에 그려진 `❯ <글>` 줄 수 — 대화의 사용자 줄. */
  const userLines = (text: string): number => {
    const own = draft().filter((row) => row === `❯ ${text}`).length;
    return screen.all().filter((row) => row.trimEnd() === `❯ ${text}`).length - own;
  };
  const type = async (...chunks: string[]): Promise<void> => {
    for (const chunk of chunks) {
      stdin.write(chunk);
      await sleep(60);
    }
  };
  return {
    app, link, sent, tried, onShellCommand, draft, userLines, type,
    notices: (): number => screen.all().filter((row) => row.includes(NOTICE)).length,
  };
}

describe("ReplApp — 보내지 못한 글은 입력 줄에 남는다 (T-2273)", () => {
  let current: ReturnType<typeof mount> | null = null;
  const start = async () => {
    current = mount();
    await sleep(120);
    return current;
  };
  afterEach(() => {
    current?.app.unmount();
    current = null;
  });

  it("C6·C7 글이 남고 대화 줄은 없다. 이어 고쳐 Enter 하면 그 글이 한 번 나가고 입력 줄이 빈다", async () => {
    const m = await start();
    await m.type("hello", "\r");
    expect(m.draft()).toEqual(["❯ hello"]);
    expect(m.userLines("hello")).toBe(0);
    expect(m.notices()).toBe(1);

    m.link.online = true;
    await m.type("!");
    expect(m.draft()).toEqual(["❯ hello!"]);
    await m.type("\r");
    expect(m.sent).toEqual(["hello!"]);
    expect(m.userLines("hello!")).toBe(1);
    expect(m.draft()).toEqual(["❯"]);
  });

  it("C8 Enter 바로 뒤에 이어 친 글자를 덮지 않는다", async () => {
    const m = await start();
    await m.type(`hello\r${paste("xy")}`);
    expect(m.draft()).toEqual(["❯ helloxy"]);
  });

  it("C9 연달아 낸 두 글이 모두 남는다", async () => {
    const m = await start();
    await m.type(`a\r${paste("b\r")}`);
    expect(m.draft()).toEqual(["❯ ab"]);
    expect(m.sent).toEqual([]);
  });

  it("C10 여러 줄 글이 다시 Enter 해도 같은 글로 나간다", async () => {
    const m = await start();
    await m.type(paste("one\ntwo\n\nthree"));
    await sleep(200);
    await m.type("\r");
    m.link.online = true;
    await m.type("\r");
    expect(m.tried).toEqual(["one\ntwo\n\nthree", "one\ntwo\n\nthree"]);
  });

  it("C11·C12 보낸 글, 끊긴 동안의 슬래시 명령과 !명령 뒤에는 입력 줄이 빈다", async () => {
    const m = await start();
    await m.type("/help", "\r");
    expect(m.draft()).toEqual(["❯"]);
    await m.type("!ls", "\r");
    expect(m.onShellCommand).toHaveBeenCalledExactlyOnceWith("ls");
    expect(m.draft()).toEqual(["❯"]);
    m.link.online = true;
    await m.type("ok", "\r");
    expect(m.draft()).toEqual(["❯"]);
    expect(m.tried).toEqual(["ok"]);
  });

  it("C13·C14 ↑ 기록에는 보낸 글만 있다", async () => {
    const m = await start();
    m.link.online = true;
    await m.type("ok", "\r");
    m.link.online = false;
    await m.type("lost", "\r", KILL_TO_START, UP);
    expect(m.draft()).toEqual(["❯ ok"]);
    m.link.online = true;
    await m.type(KILL_TO_START, "lost", "\r", UP);
    expect(m.draft()).toEqual(["❯ lost"]);
  });
});

describe("ReplApp — ↓ 는 입력 기록을 보고 있을 때만 글을 바꾼다 (T-2404)", () => {
  let current: ReturnType<typeof mount> | null = null;
  const start = async () => {
    current = mount();
    await sleep(120);
    current.link.online = true;
    return current;
  };
  afterEach(() => {
    current?.app.unmount();
    current = null;
  });

  it("↑ 없이 ↓ 를 눌러도 쓰던 글이 그대로다", async () => {
    const m = await start();
    await m.type("hello", DOWN);
    expect(m.draft()).toEqual(["❯ hello"]);
    await m.type(KILL_TO_START, "ok", "\r", "next", DOWN);
    expect(m.draft()).toEqual(["❯ next"]);
  });

  it("↓ 로 쓰던 글에 돌아온 뒤 고치고 다시 ↓ 를 눌러도 고친 글이 남는다", async () => {
    const m = await start();
    await m.type("ok", "\r", "draft", UP);
    expect(m.draft()).toEqual(["❯ ok"]);
    await m.type(DOWN);
    expect(m.draft()).toEqual(["❯ draft"]);
    await m.type("x", DOWN);
    expect(m.draft()).toEqual(["❯ draftx"]);
  });

  it("기록이 비어 ↑ 가 아무것도 보이지 않았으면 ↓ 도 아무것도 바꾸지 않는다", async () => {
    const m = await start();
    await m.type("one", UP, SHIFT_ENTER, DOWN, "!");
    expect(m.draft()).toEqual(["❯ one", "  !"]);
  });

  it("불러온 글에 줄을 더한 뒤 ↓ 를 눌러도 그 글이 남는다", async () => {
    const m = await start();
    await m.type("ok", "\r", "draft", UP, SHIFT_ENTER, DOWN);
    expect(m.draft()).toEqual(["❯ ok", ""]);
  });

  it("기록이 여러 건이면 ↑↓ 로 오가다 마지막에 쓰던 글로 돌아온다", async () => {
    const m = await start();
    await m.type("a", "\r", "b", "\r", "draft");
    const seen: string[][] = [];
    for (const key of [UP, UP, DOWN, DOWN, DOWN]) {
      await m.type(key);
      seen.push(m.draft());
    }
    expect(seen).toEqual([["❯ b"], ["❯ a"], ["❯ b"], ["❯ draft"], ["❯ draft"]]);
  });
});

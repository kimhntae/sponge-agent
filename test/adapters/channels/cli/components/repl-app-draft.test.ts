/**
 * T-2183 §5 RD — 터미널보다 긴 입력 초안이 키마다 스크롤백에 쌓이지 않고, 가린 줄이 있다는 것이 보인다.
 *
 * `repl-app-overflow.test.ts` 처럼 실제 Ink 로 그리고 화면 모형으로 스크롤백 + 화면을 센다. 타이머는 진짜 시간이다.
 */
import React from "react";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { render as inkRender } from "ink";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReplApp } from "../../../../../src/adapters/channels/cli/components/ReplApp.js";
import type { ReplEvents } from "../../../../../src/adapters/channels/cli/components/repl-events.js";
import { cliText } from "../../../../../src/adapters/channels/cli/cli-text.js";
import { draftRows } from "../../../../../src/adapters/channels/cli/input/draft-rows.js";
import { SlashCommandHandler } from "../../../../../src/adapters/channels/cli/slash-handler.js";
import type { PermissionChallengeParams } from "../../../../../src/contracts/gateway/payloads.js";
import { TerminalScreen } from "../../../../helpers/terminal-screen.js";

const REDRAW = "\u001b[2J\u001b[3J\u001b[H";
const INK_CLEAR = "\u001b[1;1H\u001b[J";
const COLUMNS = 80;
const LEFT = "\u001b[D";
const RIGHT = "\u001b[C";
const BACKSPACE = "\u007f";
const NOTICE = /^ {2}… 위 (\d+)줄 · 아래 (\d+)줄$/;
const STATUS = "claude-x · tokens";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const markers = (prefix: string, count: number): string[] =>
  Array.from({ length: count }, (_, i) => `${prefix}${String(i).padStart(2, "0")}`);

function mount(rows: number, options: { colors?: boolean } = {}) {
  const noop = (): void => {};
  const stdout = new PassThrough() as PassThrough & { columns: number; rows: number; isTTY: boolean };
  Object.assign(stdout, { columns: COLUMNS, rows, isTTY: true, ...(options.colors ? { getColorDepth: () => 24 } : {}) });
  const screen = new TerminalScreen(rows, COLUMNS);
  let written = "";
  stdout.on("data", (chunk: Buffer) => {
    written += chunk.toString();
    screen.write(chunk.toString());
  });
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: noop, ref: noop, unref: noop });
  const emitter = new EventEmitter<ReplEvents>();
  const onSendMessage = vi.fn((_text: string, ..._rest: unknown[]) => true);
  const app = inkRender(
    React.createElement(ReplApp, {
      emitter,
      onSendMessage: onSendMessage as never,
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
  let answer = "";
  const press = async (...keys: string[]) => {
    for (const key of keys) {
      stdin.write(key);
      await sleep(40);
    }
  };
  return {
    app,
    emitter,
    screen,
    onSendMessage,
    press,
    written: () => written,
    redraws: () => written.split(REDRAW).length - 1,
    inkClears: () => written.split(INK_CLEAR).length - 1,
    paste: async (text: string) => {
      stdin.write(`\u001b[200~${text}\u001b[201~`);
      await sleep(250);
    },
    resizeRows: async (next: number) => {
      screen.resizeRows(next);
      stdout.rows = next;
      stdout.emit("resize");
      await sleep(200);
    },
    stream: async (paragraphs: readonly string[]) => {
      for (const paragraph of paragraphs) {
        const delta = `${paragraph}\n\n`;
        answer += delta;
        emitter.emit("chunk", delta, answer);
        await sleep(8);
      }
      await sleep(120);
    },
  };
}

type Mounted = ReturnType<typeof mount>;
const linesWith = (m: Mounted, part: string): number => m.screen.all().filter((row) => row.includes(part)).length;
const onScreen = (m: Mounted, part: string): boolean => m.screen.screen().some((row) => row.includes(part));
const notice = (m: Mounted): { above: number; below: number } | undefined => {
  const found = m.screen.screen().flatMap((row) => NOTICE.exec(row) ?? []);
  return found.length === 0 ? undefined : { above: Number(found[1]), below: Number(found[2]) };
};
/** 두 줄긋기 사이 — 입력칸이 그린 행. */
const draftOnScreen = (m: Mounted): string[] => {
  const rows = m.screen.screen();
  const rules = rows.flatMap((row, i) => (/^─{20,}$/.test(row) ? [i] : []));
  return rows.slice(rules.at(-2)! + 1, rules.at(-1));
};
const markersOn = (m: Mounted, prefix: string): string[] =>
  m.screen.all().flatMap((row) => new RegExp(`^(?:⏺|🧽)?\\s*(${prefix}\\d\\d)$`, "u").exec(row)?.[1] ?? []);

describe("ReplApp — 터미널보다 긴 입력 초안 (T-2183)", () => {
  let current: Mounted | null = null;
  const start = async (rows: number, options?: { colors?: boolean }) => {
    current = mount(rows, options);
    await sleep(120);
    return current;
  };
  afterEach(() => {
    current?.app.unmount();
    current = null;
    vi.restoreAllMocks();
  });

  it.each([[23, 40], [49, 60]])("RD1·RD2 높이 %i 에서 %i줄 초안은 키를 눌러도 쌓이지 않는다", async (rows, count) => {
    const m = await start(rows);
    const all = markers("D", count);
    await m.paste(all.join("\n"));
    const before = m.screen.all().length;
    for (const key of ["x", "y", "z", BACKSPACE, BACKSPACE, BACKSPACE]) {
      await m.press(key);
      expect(m.screen.all().length).toBe(before);
      expect(linesWith(m, "D00")).toBe(1);
      expect(linesWith(m, all.at(-1)!)).toBe(1);
    }
    expect(m.redraws()).toBe(0);
    expect(m.inkClears()).toBe(0);
    for (const part of ["❯ D00", "… 위", all.at(-1)!, STATUS]) expect(onScreen(m, part), part).toBe(true);
  });

  it("RD3 커서를 따라가며, 가린 줄 수가 늘 맞는다", async () => {
    const m = await start(23);
    const all = markers("D", 40);
    const text = all.join("\n");
    await m.paste(text);
    const before = m.screen.all().length;
    const check = (pos: number): void => {
      const line = text.slice(0, pos).split("\n").length - 1;
      const cut = notice(m)!;
      expect(1 + cut.above + (draftOnScreen(m).length - 2) + cut.below).toBe(40);
      expect(onScreen(m, all[line]!), all[line]).toBe(true);
      expect(m.screen.all().length).toBe(before);
    };
    for (let pos = text.length - 1; pos >= 0; pos--) {
      await m.press(LEFT);
      check(pos);
    }
    expect(notice(m)?.above).toBe(0);
    for (let pos = 1; pos <= text.length; pos++) {
      await m.press(RIGHT);
      check(pos);
    }
    expect(notice(m)?.below).toBe(0);
    expect(m.redraws()).toBe(0);
  }, 40_000);

  it("RD4 보낸 글은 붙인 글 그대로다", async () => {
    const m = await start(23);
    const all = markers("D", 40);
    await m.paste(all.join("\n"));
    await m.press("\r");
    await sleep(300);
    expect(m.onSendMessage).toHaveBeenCalledTimes(1);
    expect(m.onSendMessage.mock.calls[0]![0]).toBe(all.join("\n"));
    expect(notice(m)).toBeUndefined();
    expect(draftOnScreen(m)).toEqual(["❯"]);
    expect(m.redraws()).toBe(0);
    for (const marker of all) expect(linesWith(m, marker), marker).toBeLessThanOrEqual(1);
  });

  it("RD5 가운데를 고쳐 보내도 가린 줄까지 다 간다", async () => {
    const m = await start(23);
    const text = markers("D", 40).join("\n");
    await m.paste(text);
    const at = text.indexOf("D20") + 3;
    for (let i = text.length; i > at; i--) await m.press(LEFT);
    await m.press("Z", BACKSPACE, BACKSPACE, "Q", "\r");
    expect(m.onSendMessage.mock.calls[0]![0]).toBe(`${text.slice(0, at - 1)}Q${text.slice(at)}`);
  }, 20_000);

  // 고치기 전 origin/main(a0a2e8cef 이후)의 화면에서 뽑은 줄이다.
  const RULE = "─".repeat(COLUMNS);
  const HEAD = [
    "╭───────────────────────────────────────╮",
    "│ 🧽 sponge  v0.1.0                     │",
    "│ 내 컴퓨터에서 일하는 개인 AI 에이전트 │",
    "│ 모델: claude-x                        │",
    "│ 작업 폴더: /work                      │",
    "╰───────────────────────────────────────╯",
    "/help · /clear · /exit · ctrl+c",
    "",
    RULE,
  ];
  it.each([
    ["빈 입력", "", ["❯", RULE]],
    ["한 단어", "abc", ["❯ abc", RULE]],
    ["세 줄", "\u001b[200~one\ntwo\nthree\u001b[201~", ["❯ one", "  two", "  three", RULE]],
    ["자동완성", "/he", ["❯ /he", RULE, "  ❯ /help  이 도움말 출력"]],
    ["셸", "!ls", ["! ls", RULE]],
  ])("RD6 들어가는 입력의 화면은 그대로다 — %s", async (_name, keys, rows) => {
    const m = await start(23);
    if (keys !== "") await m.press(keys);
    await sleep(150);
    expect(m.screen.screen()).toEqual([...HEAD, ...rows, "  claude-x · tokens: N/A", ""]);
  });

  it("RD7 접힌 줄에서도 커서 칸은 하나이고, 명령 색은 명령에만 있다", async () => {
    const ink = createRequire(import.meta.resolve("ink"));
    const { default: chalk } = await import(pathToFileURL(ink.resolve("chalk")).href) as { default: { level: number } };
    const level = chalk.level;
    chalk.level = 3;
    try {
      const m = await start(23);
      const line = `/help ${"0123456789 ".repeat(8)}`;
      await m.paste(line);
      const fold = draftRows(line, COLUMNS - 2)[1]!.start;
      // Each key redraws at least the rows it changed, so the newest cursor cell is the last one written.
      // eslint-disable-next-line no-control-regex
      const inverse = () => [...m.written().matchAll(/\u001b\[7m(.*?)\u001b\[27m/gu)].at(-1)?.[1]?.replace(/\u001b\[[0-9;]*m/gu, "");
      expect(inverse()).toBe(" ");
      for (let pos = line.length - 1; pos >= fold - 2; pos--) {
        await m.press(LEFT);
        expect(inverse(), `${pos}`).toBe(line[pos]);
      }
      // After `clear` the next key draws the whole frame anew: exactly one cursor cell, and the colour only on the name.
      const from = m.written().length;
      m.app.clear();
      await m.press("\u001b[D");
      const frame = m.written().slice(from);
      expect(frame.split("\u001b[7m")).toHaveLength(2);
      // eslint-disable-next-line no-control-regex
      const colored = [...frame.matchAll(/\u001b\[3[0-8][0-9;]*m([^\u001b]*)/gu)].map((match) => match[1]!);
      expect(colored).toContain("/help");
      expect(colored.filter((part) => /\d{5}/.test(part))).toEqual([]);
    } finally {
      chalk.level = level;
    }
  });

  it("RD8 줄바꿈 없는 긴 한 줄도 화면 행으로 센다", async () => {
    const m = await start(23);
    const line = "한글과 emoji 👨‍👩‍👧 섞인 줄 ".repeat(70);
    await m.paste(line);
    const before = m.screen.all().length;
    let typed = line;
    for (const key of ["x", "y", "z"]) {
      await m.press(key);
      typed += key;
      const cut = notice(m)!;
      expect(1 + cut.above + (draftOnScreen(m).length - 2) + cut.below).toBe(draftRows(typed, COLUMNS - 2).length);
      expect(m.screen.all().length).toBe(before);
    }
    expect(m.redraws()).toBe(0);
    await m.press("\r");
    expect(m.onSendMessage.mock.calls[0]![0]).toBe(typed);
  });

  it("RD9 긴 답이 흐르는 옆에서 화면의 절반을 지키고, 답은 한 벌이다", async () => {
    const m = await start(23);
    const all = markers("M", 60);
    m.emitter.emit("runStart", "run-1");
    await m.stream(all.slice(0, 30));
    await m.paste(markers("D", 40).join("\n"));
    await m.press("x", "y", "z");
    expect(draftOnScreen(m)).toHaveLength(11);
    await m.stream(all.slice(30));
    expect(draftOnScreen(m)).toHaveLength(11);
    expect(markersOn(m, "M")).toEqual(all);
    expect(m.redraws()).toBe(0);
    m.emitter.emit("runEnd", "run-1", "completed", undefined, undefined);
    await sleep(250);
    expect(markersOn(m, "M")).toEqual(all);
    for (const part of ["❯ D00", "… 위", "D39xyz"]) expect(onScreen(m, part), part).toBe(true);
  });

  it("RD10 살아 있는 배너를 밀어내지 않는다", async () => {
    const m = await start(49, { colors: true });
    await m.paste(markers("D", 60).join("\n"));
    await m.press("x", "y", "z");
    expect(m.screen.scrollback()).toEqual([]);
    expect(linesWith(m, "🧽 sponge")).toBe(1);
    expect(notice(m)).toBeDefined();
    await m.press("\r");
    await sleep(300);
    expect(linesWith(m, "🧽 sponge")).toBe(1);
    expect(m.redraws()).toBe(0);
  });

  it("RD11 `!명령` 출력 옆에서도 쌓이지 않는다", async () => {
    const m = await start(23);
    m.emitter.emit("shellProgress", `${markers("S", 5).join("\n")}\n`);
    await sleep(150);
    expect(onScreen(m, "S04")).toBe(true);
    await m.paste(markers("D", 40).join("\n"));
    const before = m.screen.all().length;
    for (const key of ["x", "y", "z"]) {
      await m.press(key);
      expect(m.screen.all().length).toBe(before);
    }
    expect(markersOn(m, "S")).toEqual(markers("S", 5));
    expect(m.redraws()).toBe(0);
    expect(m.inkClears()).toBe(0);
  });

  it("RD12 높이가 바뀌어도 커서 줄이 보인다", async () => {
    const m = await start(49);
    const text = markers("D", 40).join("\n");
    await m.paste(text);
    for (let i = text.length; i > text.indexOf("D20") + 1; i--) await m.press(LEFT);
    for (const rows of [49, 23, 12, 80]) {
      await m.resizeRows(rows);
      // 입력칸 안에서 본다: 창이 줄면 터미널이 옛 그림의 윗줄을 스크롤백으로 밀고, 늘면 그것을 다시 끌어내린다.
      expect(draftOnScreen(m).some((row) => row.includes("D20")), `높이 ${rows}`).toBe(true);
      const before = m.screen.all().length;
      await m.press("x", BACKSPACE, "y", BACKSPACE);
      expect(m.screen.all().length, `높이 ${rows}`).toBe(before);
    }
    expect(draftOnScreen(m).map((row) => row.slice(2))).toEqual(markers("D", 40));
  }, 20_000);

  it("RD13 아주 낮은 터미널에서 자동완성이 떠도 치는 줄과 상태 줄이 보인다", async () => {
    const m = await start(10);
    await m.press("/");
    await sleep(150);
    expect(onScreen(m, "❯ /")).toBe(true);
    expect(onScreen(m, STATUS)).toBe(true);
  });

  it("RD14 긴 셸 초안도 `!` 와 안내가 보인다", async () => {
    const m = await start(23);
    await m.paste(`!${markers("D", 40).join("\n")}`);
    expect(draftOnScreen(m)[0]).toBe("! D00");
    expect(notice(m)).toBeDefined();
  });
});

/** 붙여넣기 표시를 보내지 않는 터미널처럼 마커 없는 한 묶음으로 붙인다. */
describe("ReplApp — 여러 줄 붙여넣기의 줄바꿈 (T-2185)", () => {
  let current: Mounted | null = null;
  const start = async () => {
    current = mount(24);
    await sleep(120);
    return current;
  };
  const pasteRaw = async (m: Mounted, text: string) => {
    await m.press(text);
    await sleep(210);
  };
  const draft = (m: Mounted): string[] => draftOnScreen(m).map((row) => row.replace(/^❯/, "").trim());
  const sent = (m: Mounted): unknown[] => m.onSendMessage.mock.calls.map(([text]) => text);
  afterEach(() => {
    current?.app.unmount();
    current = null;
  });

  it.each([
    ["P1 `\\r`", "aa\rbb\rcc"],
    ["P2 `\\r\\n`", "aa\r\nbb\r\ncc"],
    ["P3 `\\n`", "aa\nbb\ncc"],
  ])("%s 붙여넣기가 세 줄로 보이고 `\\n` 으로 보내진다", async (_name, pasted) => {
    const m = await start();
    await pasteRaw(m, pasted);
    expect(draft(m)).toEqual(["aa", "bb", "cc"]);
    expect(sent(m)).toEqual([]);
    await m.press("\r");
    expect(sent(m)).toEqual(["aa\nbb\ncc"]);
  });

  it("P4 붙인 뒤 이어 친 글자는 붙인 글 바로 뒤에 들어간다", async () => {
    const m = await start();
    await pasteRaw(m, "aa\r\nbb");
    await m.press("z", "\r");
    expect(sent(m)).toEqual(["aa\nbbz"]);
  });

  it.each(["aa\rbb\r", "aa\r\nbb\r\n"])("P5 끝에 줄바꿈이 있는 여러 줄은 붙인 것만으로 보내지지 않는다 — %j", async (pasted) => {
    const m = await start();
    await pasteRaw(m, pasted);
    expect(sent(m)).toEqual([]);
    expect(draft(m)).toEqual(["aa", "bb", ""]);
    await m.press(BACKSPACE);
    expect(draft(m)).toEqual(["aa", "bb"]);
    await m.press("\r");
    expect(sent(m)).toEqual(["aa\nbb"]);
  });

  it("E1 직접 누른 Enter 는 보내기다", async () => {
    const m = await start();
    await m.press("h", "i", "\r");
    expect(sent(m)).toEqual(["hi"]);
  });

  it.each(["hello\r", "hello\n"])("E2·E3 글자와 Enter 가 한 묶음이어도 한 번에 보낸다 — %j", async (chunk) => {
    const m = await start();
    await pasteRaw(m, chunk);
    expect(sent(m)).toEqual(["hello"]);
    expect(draftOnScreen(m)).toEqual(["❯"]);
  });
});

/** 터미널 입력은 약 1KB 조각으로 온다. 조각마다 Enter 를 판정하면 긴 붙여넣기가 도중에 보내진다. */
describe("ReplApp — 조각난 붙여넣기 (T-2186)", () => {
  const PASTE_START = "\u001b[200~";
  const PASTE_END = "\u001b[201~";
  const UP = "\u001b[A";
  const CHALLENGE: PermissionChallengeParams = {
    kind: "path",
    command: "touch /out/p01.txt",
    toolName: "bash",
    mode: "write",
    scopes: ["once"],
    paths: [{ path: "/out/p01.txt", mode: "write" }],
  };
  const pasted = (text: string): string => `${PASTE_START}${text}${PASTE_END}`;
  let current: Mounted | null = null;
  const start = async () => {
    current = mount(24);
    await sleep(120);
    return current;
  };
  // eslint-disable-next-line no-control-regex
  const pasteModes = (m: Mounted): string[] => [...m.written().matchAll(/\u001b\[\?2004([hl])/gu)].map((match) => match[1]!);
  /** 실제 터미널처럼 앱이 모드를 켰을 때만 표시를 붙인다 — 늘 붙이면 고치기 전 코드도 통과한다. */
  const terminalPaste = async (m: Mounted, ...chunks: string[]) => {
    const marked = pasteModes(m).at(-1) === "h";
    await m.press(...chunks.map((chunk, i) =>
      `${marked && i === 0 ? PASTE_START : ""}${chunk}${marked && i === chunks.length - 1 ? PASTE_END : ""}`));
  };
  const draft = (m: Mounted): string[] => draftOnScreen(m).map((row) => row.replace(/^❯/, "").trim());
  const sent = (m: Mounted): unknown[] => m.onSendMessage.mock.calls.map(([text]) => text);
  afterEach(() => {
    current?.app.unmount();
    current = null;
  });

  it("S1 첫 조각의 줄바꿈이 맨 끝 하나뿐이어도 도중에 보내지지 않는다", async () => {
    const m = await start();
    await terminalPaste(m, `${"a".repeat(1021)}\r`, "bb\rcc");
    expect(sent(m)).toEqual([]);
    await m.press("\r");
    expect(sent(m)).toEqual([`${"a".repeat(1021)}\nbb\ncc`]);
  });

  it("S2 조각마다 줄바꿈으로 끝나도 보내지지 않는다", async () => {
    const m = await start();
    await terminalPaste(m, "aa\r", "bb\r", "cc\r");
    expect(sent(m)).toEqual([]);
    expect(draft(m)).toEqual(["aa", "bb", "cc", ""]);
    await m.press(BACKSPACE, "\r");
    expect(sent(m)).toEqual(["aa\nbb\ncc"]);
  });

  it("S3 `\\r\\n` 이 조각 사이에서 갈려도 줄바꿈 하나다", async () => {
    const m = await start();
    await terminalPaste(m, "aa\r", "\nbb");
    await m.press("\r");
    expect(sent(m)).toEqual(["aa\nbb"]);
  });

  it("S4 끝에 줄바꿈이 붙은 한 줄은 붙여넣기가 끝난 뒤에 보내진다", async () => {
    const m = await start();
    const paste = terminalPaste(m, "hello\r", "");
    await sleep(20);
    expect(sent(m)).toEqual([]);
    await paste;
    expect(sent(m)).toEqual(["hello"]);
  });

  it.each(["hello\r", "hello\n"])("S5 끝에 줄바꿈이 붙은 한 줄 붙여넣기는 바로 보내진다 — %j", async (text) => {
    const m = await start();
    await m.press(pasted(text));
    expect(sent(m)).toEqual(["hello"]);
    expect(draftOnScreen(m)).toEqual(["❯"]);
  });

  it.each([["hello", ["hello"]], ["hello\r\n", ["hello", ""]]])("S6 %j 붙여넣기는 입력칸에 남는다", async (text, rows) => {
    const m = await start();
    await m.press(pasted(text));
    expect(sent(m)).toEqual([]);
    expect(draft(m)).toEqual(rows);
  });

  it.each([
    [`${pasted("hi")}\r`, "hi"],
    [`${pasted("aa\rbb")}\r`, "aa\nbb"],
    [`${pasted("hi\r")}\r`, "hi"],
  ])("S7 붙여넣기와 Enter 가 한 묶음이면 붙인 글을 한 번 보낸다 — %j", async (chunk, message) => {
    const m = await start();
    await m.press(chunk);
    expect(sent(m)).toEqual([message]);
  });

  it("S8 붙인 슬래시 명령도 한 묶음의 Enter 로 실행된다", async () => {
    const m = await start();
    await m.press(`${pasted("/help")}\r`);
    await sleep(100);
    expect(m.screen.all().some((row) => row.includes("이 도움말 출력"))).toBe(true);
    expect(draftOnScreen(m)).toEqual(["❯"]);
    expect(sent(m)).toEqual([]);
  });

  it("S9 붙여넣기 표시는 입력칸이 키를 받는 동안만 켜져 있다", async () => {
    const m = await start();
    const last = () => pasteModes(m).at(-1);
    expect(last()).toBe("h");
    m.emitter.emit("runStart", "run-1");
    m.emitter.emit("permissionChallenge", "req-1", CHALLENGE);
    await sleep(120);
    expect(last()).toBe("l");
    await m.press("\u001b");
    await sleep(200);
    expect(last()).toBe("h");
    m.app.unmount();
    await sleep(40);
    expect(last()).toBe("l");
  });

  it.each([
    ["S10 앞선 글", [], `ab${pasted("cd")}`, "abcd"],
    ["S11 앞선 커서 이동", ["ab"], `${LEFT}${pasted("cd")}`, "acdb"],
    ["S12 뒤따르는 글자", [], `${pasted("aa")}z`, "aaz"],
    ["S12 뒤따르는 지우기", [], `${pasted("abc")}${BACKSPACE}`, "ab"],
    ["S12 뒤따르는 붙여넣기", [], `${pasted("aa")}${pasted("bb")}`, "aabb"],
  ])("%s 도 한 묶음에서 잃지 않는다", async (_name, before, chunk, message) => {
    const m = await start();
    await m.press(...before, chunk, "\r");
    expect(sent(m)).toEqual([message]);
  });

  it("S13 히스토리에서 불러온 글 뒤에 한 묶음으로 붙여도 이어진다", async () => {
    const m = await start();
    await m.press("old", "\r");
    m.emitter.emit("runStart", "run-1");
    m.emitter.emit("runEnd", "run-1", "completed", undefined, undefined);
    await sleep(60);
    await m.press(`${UP}${pasted("X")}`, "\r");
    expect(sent(m)).toEqual(["old", "oldX"]);
  });
});

describe("ReplApp — 입력 줄은 글자 묶음 단위로 고친다 (T-2380)", () => {
  let current: Mounted | null = null;
  afterEach(() => {
    current?.app.unmount();
    current = null;
  });

  it("← 와 Backspace 가 국기 하나를 통째로 지난다", async () => {
    current = mount(24);
    await sleep(120);
    await current.paste("a👨\u200D👩\u200D👧🇰🇷b");
    await current.press(LEFT, BACKSPACE, "\r");
    expect(current.onSendMessage.mock.calls.map(([text]) => text)).toEqual(["a👨\u200D👩\u200D👧b"]);
  });
});

describe("ReplApp — 창이 키를 쥔 동안의 입력 줄 (T-2405)", () => {
  const MODELS = [{ profileId: "p/alpha", provider: "p", model: "alpha-model", isDefault: true }];
  const ESC = "\u001b";
  let current: Mounted | null = null;
  const start = async () => {
    current = mount(30);
    await sleep(120);
    return current;
  };
  afterEach(() => {
    current?.app.unmount();
    current = null;
  });
  const openPicker = async (m: Mounted) => {
    m.emitter.emit("modelsReceived", MODELS, true);
    await vi.waitFor(() => expect(onScreen(m, "alpha-model (p)")).toBe(true));
    await m.app.waitUntilRenderFlush();
  };

  it.each([
    ["본문의 공백", 3],
    ["줄 끝", 0],
    ["글자", 4],
  ])("S1·S2 커서가 %s 위여도 초안이 그대로 그려진다", async (_name, lefts) => {
    const m = await start();
    await m.press("ab cd", ...Array.from({ length: lefts }, () => LEFT));
    await openPicker(m);
    expect(draftOnScreen(m)).toEqual(["❯ ab cd"]);
  });

  // Under a picker the input box is one row, the one the cursor is on.
  it.each([
    ["S3 빈 이어짐 줄", "a\n\nb", 2, ["❯ a", "", "  b"], [""]],
    ["S6 둘째 줄의 공백", "a\ncd ef", 3, ["❯ a", "  cd ef"], ["  cd ef"]],
  ])("%s 에 커서가 있어도 그 행이 그대로고, 닫으면 초안이 돌아온다", async (_name, draft, lefts, whole, under) => {
    const m = await start();
    await m.paste(draft);
    await m.press(...Array.from({ length: lefts }, () => LEFT));
    expect(draftOnScreen(m)).toEqual(whole);
    await openPicker(m);
    expect(draftOnScreen(m)).toEqual(under);
    await m.press(ESC);
    await vi.waitFor(() => expect(draftOnScreen(m)).toEqual(whole));
  });

  it("S4 빈 초안의 행이 그대로다", async () => {
    const m = await start();
    expect(draftOnScreen(m)).toEqual(["❯"]);
    await openPicker(m);
    expect(draftOnScreen(m)).toEqual(["❯"]);
  });

  it("S5 창이 떠 있으면 커서 칸이 없고, 닫으면 돌아온다", async () => {
    const ink = createRequire(import.meta.resolve("ink"));
    const { default: chalk } = await import(pathToFileURL(ink.resolve("chalk")).href) as { default: { level: number } };
    const level = chalk.level;
    chalk.level = 3;
    try {
      const m = await start();
      await m.press("ab cd", LEFT, LEFT, LEFT);
      const opened = m.written().length;
      await openPicker(m);
      // eslint-disable-next-line no-control-regex
      const plain = (text: string) => text.replace(/\u001b\[[0-9;]*m/gu, "");
      const drawn = m.written().slice(opened).split("\n").filter((row) => plain(row).includes("❯")).at(-1)!;
      expect(plain(drawn)).toContain("ab cd");
      expect(drawn).not.toContain("\u001b[7m");
      const closed = m.written().length;
      await m.press(ESC);
      // eslint-disable-next-line no-control-regex
      await vi.waitFor(() => expect([...m.written().slice(closed).matchAll(/\u001b\[7m(.*?)\u001b\[27m/gu)].at(-1)?.[1]).toBe(" "));
      expect(draftOnScreen(m)).toEqual(["❯ ab cd"]);
    } finally {
      chalk.level = level;
    }
  });
});

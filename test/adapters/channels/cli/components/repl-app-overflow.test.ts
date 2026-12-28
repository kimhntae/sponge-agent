/**
 * T-2182 §5 R — 살아 있는 영역이 터미널보다 길어도 스크롤백에 겹쳐 쌓이지 않는다.
 *
 * 실제 Ink 로 ReplApp 을 그리고, 쓴 바이트를 화면 모형(`TerminalScreen`)에 먹여 스크롤백 + 화면의 줄을 센다. 바이트에서
 * 글자를 세지 않는다 — 보이는 영역은 매 틱 다시 써지므로 그 횟수는 사본 수가 아니다. 타이머는 진짜 시간이다.
 */
import React from "react";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { render as inkRender } from "ink";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ENTER_GUARD_MS } from "../../../../../src/adapters/channels/cli/components/ConfirmDialog.js";
import { ReplApp } from "../../../../../src/adapters/channels/cli/components/ReplApp.js";
import type { ChatEntry } from "../../../../../src/adapters/channels/cli/components/ChatLog.js";
import type { ReplEvents } from "../../../../../src/adapters/channels/cli/components/repl-events.js";
import { cliText } from "../../../../../src/adapters/channels/cli/cli-text.js";
import { SlashCommandHandler } from "../../../../../src/adapters/channels/cli/slash-handler.js";
import type { PermissionChallengeParams } from "../../../../../src/contracts/gateway/payloads.js";
import { TerminalScreen } from "../../../../helpers/terminal-screen.js";

/** The CLI's own redraw from the top (`clearScreen`). */
const REDRAW = "\u001b[2J\u001b[3J\u001b[H";
/** Ink's full clear of an overflowing frame. */
const INK_CLEAR = "\u001b[1;1H\u001b[J";
const COLUMNS = 80;
const text = cliText("ko").confirm;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const markers = (prefix: string, count: number): string[] =>
  Array.from({ length: count }, (_, i) => `${prefix}${String(i).padStart(2, "0")}`);

const PATHS = Array.from({ length: 40 }, (_, i) => `/out/p${String(i + 1).padStart(2, "0")}.txt`);
const PATH_WINDOW: PermissionChallengeParams = {
  kind: "path",
  command: `touch ${PATHS.join(" ")}`,
  toolName: "bash",
  mode: "write",
  scopes: ["once", "session", "persistent"],
  paths: PATHS.map((path) => ({ path, mode: "write" as const })),
};
const SHORT_WINDOW: PermissionChallengeParams = { ...PATH_WINDOW, command: "touch /out/p01.txt", paths: [{ path: "/out/p01.txt", mode: "write" }] };

/** What the shell had printed before `sponge chat` started. */
const SHELL = markers("SHELL", 30);
/** The first marker of every answer line on the terminal, top to bottom: paragraph, code, table, list. */
function answerMarkers(screen: TerminalScreen): string[] {
  return screen.all().flatMap((row) => /^(?:⏺|🧽)?\s*(?:• |const )?([PCTQN]\d\d)\b/u.exec(row)?.[1] ?? []);
}
const LONG = "한글과 words 가 섞여 접힌다. ".repeat(4);
const paragraphs = (prefix: string, count: number): string => markers(prefix, count).map((m) => `${m} ${LONG}\n\n`).join("");
const table = (prefix: string, count: number): string =>
  `| 이름 | 설명 |\n|---|---|\n${markers(prefix, count).map((m, i) => `| ${m} | ${"가".repeat(i % 20)} |\n`).join("")}\n`;
const code = (prefix: string, count: number): string => `\`\`\`ts\n${markers(prefix, count).map((m) => `const ${m} = a || b;\n`).join("")}\n\n\`\`\`\n\n`;

function mount(rows: number, options: { lateFolder?: boolean } = {}) {
  const noop = (): void => {};
  const stdout = new PassThrough() as PassThrough & { columns: number; rows: number; isTTY: boolean };
  Object.assign(stdout, { columns: COLUMNS, rows, isTTY: true });
  const screen = new TerminalScreen(rows, COLUMNS);
  for (const line of SHELL) screen.write(`${line}\n`);
  const doubled = new Set<string>();
  let written = "";
  stdout.on("data", (chunk: Buffer) => {
    written += chunk.toString();
    screen.write(chunk.toString());
    const seen = answerMarkers(screen);
    for (const marker of seen) if (seen.indexOf(marker) !== seen.lastIndexOf(marker)) doubled.add(marker);
  });
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: noop, ref: noop, unref: noop });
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
    { stdout: stdout as never, stdin: stdin as never, exitOnCtrlC: false, patchConsole: false, interactive: true },
  );
  if (options.lateFolder !== true) emitter.emit("workspaceChanged", "/work");
  let answer = "";
  return {
    app,
    emitter,
    screen,
    onRespondPermission,
    /** Answer lines that were on the terminal twice after any single write, even if a later one cleared them. */
    doubled: () => [...doubled],
    redraws: () => written.split(REDRAW).length - 1,
    inkClears: () => written.split(INK_CLEAR).length - 1,
    press: (keys: string) => stdin.write(keys),
    resizeRows: (next: number) => {
      screen.resizeRows(next);
      stdout.rows = next;
      stdout.emit("resize");
    },
    /** Streams `paragraphs` one by one, as an API model does. */
    stream: async (paragraphs: readonly string[]) => {
      for (const paragraph of paragraphs) {
        const delta = `${paragraph}\n\n`;
        answer += delta;
        emitter.emit("chunk", delta, answer);
        await sleep(8);
      }
      await sleep(120);
    },
    /** Streams `markdown` in small uneven pieces, going on from what was streamed before. */
    streamText: async (markdown: string) => {
      for (let i = 0, k = 0; i < markdown.length; k++) {
        const delta = markdown.slice(i, i + 20 + ((k * 37) % 90));
        i += delta.length;
        answer += delta;
        emitter.emit("chunk", delta, answer);
        await sleep(4);
      }
      await sleep(120);
    },
    start: () => {
      answer = "";
      emitter.emit("runStart", "run-1");
    },
    end: async () => {
      emitter.emit("runEnd", "run-1", "completed", undefined, undefined);
      await sleep(200);
    },
  };
}

type Mounted = ReturnType<typeof mount>;

/** The markers left on the terminal, top to bottom — the answer's own mark (`⏺`, `🧽`) aside. */
function markersOn(m: Mounted, prefix: string): string[] {
  const line = new RegExp(`^(?:⏺|🧽)?\\s*(${prefix}\\d\\d)$`, "u");
  return m.screen.all().flatMap((row) => line.exec(row)?.[1] ?? []);
}
const linesWith = (m: Mounted, part: string): number => m.screen.all().filter((row) => row.includes(part)).length;
/**
 * Waits until the approval window takes Enter. The guard starts when the window mounts, so the wait starts once its title is on the
 * terminal: counted from the request, a window drawn late under load would still be inside the guard and drop the Enter.
 */
async function windowTakesEnter(m: Mounted): Promise<void> {
  await vi.waitFor(() => expect(linesWith(m, text.outsideTitle)).toBeGreaterThan(0), { timeout: 10_000 });
  await sleep(ENTER_GUARD_MS + 200);
}
/** Presses Enter once and waits for its answer, so a dropped Enter fails here and not as a line left on the screen. */
async function pressEnter(m: Mounted): Promise<void> {
  m.press("\r");
  await vi.waitFor(() => expect(m.onRespondPermission).toHaveBeenCalledTimes(1), { timeout: 5_000 });
}
const pathLines = (m: Mounted): string[] =>
  m.screen.all().flatMap((row) => /^│ \[\S+\] (\/out\/p\d\d\.txt)/u.exec(row)?.[1] ?? []);

describe("ReplApp — 터미널보다 긴 화면이 스크롤백에 겹쳐 쌓이지 않는다 (T-2182)", () => {
  let current: Mounted | null = null;
  afterEach(() => {
    current?.app.unmount();
    current = null;
    vi.restoreAllMocks();
  });

  it("R1 긴 답은 흐르는 동안에도 끝난 뒤에도 한 벌이다", async () => {
    const m = (current = mount(23));
    const all = markers("M", 60);
    m.start();
    await m.stream(all.slice(0, 30));
    expect(markersOn(m, "M")).toEqual(all.slice(0, 30));
    await m.stream(all.slice(30));
    expect(markersOn(m, "M")).toEqual(all);
    expect(m.screen.screen().some((row) => row.startsWith("❯"))).toBe(true);
    expect(m.redraws()).toBe(0);
    await m.end();
    expect(markersOn(m, "M")).toEqual(all);
    expect(m.redraws()).toBe(0);
  });

  it("R2 PM-05 긴 승인 창은 떠 있는 동안 쌓이지 않고, 스크롤하면 제목과 경로가 전부 있다", async () => {
    const m = (current = mount(23));
    m.start();
    m.emitter.emit("permissionChallenge", "req-1", PATH_WINDOW);
    await windowTakesEnter(m);
    const title = `${text.outsideTitle} — bash`;
    expect(linesWith(m, title)).toBe(1);
    expect(pathLines(m)).toEqual(PATHS);
    expect(m.screen.all().join("\n")).not.toMatch(/줄 더/);
    const visible = m.screen.screen().join("\n");
    for (const part of ["▶ ", text.keys]) expect(visible).toContain(part);
    const before = m.screen.all().length;
    await sleep(1500);
    expect(m.screen.all().length).toBe(before);
    await pressEnter(m);
    await sleep(200);
    await m.end();
    expect(linesWith(m, title)).toBe(0);
    expect(linesWith(m, "▶ ")).toBe(0);
    expect(pathLines(m)).toEqual([]);
  });

  it("R3 PM-08 긴 승인 창의 키는 한 번만 답한다", async () => {
    const m = (current = mount(23));
    m.start();
    m.emitter.emit("permissionChallenge", "req-1", PATH_WINDOW);
    await windowTakesEnter(m);
    m.press("\u001b[B");
    await vi.waitFor(() => expect(linesWith(m, `▶ ${text.scope.session}`)).toBe(1), { timeout: 5_000 });
    await pressEnter(m);
    await sleep(1500);
    expect(m.onRespondPermission.mock.calls).toEqual([["req-1", "session"]]);
  });

  it("R4 넘침이 몇 줄 오르내려도 다시 그리지 않는다", async () => {
    const m = (current = mount(23));
    const all = markers("M", 15);
    m.start();
    await m.stream(all);
    expect(m.screen.scrollback().length).toBeGreaterThan(0);
    for (const i of [1, 2, 3]) {
      m.emitter.emit("thinkingChunk", `생각 ${i}`);
      await sleep(80);
      m.emitter.emit("thinkingDone");
      await sleep(80);
    }
    expect(m.redraws()).toBe(0);
    expect(markersOn(m, "M")).toEqual(all);
  });

  it("R5 긴 답 도중의 경고는 한 번 보이고, 다시 그리기는 한 번이다", async () => {
    const m = (current = mount(23));
    const all = markers("M", 40);
    m.start();
    await m.stream(all);
    m.emitter.emit("systemMessage", "WARN-ONCE", "warning", undefined);
    await sleep(200);
    expect(linesWith(m, "WARN-ONCE")).toBe(1);
    expect(markersOn(m, "M")).toEqual(all);
    expect(m.redraws()).toBe(1);
    await sleep(1500);
    expect(m.redraws()).toBe(1);
    expect(markersOn(m, "M")).toEqual(all);
  });

  it("R6 긴 답 위에 뜬 승인 창은 답한 뒤 남지 않는다", async () => {
    const m = (current = mount(23));
    const all = markers("M", 60);
    m.start();
    await m.stream(all.slice(0, 40));
    m.emitter.emit("permissionChallenge", "req-1", PATH_WINDOW);
    await windowTakesEnter(m);
    expect(pathLines(m)).toEqual(PATHS);
    expect(markersOn(m, "M")).toEqual(all.slice(0, 40));
    await pressEnter(m);
    await sleep(200);
    expect(pathLines(m)).toEqual([]);
    expect(m.redraws()).toBe(1);
    await m.stream(all.slice(40));
    expect(markersOn(m, "M")).toEqual(all);
    await m.end();
    expect(markersOn(m, "M")).toEqual(all);
    expect(linesWith(m, text.outsideTitle)).toBe(0);
    expect(m.redraws()).toBe(1);
  });

  it("R7 화면에 들어가면 지우기도 다시 그리기도 없고, 빈 줄로 채우지 않는다", async () => {
    const m = (current = mount(40));
    m.start();
    await m.stream(["M00"]);
    m.emitter.emit("permissionChallenge", "req-1", SHORT_WINDOW);
    await windowTakesEnter(m);
    await pressEnter(m);
    await sleep(100);
    await m.end();
    expect(markersOn(m, "M")).toEqual(["M00"]);
    expect(m.redraws()).toBe(0);
    expect(m.inkClears()).toBe(0);
    expect(m.screen.screen().findLastIndex((row) => row !== "")).toBeLessThan(39);
  });

  it("R8 긴 답이 넘친 채 높이가 늘면 한 번 다시 그리고 한 벌이다", async () => {
    const m = (current = mount(23));
    const all = markers("M", 40);
    m.start();
    await m.stream(all);
    m.resizeRows(30);
    await sleep(300);
    expect(markersOn(m, "M")).toEqual(all);
    expect(m.redraws()).toBe(1);
    await sleep(1200);
    expect(markersOn(m, "M")).toEqual(all);
    expect(m.redraws()).toBe(1);
  });

  it("R9 /clear 뒤의 긴 답은 처음부터 다시 찍힌다", async () => {
    const m = (current = mount(23));
    m.start();
    await m.stream(markers("M", 40));
    m.emitter.emit("sessionCleared", undefined as never);
    await sleep(200);
    m.start();
    await m.stream(markers("N", 40));
    await m.end();
    expect(markersOn(m, "M")).toEqual([]);
    expect(markersOn(m, "N")).toEqual(markers("N", 40));
  });

  it("R10 화면 위로 넘어간 뒤 닫힌 굵게도 끝나면 마크 글자가 남지 않는다", async () => {
    const m = (current = mount(23));
    const words = Array.from({ length: 400 }, (_, i) => `w${i}`);
    m.start();
    await m.stream(["M00"]);
    let answer = "M00\n\n**";
    m.emitter.emit("chunk", "**", answer);
    for (let i = 0; i < words.length; i += 20) {
      const delta = `${words.slice(i, i + 20).join(" ")} `;
      answer += delta;
      m.emitter.emit("chunk", delta, answer);
      await sleep(8);
    }
    m.emitter.emit("chunk", "end**", `${answer}end**`);
    await sleep(100);
    await m.end();
    const all = m.screen.all().join("\n");
    expect(all).not.toContain("**");
    for (const word of ["w0", "w200", "w399"]) expect(all.match(new RegExp(`\\b${word}\\b`, "g"))).toHaveLength(1);
  });

  it("R11 터미널보다 긴 입력 초안은 첫 줄이 사라지지 않는다", async () => {
    const m = (current = mount(23));
    await sleep(100);
    m.press(`\u001b[200~${markers("D", 40).join("\n")}\u001b[201~`);
    await sleep(400);
    expect(linesWith(m, "D39")).toBeGreaterThan(0);
    expect(linesWith(m, "D00")).toBeGreaterThan(0);
    expect(m.redraws()).toBe(0);
  });

  it("R12 긴 답이 흐르는 중 /usage 를 열고 닫아도 한 벌이다", async () => {
    vi.spyOn(process.stdout, "write").mockImplementation((() => true) as never);
    const m = (current = mount(23));
    const all = markers("M", 50);
    m.start();
    await m.stream(all.slice(0, 30));
    m.emitter.emit("usageOverlay", {
      hint: { keys: ["esc", "q"], text: "esc" },
      chapters: [{ title: "본문", body: { kind: "notice", lines: ["body"] } }],
    });
    await m.stream(all.slice(30, 40));
    expect(m.redraws()).toBe(0);
    m.press("q");
    await sleep(200);
    await m.stream(all.slice(40));
    await m.end();
    expect(markersOn(m, "M")).toEqual(all);
  });

  /** The answer once, in order, with nothing drawn twice at any moment. */
  function expectOnce(m: Mounted, expected: readonly string[]): void {
    expect(answerMarkers(m.screen)).toEqual(expected);
    expect(m.doubled()).toEqual([]);
  }
  const shellLines = (m: Mounted): string[] => m.screen.all().filter((row) => row.startsWith("SHELL"));

  it.each([23, 49])("A1 끝난 뒤에도 sponge 를 켜기 전의 셸 기록이 남는다 — 높이 %i", async (rows) => {
    const m = (current = mount(rows));
    m.start();
    await m.streamText(`# 제목\n\n${paragraphs("P", 8)}${table("T", 40)}${code("C", 45)}${markers("Q", 6).map((q) => `- ${q} 목록\n`).join("")}\nEND-LINE`);
    await m.end();
    expectOnce(m, [...markers("P", 8), ...markers("T", 40), ...markers("C", 45), ...markers("Q", 6)]);
    expect(linesWith(m, "END-LINE")).toBe(1);
    expect(linesWith(m, "제목")).toBe(1);
    expect(shellLines(m)).toEqual(SHELL);
    expect(m.redraws()).toBe(0);
    expect(m.inkClears()).toBe(0);
  });

  it("A2 화면보다 긴 표와 한 문단은 끝나면 전부 한 번 있다", async () => {
    const m = (current = mount(23));
    m.start();
    await m.streamText(table("T", 60));
    await m.streamText(`N00 ${LONG.repeat(20)}w-last\n\nEND-LINE`);
    await m.end();
    expectOnce(m, [...markers("T", 60), "N00"]);
    expect(linesWith(m, "w-last")).toBe(1);
    expect(linesWith(m, "END-LINE")).toBe(1);
    expect(shellLines(m)).toEqual(SHELL);
    expect(m.redraws()).toBe(0);
  });

  const warn = async (m: Mounted, line: string): Promise<void> => {
    m.emitter.emit("systemMessage", line, "warning", undefined);
    await sleep(200);
  };
  it.each([false, true])("A3 답 도중 경고가 와도 찍은 줄이 어느 순간에도 두 번 그려지지 않는다 — 사라진 생각 줄 %s", async (thinking) => {
    const m = (current = mount(23));
    m.start();
    // A marker on every row: a row drawn a second time cannot hide as a wrapped or blank one.
    await m.streamText(`${markers("P", 40).map((p) => `- ${p} 목록\n`).join("")}\n`);
    if (thinking) {
      m.emitter.emit("thinkingChunk", "생각");
      await sleep(100);
      m.emitter.emit("thinkingDone");
      await sleep(100);
    }
    await warn(m, "WARN-ONE");
    expect(m.redraws()).toBe(1);
    await m.streamText(code("C", 45).slice(0, 400));
    await warn(m, "WARN-TWO");
    expect(m.redraws()).toBe(2);
    await m.streamText(`${code("C", 45).slice(400)}${table("T", 30)}END-LINE`);
    await m.end();
    expectOnce(m, [...markers("P", 40), ...markers("C", 45), ...markers("T", 30)]);
    for (const line of ["WARN-ONE", "WARN-TWO", "END-LINE"]) expect(linesWith(m, line)).toBe(1);
    expect(m.redraws()).toBe(2);
  });

  it("A4 긴 답 위의 짧은 승인 창은 답한 뒤에도 화면을 지우지 않는다", async () => {
    const m = (current = mount(23));
    m.start();
    await m.streamText(paragraphs("P", 14));
    m.emitter.emit("permissionChallenge", "req-1", SHORT_WINDOW);
    await windowTakesEnter(m);
    expect(linesWith(m, text.outsideTitle)).toBe(1);
    await pressEnter(m);
    await sleep(200);
    await m.streamText(code("C", 45));
    await m.end();
    expectOnce(m, [...markers("P", 14), ...markers("C", 45)]);
    expect(linesWith(m, text.outsideTitle)).toBe(0);
    expect(m.redraws()).toBe(0);
  });

  it("A5 답 도중 높이가 바뀔 때마다 한 번 다시 그리고 한 벌이다", async () => {
    const m = (current = mount(23));
    const all = [...markers("P", 10), ...markers("T", 30), ...markers("C", 45)];
    m.start();
    await m.streamText(`${paragraphs("P", 10)}${table("T", 30)}${code("C", 45)}`);
    for (const [i, rows] of [18, 40].entries()) {
      m.resizeRows(rows);
      await sleep(300);
      expect(answerMarkers(m.screen)).toEqual(all);
      expect(m.redraws()).toBe(i + 1);
    }
    await m.end();
    expect(answerMarkers(m.screen)).toEqual(all);
    expect(m.redraws()).toBe(2);
  });

  it("A6 버려진 답의 찍은 줄은 지워지고, 다시 온 답은 한 벌이다", async () => {
    const m = (current = mount(23));
    m.start();
    await m.streamText(paragraphs("P", 14));
    m.emitter.emit("attemptRestart", "run-1");
    await sleep(100);
    m.start();
    await m.streamText(paragraphs("N", 14));
    await m.end();
    expectOnce(m, markers("N", 14));
    expect(m.redraws()).toBe(1);
  });

  it("A6 긴 답이 흐르는 중 /usage 를 열고 닫아도 화면을 지우지 않는다", async () => {
    vi.spyOn(process.stdout, "write").mockImplementation((() => true) as never);
    const m = (current = mount(23));
    m.start();
    await m.streamText(paragraphs("P", 10));
    m.emitter.emit("usageOverlay", { hint: { keys: ["esc", "q"], text: "esc" }, chapters: [{ title: "본문", body: { kind: "notice", lines: ["body"] } }] });
    await m.streamText(paragraphs("N", 5));
    m.press("q");
    await sleep(200);
    await m.streamText(code("C", 45));
    await m.end();
    expectOnce(m, [...markers("P", 10), ...markers("N", 5), ...markers("C", 45)]);
    expect(shellLines(m)).toEqual(SHELL);
    expect(m.redraws()).toBe(0);
  });

  it("A7 도구 앞뒤의 긴 답은 도구 줄과 함께 순서대로 한 번씩이다", async () => {
    const m = (current = mount(23));
    m.start();
    await m.streamText(paragraphs("P", 14));
    m.emitter.emit("toolStart", "run-1", "t1", "bash", { command: "echo one" });
    m.emitter.emit("toolStart", "run-1", "t2", "bash", { command: "echo two" });
    await sleep(100);
    m.emitter.emit("toolDone", "run-1", "t1", "ok", false);
    // The answer goes on while the second tool still runs: its line must come first.
    await m.streamText(paragraphs("N", 10));
    m.emitter.emit("toolDone", "run-1", "t2", "ok", false);
    await sleep(100);
    await m.streamText("END-LINE");
    await m.end();
    expectOnce(m, [...markers("P", 14), ...markers("N", 10)]);
    const rows = m.screen.all();
    const at = (part: string): number => rows.findIndex((row) => row.includes(part));
    expect([at("P13"), at("echo one"), at("echo two"), at("N00")]).toEqual([at("P13"), at("echo one"), at("echo two"), at("N00")].sort((a, b) => a - b));
    for (const part of ["echo one", "echo two"]) expect(linesWith(m, part)).toBe(1);
    expect(m.redraws()).toBe(0);
  });

  it("A8 다른 채널이 시작한 긴 답도 표지까지 한 벌이고 화면을 지우지 않는다", async () => {
    const m = (current = mount(23));
    m.emitter.emit("foreignRunStart", "run-1", "질문", "telegram");
    await m.streamText(`첫 줄\n\n${paragraphs("P", 14)}`);
    await m.end();
    expectOnce(m, markers("P", 14));
    expect(linesWith(m, "[telegram] 첫 줄")).toBe(1);
    expect(shellLines(m)).toEqual(SHELL);
    expect(m.redraws()).toBe(0);
  });

  it("A8 화면보다 많은 도구가 함께 돌아도 끝나면 한 번씩이고 화면을 지우지 않는다", async () => {
    const m = (current = mount(23));
    const tools = markers("tool", 30);
    m.start();
    for (const id of tools) m.emitter.emit("toolStart", "run-1", id, "bash", { command: `echo ${id}` });
    await sleep(200);
    for (const id of tools) m.emitter.emit("toolDone", "run-1", id, "ok", false);
    await sleep(100);
    await m.end();
    for (const id of tools) expect(linesWith(m, `echo ${id}`)).toBe(1);
    expect(shellLines(m)).toEqual(SHELL);
    expect(m.redraws()).toBe(0);
  });
});

describe("ReplApp — 첫 접속은 셸 기록 아래에 지난 대화를 이어 찍는다 (T-2190)", () => {
  let current: Mounted | null = null;
  afterEach(() => {
    current?.app.unmount();
    current = null;
  });

  const history = (prefix: string, count: number): ChatEntry[] =>
    markers(prefix, count).map((marker) => ({ id: `h-${marker}`, type: "assistant", text: marker }));
  const shellLines = (m: Mounted): string[] => m.screen.all().filter((row) => /^SHELL\d\d$/.test(row));
  const BANNER = "🧽 sponge";
  /** The row a text is on, counted from the top of the scrollback. */
  const rowOf = (m: Mounted, part: string): number => m.screen.all().findIndex((row) => row.includes(part));

  it("K7 화면보다 긴 지난 대화로 붙어도 셸 기록·배너·지난 대화가 한 벌씩 순서대로 있다", async () => {
    const m = (current = mount(23));
    m.emitter.emit("sessionRestored", history("H", 40), "join");
    await sleep(200);
    expect(m.redraws()).toBe(0);
    expect(shellLines(m)).toEqual(SHELL);
    expect(linesWith(m, BANNER)).toBe(1);
    expect(markersOn(m, "H")).toEqual(markers("H", 40));
    expect(rowOf(m, "SHELL29")).toBeLessThan(rowOf(m, BANNER));
    expect(rowOf(m, BANNER)).toBeLessThan(rowOf(m, "H00"));
  });

  it.each([40, 1])("K8 접속 전에 찍힌 알림이 있어도 지난 대화 %i줄이 첫 줄부터 그 아래에 있다", async (count) => {
    const m = (current = mount(23));
    m.emitter.emit("systemMessage", "EARLY-NOTICE", "warning", undefined);
    await sleep(150);
    expect(linesWith(m, "EARLY-NOTICE")).toBe(1);
    m.emitter.emit("sessionRestored", history("H", count), "join");
    await sleep(200);
    expect(m.redraws()).toBe(0);
    expect(shellLines(m)).toEqual(SHELL);
    expect(linesWith(m, BANNER)).toBe(1);
    expect(linesWith(m, "EARLY-NOTICE")).toBe(1);
    expect(markersOn(m, "H")).toEqual(markers("H", count));
    expect(rowOf(m, "EARLY-NOTICE")).toBeLessThan(rowOf(m, "H00"));
  });

  it("K9 보일 지난 줄이 없는 첫 접속 뒤의 긴 답도 한 벌이고 화면을 지우지 않는다", async () => {
    const m = (current = mount(23));
    m.emitter.emit("systemMessage", "EARLY-NOTICE", "warning", undefined);
    await sleep(150);
    m.emitter.emit("sessionCleared", "join");
    m.start();
    await m.stream(markers("M", 40));
    await m.end();
    expect(m.redraws()).toBe(0);
    expect(shellLines(m)).toEqual(SHELL);
    expect(linesWith(m, BANNER)).toBe(1);
    expect(linesWith(m, "EARLY-NOTICE")).toBe(1);
    expect(markersOn(m, "M")).toEqual(markers("M", 40));
  });

  it("K10 붙은 뒤의 /project 전환은 전처럼 지우고 새 대화만 그린다", async () => {
    const m = (current = mount(23));
    m.emitter.emit("sessionRestored", history("H", 40), "join");
    await sleep(200);
    m.emitter.emit("sessionRestored", history("N", 30), "switch");
    await sleep(200);
    expect(m.redraws()).toBe(1);
    expect(shellLines(m)).toEqual([]);
    expect(markersOn(m, "H")).toEqual([]);
    expect(linesWith(m, BANNER)).toBe(1);
    expect(markersOn(m, "N")).toEqual(markers("N", 30));
  });
});

describe("ReplApp — 배너보다 늦게 온 작업 폴더도 한 번 나온다 (T-2219)", () => {
  /** The banner's own wait for the folder, and a little more. */
  const PAST_BANNER_WAIT_MS = 1700;
  const BANNER = "🧽 sponge";
  const FOLDER = cliText("ko").workspaceDir("/work");
  const HISTORY: ChatEntry[] = markers("H", 40).map((marker) => ({ id: `h-${marker}`, type: "assistant", text: marker }));
  const shellLines = (m: Mounted): string[] => m.screen.all().filter((row) => /^SHELL\d\d$/.test(row));
  const rowOf = (m: Mounted, part: string): number => m.screen.all().findIndex((row) => row.includes(part));
  const expectInOrder = (m: Mounted, ...parts: string[]): void => {
    const rows = parts.map((part) => rowOf(m, part));
    expect(rows).not.toContain(-1);
    expect(rows).toEqual([...rows].sort((a, b) => a - b));
  };
  /** Everything there once, the shell history still above, nothing cleared. */
  const expectIntact = (m: Mounted, history: readonly string[]): void => {
    expect(m.redraws()).toBe(0);
    expect(shellLines(m)).toEqual(SHELL);
    expect(linesWith(m, BANNER)).toBe(1);
    expect(linesWith(m, FOLDER)).toBe(1);
    expect(markersOn(m, "H")).toEqual(history);
  };

  let current: Mounted | null = null;
  afterEach(() => {
    current?.app.unmount();
    current = null;
  });

  /** A window whose banner is printed without the folder. */
  async function printedWithoutFolder(notice?: string): Promise<Mounted> {
    const m = (current = mount(23, { lateFolder: true }));
    if (notice !== undefined) m.emitter.emit("systemMessage", notice, "warning", undefined);
    await sleep(PAST_BANNER_WAIT_MS);
    expect(linesWith(m, BANNER)).toBe(1);
    expect(linesWith(m, FOLDER)).toBe(0);
    return m;
  }

  it("F1·F5 지난 대화와 함께 오면 배너와 지난 대화 사이에 있고, 뒤이은 줄과 긴 답도 한 벌이다", async () => {
    const m = await printedWithoutFolder();
    m.emitter.emit("sessionRestored", HISTORY, "join");
    m.emitter.emit("workspaceChanged", "/work");
    await sleep(200);
    expectIntact(m, markers("H", 40));
    expectInOrder(m, "SHELL29", BANNER, FOLDER, "H00");

    m.emitter.emit("systemMessage", "LATER-NOTICE", "info", undefined);
    m.start();
    await m.stream(markers("M", 40));
    await m.end();
    expectIntact(m, markers("H", 40));
    expect(linesWith(m, "LATER-NOTICE")).toBe(1);
    expect(markersOn(m, "M")).toEqual(markers("M", 40));
  });

  it("F2 지난 대화가 먼저 그려졌으면 그 아래에 한 번 있다", async () => {
    const m = await printedWithoutFolder();
    m.emitter.emit("sessionRestored", HISTORY, "join");
    await sleep(200);
    m.emitter.emit("workspaceChanged", "/work");
    await sleep(200);
    expectIntact(m, markers("H", 40));
    expectInOrder(m, BANNER, "H39", FOLDER);
  });

  it("F3·F8 지난 대화가 없어도 나오고, 그 뒤 바뀐 폴더는 여기서 더하지 않는다", async () => {
    const m = await printedWithoutFolder("EARLY-NOTICE");
    m.emitter.emit("workspaceChanged", "/work");
    await sleep(200);
    expectIntact(m, []);
    expect(linesWith(m, "EARLY-NOTICE")).toBe(1);
    expectInOrder(m, BANNER, "EARLY-NOTICE", FOLDER);
    m.emitter.emit("workspaceChanged", "/other");
    await sleep(200);
    expectIntact(m, []);
    expect(linesWith(m, cliText("ko").workspaceDir("/other"))).toBe(0);
  });

  it("F4 접속 전에 찍힌 알림과 한 줄짜리 지난 대화도 한 번씩이다", async () => {
    const m = await printedWithoutFolder("EARLY-NOTICE");
    m.emitter.emit("sessionRestored", HISTORY.slice(0, 1), "join");
    m.emitter.emit("workspaceChanged", "/work");
    await sleep(200);
    expectIntact(m, ["H00"]);
    expect(linesWith(m, "EARLY-NOTICE")).toBe(1);
    expectInOrder(m, "EARLY-NOTICE", "H00");
  });

  it("F6 다시 그리면 배너 안에만 있다", async () => {
    const m = await printedWithoutFolder();
    m.emitter.emit("sessionRestored", HISTORY, "join");
    m.emitter.emit("workspaceChanged", "/work");
    await sleep(200);
    m.emitter.emit("sessionCleared", "elsewhere");
    await sleep(200);
    expect(m.redraws()).toBe(1);
    expect(linesWith(m, FOLDER)).toBe(1);
    expectInOrder(m, BANNER, FOLDER, "╰");
  });

  it("F7 제때 오면 지금처럼 배너 안에만 있다", async () => {
    const m = (current = mount(23));
    m.emitter.emit("sessionRestored", HISTORY, "join");
    await sleep(PAST_BANNER_WAIT_MS);
    expectIntact(m, markers("H", 40));
    expectInOrder(m, BANNER, FOLDER, "╰", "H00");
  });
});

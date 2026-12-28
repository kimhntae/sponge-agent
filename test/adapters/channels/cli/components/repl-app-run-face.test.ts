/**
 * 실행 표정 줄의 배선 (T-2085) — 실제 Ink 로 `ReplApp` 을 그려 무엇이 보이고, 줄 수가 늘지 않는지 본다.
 */
import React from "react";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { render } from "ink";
import stringWidth from "string-width";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReplApp } from "../../../../../src/adapters/channels/cli/components/ReplApp.js";
import type { ReplEvents } from "../../../../../src/adapters/channels/cli/components/repl-events.js";
import { cliText } from "../../../../../src/adapters/channels/cli/cli-text.js";
import { SlashCommandHandler } from "../../../../../src/adapters/channels/cli/slash-handler.js";
import type { PermissionChallengeParams } from "../../../../../src/contracts/gateway/payloads.js";
import { lastScreen } from "../../../../helpers/ink-screen.js";

const TEXT = cliText("ko").repl;
const CLEAR = "\u001b[2J";
// Ink 8's full clear (`homeAndEraseDown`, T-1954); recorded as CLEAR so one kind of full clear is counted.
const INK8_FULL_CLEAR = "\u001b[1;1H\u001b[J";
const BODY40: PermissionChallengeParams = {
  command: "Roll back?",
  kind: "rollback",
  toolName: "rollback",
  scopes: ["once"],
  rollback: { project: "crawl", file: "memory.md", sources: ["web_fetch"], lines: Array.from({ length: 40 }, (_, i) => `changed line ${i}`), changedSince: false },
};
const FACE_ROW = /^ █[^█▀▄]{5}█/u;
const noop = (): void => {};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function mount({ depth = 24, columns = 80, rows = 30, debug = true } = {}) {
  const stdout = Object.assign(new PassThrough(), { columns, rows, isTTY: true, getColorDepth: () => depth });
  let written = "";
  const last = lastScreen(stdout);
  stdout.on("data", (chunk: Buffer) => {
    written += chunk.toString().replaceAll(INK8_FULL_CLEAR, CLEAR);
  });
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: noop, ref: noop, unref: noop });
  const emitter = new EventEmitter<ReplEvents>();
  const app = render(
    React.createElement(ReplApp, {
      emitter,
      onSendMessage: vi.fn(), onShellCommand: vi.fn(), onRespondPermission: vi.fn(), onFetchModels: vi.fn(),
      onSetModel: vi.fn(), onAbort: vi.fn(), onExit: vi.fn(),
      slashHandler: new SlashCommandHandler(cliText("ko").slash),
      model: "claude-x", version: "0.1.0", locale: "ko",
    }),
    { stdout: stdout as never, stdin: stdin as never, debug, exitOnCtrlC: false, patchConsole: false, interactive: true },
  );
  /** 얼굴이 있는 줄(`█…█`) — 화면 속은 글자와 빈칸뿐이라 배너의 그림 줄과 갈린다. debug 모드는 프레임마다 화면 전체를 한 번에 쓴다. */
  const faces = (): string[] => stripVTControlCharacters(last()).split("\n").filter((line) => FACE_ROW.test(line));
  /** 얼굴 바로 위에 이어진 빈 줄 수. 얼굴이 없으면 -1. */
  const gap = (): number => {
    const lines = stripVTControlCharacters(last()).split("\n");
    const at = lines.findIndex((line) => FACE_ROW.test(line));
    let blank = 0;
    while (at > 0 && (lines[at - 1 - blank] ?? "x").trim() === "") blank++;
    return at < 0 ? -1 : blank;
  };
  return { app, emitter, faces, gap, frame: () => stripVTControlCharacters(last()), written: () => written };
}

describe("ReplApp — 실행 표정 (T-2085)", () => {
  let current: ReturnType<typeof mount> | undefined;
  afterEach(() => {
    current?.app.unmount();
    current = undefined;
  });

  it("생각 중 → 도구 → 승인 대기 → 완료가 같은 한 줄에서 바뀐다", async () => {
    const m = (current = mount());
    await sleep(20);
    expect(m.faces()).toEqual([]);
    m.emitter.emit("runStart", "r1");
    await vi.waitFor(() => expect(m.faces().join()).toContain(TEXT.face.thinking));
    m.emitter.emit("toolStart", "r1", "t1", "bash", { command: "ls -la" });
    await vi.waitFor(() => expect(m.faces().join()).toContain("bash(ls -la)"));
    // 도구의 줄을 얼굴이 대신한다 — 같은 도구가 두 번 보이지 않는다.
    expect(m.frame().split("bash(ls -la)")).toHaveLength(2);
    m.emitter.emit("permissionChallenge", "req", { command: "ls -la", kind: "bash", toolName: "bash", mode: "write", paths: [{ path: "/outside", mode: "write" }], scopes: ["once"] });
    await vi.waitFor(() => expect(m.faces().join()).toContain(TEXT.face.locked));
    expect(m.faces()).toHaveLength(1);
    m.emitter.emit("permissionSettled", "req", undefined);
    m.emitter.emit("toolDone", "r1", "t1", "ok", false);
    m.emitter.emit("runEnd", "r1", "completed", undefined, undefined);
    await vi.waitFor(() => expect(m.faces().join()).toMatch(new RegExp(`✓.*${TEXT.face.done}  \\d+s`)));
  });

  it("오류는 오류 표정, 사용자가 멈춘 실행은 아무 표정도 남기지 않는다", async () => {
    const m = (current = mount());
    await sleep(20);
    m.emitter.emit("runStart", "r1");
    m.emitter.emit("runEnd", "r1", "failed", undefined, "boom");
    await vi.waitFor(() => expect(m.faces().join()).toContain(TEXT.face.error));
    m.emitter.emit("runStart", "r2");
    await vi.waitFor(() => expect(m.faces().join()).toContain(TEXT.face.thinking));
    m.emitter.emit("runEnd", "r2", "aborted", undefined, undefined);
    await vi.waitFor(() => expect(m.faces()).toEqual([]));
  });

  it("도구가 둘이면 첫 도구는 얼굴 옆, 나머지는 제 줄에 스피너 없이 보인다", async () => {
    const m = (current = mount());
    await sleep(20);
    m.emitter.emit("runStart", "r1");
    m.emitter.emit("toolStart", "r1", "t1", "bash", { command: "ls" });
    m.emitter.emit("toolStart", "r1", "t2", "web_fetch", { url: "https://a.example" });
    await vi.waitFor(() => expect(m.frame()).toContain("⏺ web_fetch(https://a.example)"));
    expect(m.faces().join()).toContain("bash(ls)");
    expect(m.frame()).not.toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/);
  });

  it.each([
    ["색이 없으면", { depth: 1 }],
    ["폭이 좁으면", { columns: 39 }],
  ])("%s 예전 한 줄 표시를 쓰고, 끝난 뒤에는 아무것도 남기지 않는다", async (_name, terminal) => {
    const m = (current = mount(terminal));
    await sleep(20);
    m.emitter.emit("runStart", "r1");
    await vi.waitFor(() => expect(m.frame()).toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] waiting/));
    expect(m.faces()).toEqual([]);
    m.emitter.emit("runEnd", "r1", "completed", undefined, undefined);
    await vi.waitFor(() => expect(m.frame()).not.toContain("waiting"));
    expect(m.faces()).toEqual([]);
  });

  it("얼굴 위는 무엇이 오든 한 줄만 비운다", async () => {
    const m = (current = mount());
    await sleep(20);
    const expectGap = async (label: string, marker: string): Promise<void> => {
      await vi.waitFor(() => {
        expect(m.faces().join()).toContain(label);
        expect(m.frame()).toContain(marker);
        expect(m.gap(), marker).toBe(1);
      });
    };
    m.emitter.emit("workspaceChanged", "~/p"); // 배너가 찍혀야 그 아래 줄들도 찍힌다
    m.emitter.emit("foreignRunStart", "r1", "파일 보여 줘");
    await expectGap(TEXT.face.thinking, "파일 보여 줘");
    m.emitter.emit("toolStart", "r1", "t1", "bash", { command: "ls" });
    m.emitter.emit("toolStart", "r1", "t2", "bash", { command: "pwd" });
    await expectGap("bash(ls)", "⏺ bash(pwd)");
    m.emitter.emit("toolDone", "r1", "t1", "결과 하나", false);
    m.emitter.emit("toolDone", "r1", "t2", "결과 둘", false);
    await expectGap(TEXT.face.thinking, "결과 둘");
    m.emitter.emit("chunk", "답입니다", "답입니다");
    await expectGap(TEXT.face.writing, "답입니다");
    m.emitter.emit("runEnd", "r1", "completed", undefined, undefined);
    await expectGap(TEXT.face.done, "🧽 답입니다");
  });

  it("승인 창 옆에서는 자리가 있을 때만 비운다", async () => {
    for (const [rows, gap] of [[30, 1], [20, 1], [19, 0]] as const) {
      const m = mount({ rows });
      await sleep(20);
      m.emitter.emit("workspaceChanged", "~/p");
      m.emitter.emit("runStart", "r1");
      m.emitter.emit("toolStart", "r1", "t1", "bash", { command: "ls" });
      m.emitter.emit("toolDone", "r1", "t1", "결과", false);
      m.emitter.emit("toolStart", "r1", "t2", "rollback", {});
      m.emitter.emit("permissionChallenge", "req", BODY40);
      await vi.waitFor(() => expect(m.faces().join()).toContain(TEXT.face.locked));
      expect(m.gap(), `${rows}행`).toBe(gap);
      m.app.unmount();
    }
  });

  it("긴 도구 입력도 한 줄에 맞춘다", async () => {
    const m = (current = mount({ columns: 50 }));
    await sleep(20);
    m.emitter.emit("runStart", "r1");
    m.emitter.emit("toolStart", "r1", "t1", "bash", { command: "가나다라 ".repeat(40) });
    await vi.waitFor(() => expect(m.faces().join()).toContain("…"));
    expect(stringWidth(m.faces()[0] ?? "")).toBeLessThanOrEqual(49);
  });

  it.each([
    ["도구가 승인을 묻는다", 30, true],
    ["낮은 창에서 도구가 승인을 묻는다", 20, true],
    ["도구 줄이 없는 승인 — 낮은 창이면 얼굴을 뺀다", 16, false],
  ])("%s: 승인 창이 화면 높이를 넘지 않아 타이머가 돌아도 전체를 다시 지우지 않는다", async (_name, rows, withTool) => {
    const m = (current = mount({ rows, debug: false }));
    await sleep(50);
    m.emitter.emit("runStart", "r1");
    if (withTool) {
      m.emitter.emit("toolStart", "r1", "t0", "bash", { command: "pwd" });
      m.emitter.emit("toolDone", "r1", "t0", "결과", false);
      m.emitter.emit("toolStart", "r1", "t1", "bash", { command: "ls" });
    } else m.emitter.emit("chunk", "정리하는 중", "정리하는 중");
    m.emitter.emit("permissionChallenge", "req", BODY40);
    await vi.waitFor(() => expect(m.written()).toMatch(/줄 더/));
    expect(m.written().includes(TEXT.face.locked)).toBe(withTool);
    const before = m.written().split(CLEAR).length;
    await sleep(1200);
    expect(m.written().split(CLEAR).length).toBe(before);
  });
});
